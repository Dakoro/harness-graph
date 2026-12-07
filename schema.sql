PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1');

CREATE TABLE IF NOT EXISTS nodes (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL CHECK (type IN (
                'Harness','Artifact','Model','RootCause','Attempt',
                'Verdict','Contract','Invariant','MetricWindow','DeadEnd'
              )),
  scope       TEXT NOT NULL,
  label       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN (
                'active','superseded','archived','failed','passed','pending'
              )),
  authority   TEXT NOT NULL CHECK (authority IN (
                'git_sync','host_comparator','telemetry','agent_proposal'
              )),
  content_sha TEXT,
  payload     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  valid_from  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  valid_to    TEXT
);

CREATE INDEX IF NOT EXISTS idx_nodes_type_scope ON nodes(type, scope, status);
CREATE INDEX IF NOT EXISTS idx_nodes_label ON nodes(type, label);

CREATE TABLE IF NOT EXISTS edges (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  src_id     TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  rel        TEXT NOT NULL CHECK (rel IN (
               'ADDRESSES','MODIFIES','EVALUATED_ON','VERIFIED_BY',
               'GOVERNED_BY','ENFORCES','SUPERSEDES','VIOLATED',
               'OBSERVED_IN','REFUTES'
             )),
  dst_id     TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  evidence   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(evidence)),
  valid_from TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  valid_to   TEXT
);

-- Unicités sur arêtes actives pour garantir l'idempotence des syncs
CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_active_unique
  ON edges(src_id, rel, dst_id) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_id, rel, valid_to);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_id, rel, valid_to);

-- Mini-SHACL 1 : VERIFIED_BY exige Attempt -> Verdict émis par host_comparator
CREATE TRIGGER IF NOT EXISTS trg_ontology_verified_by
BEFORE INSERT ON edges
WHEN NEW.rel = 'VERIFIED_BY'
BEGIN
  SELECT RAISE(ABORT, 'Ontology violation: VERIFIED_BY requires Attempt -> Verdict(host_comparator)')
  WHERE NOT EXISTS (
    SELECT 1 FROM nodes s, nodes d
    WHERE s.id = NEW.src_id AND s.type = 'Attempt'
      AND d.id = NEW.dst_id AND d.type = 'Verdict'
      AND d.authority = 'host_comparator'
  );
END;

-- Mini-SHACL 2 : MODIFIES exige Attempt -> Artifact
CREATE TRIGGER IF NOT EXISTS trg_ontology_modifies
BEFORE INSERT ON edges
WHEN NEW.rel = 'MODIFIES'
BEGIN
  SELECT RAISE(ABORT, 'Ontology violation: MODIFIES requires Attempt -> Artifact')
  WHERE NOT EXISTS (
    SELECT 1 FROM nodes s, nodes d
    WHERE s.id = NEW.src_id AND s.type = 'Attempt'
      AND d.id = NEW.dst_id AND d.type = 'Artifact'
  );
END;

-- Mini-SHACL 3 : REFUTES exige DeadEnd(host_comparator) -> Attempt ou RootCause
CREATE TRIGGER IF NOT EXISTS trg_ontology_refutes
BEFORE INSERT ON edges
WHEN NEW.rel = 'REFUTES'
BEGIN
  SELECT RAISE(ABORT, 'Ontology violation: REFUTES requires DeadEnd(host_comparator) -> Attempt|RootCause')
  WHERE NOT EXISTS (
    SELECT 1 FROM nodes s, nodes d
    WHERE s.id = NEW.src_id AND s.type = 'DeadEnd' AND s.authority = 'host_comparator'
      AND d.id = NEW.dst_id AND d.type IN ('Attempt', 'RootCause')
  );
END;

-- Mini-SHACL 4 : Supersession non destructive (historique SIM conservé)
CREATE TRIGGER IF NOT EXISTS trg_lifecycle_supersedes
AFTER INSERT ON edges
WHEN NEW.rel = 'SUPERSEDES'
BEGIN
  UPDATE nodes
  SET status   = 'superseded',
      valid_to = COALESCE(valid_to, NEW.valid_from)
  WHERE id = NEW.dst_id AND status = 'active';
END;

-- Index FTS5 synchronisé (rappel flou sans embeddings)
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  node_id UNINDEXED,
  type UNINDEXED,
  scope UNINDEXED,
  label,
  body
);

CREATE TRIGGER IF NOT EXISTS trg_fts_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(node_id, type, scope, label, body)
  VALUES (NEW.id, NEW.type, NEW.scope, NEW.label, NEW.payload);
END;

CREATE TRIGGER IF NOT EXISTS trg_fts_au AFTER UPDATE ON nodes BEGIN
  DELETE FROM nodes_fts WHERE node_id = OLD.id;
  INSERT INTO nodes_fts(node_id, type, scope, label, body)
  VALUES (NEW.id, NEW.type, NEW.scope, NEW.label, NEW.payload);
END;

CREATE TRIGGER IF NOT EXISTS trg_fts_ad AFTER DELETE ON nodes BEGIN
  DELETE FROM nodes_fts WHERE node_id = OLD.id;
END;
