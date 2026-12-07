const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const MAX_SNIPPET = 220;

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

function clip(text, max = MAX_SNIPPET) {
  if (typeof text !== "string") return "";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function safeJson(raw) {
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}

function safeFtsQuery(raw) {
  const tokens = String(raw ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}

function sliceBounded(rows, limit) {
  const truncated = rows.length > limit;
  return { items: rows.slice(0, limit), truncated };
}

export function getReadiness(db, dbPath) {
  const metaRows = db.prepare("SELECT key, value FROM meta").all();
  const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
  const counts = db.prepare(
    "SELECT type, COUNT(*) AS count FROM nodes GROUP BY type ORDER BY type"
  ).all();
  const edgeCount = db.prepare("SELECT COUNT(*) AS count FROM edges WHERE valid_to IS NULL").get().count;
  const verifiedCount = db.prepare(
    "SELECT COUNT(*) AS count FROM nodes WHERE type = 'Verdict' AND authority = 'host_comparator'"
  ).get().count;

  const totalNodes = counts.reduce((acc, r) => acc + r.count, 0);
  return {
    command: "readiness",
    readOnly: true,
    ready: totalNodes > 0,
    dbPath,
    schemaVersion: meta.schema_version ?? "unknown",
    lastSyncAt: meta.last_sync_at ?? null,
    totalNodes,
    activeEdges: edgeCount,
    hostVerifiedVerdicts: verifiedCount,
    nodesByType: Object.fromEntries(counts.map((r) => [r.type, r.count])),
  };
}

export function checkCoverage(db, target, { scope } = {}) {
  const params = scope ? [target, scope] : [target];
  const scopeClause = scope ? "AND a.scope = ?" : "";

  const artifacts = db.prepare(`
    SELECT id, scope, label FROM nodes a
    WHERE a.type = 'Artifact' AND a.label = ? ${scopeClause}
  `).all(...params);

  if (!artifacts.length) {
    return {
      command: "check-coverage",
      readOnly: true,
      target,
      scope: scope ?? null,
      coverage: "uncovered",
      counts: { artifacts: 0, rootCauses: 0, attempts: 0, contracts: 0, invariants: 0, deadEnds: 0 },
      note: "No registered artifact matches this path. Do not assume undocumented invariants.",
    };
  }

  const ids = artifacts.map((a) => a.id);
  const ph = ids.map(() => "?").join(",");

  const rootCauses = db.prepare(`
    SELECT COUNT(DISTINCT rc.id) AS c
    FROM edges em
    JOIN edges ea ON ea.src_id = em.src_id AND ea.rel = 'ADDRESSES' AND ea.valid_to IS NULL
    JOIN nodes rc ON rc.id = ea.dst_id AND rc.type = 'RootCause'
    WHERE em.dst_id IN (${ph}) AND em.rel = 'MODIFIES' AND em.valid_to IS NULL
  `).get(...ids).c;

  const attempts = db.prepare(`
    SELECT COUNT(DISTINCT em.src_id) AS c
    FROM edges em
    WHERE em.dst_id IN (${ph}) AND em.rel = 'MODIFIES' AND em.valid_to IS NULL
  `).get(...ids).c;

  const contracts = db.prepare(`
    SELECT COUNT(DISTINCT eg.dst_id) AS c
    FROM edges eg
    JOIN nodes c ON c.id = eg.dst_id AND c.type = 'Contract' AND c.status = 'active'
    WHERE eg.src_id IN (${ph}) AND eg.rel = 'GOVERNED_BY' AND eg.valid_to IS NULL
  `).get(...ids).c;

  const invariants = db.prepare(`
    SELECT COUNT(DISTINCT ei.dst_id) AS c
    FROM edges eg
    JOIN nodes c ON c.id = eg.dst_id AND c.type = 'Contract' AND c.status = 'active'
    JOIN edges ei ON ei.src_id = c.id AND ei.rel = 'ENFORCES' AND ei.valid_to IS NULL
    WHERE eg.src_id IN (${ph}) AND eg.rel = 'GOVERNED_BY' AND eg.valid_to IS NULL
  `).get(...ids).c;

  const deadEnds = db.prepare(`
    SELECT COUNT(DISTINCT er.src_id) AS c
    FROM edges em
    JOIN edges er ON er.dst_id = em.src_id AND er.rel = 'REFUTES' AND er.valid_to IS NULL
    WHERE em.dst_id IN (${ph}) AND em.rel = 'MODIFIES' AND em.valid_to IS NULL
  `).get(...ids).c;

  const coverage = contracts > 0 && rootCauses > 0 ? "covered" : "partial";
  return {
    command: "check-coverage",
    readOnly: true,
    target,
    scope: scope ?? artifacts[0].scope,
    coverage,
    counts: { artifacts: artifacts.length, rootCauses, attempts, contracts, invariants, deadEnds },
  };
}

export function getArtifactBrief(db, target, { scope, limit } = {}) {
  const cap = clampLimit(limit);
  const cov = checkCoverage(db, target, { scope });
  if (cov.coverage === "uncovered") {
    return {
      command: "brief",
      readOnly: true,
      target,
      coverage: "uncovered",
      truncated: false,
      data: { rootCauses: [], invariants: [], attempts: [], deadEnds: [] },
      note: cov.note,
    };
  }

  const params = scope ? [target, scope] : [target];
  const scopeClause = scope ? "AND a.scope = ?" : "";
  const artifactIds = db.prepare(`
    SELECT id FROM nodes a WHERE a.type = 'Artifact' AND a.label = ? ${scopeClause}
  `).all(...params).map((r) => r.id);
  const ph = artifactIds.map(() => "?").join(",");

  const rcRows = db.prepare(`
    SELECT DISTINCT rc.id, rc.label, rc.status, rc.payload
    FROM edges em
    JOIN edges ea ON ea.src_id = em.src_id AND ea.rel = 'ADDRESSES' AND ea.valid_to IS NULL
    JOIN nodes rc ON rc.id = ea.dst_id AND rc.type = 'RootCause'
    WHERE em.dst_id IN (${ph}) AND em.rel = 'MODIFIES' AND em.valid_to IS NULL
    ORDER BY rc.id
    LIMIT ?
  `).all(...artifactIds, cap + 1);

  const invRows = db.prepare(`
    SELECT DISTINCT inv.id, inv.label, inv.payload, c.label AS contract
    FROM edges eg
    JOIN nodes c ON c.id = eg.dst_id AND c.type = 'Contract' AND c.status = 'active'
    JOIN edges ei ON ei.src_id = c.id AND ei.rel = 'ENFORCES' AND ei.valid_to IS NULL
    JOIN nodes inv ON inv.id = ei.dst_id AND inv.type = 'Invariant'
    WHERE eg.src_id IN (${ph}) AND eg.rel = 'GOVERNED_BY' AND eg.valid_to IS NULL
    ORDER BY inv.id
    LIMIT ?
  `).all(...artifactIds, cap + 1);

  const attRows = db.prepare(`
    SELECT att.id, att.label, att.status, att.payload,
           v.status AS verdict_status, v.payload AS verdict_payload
    FROM edges em
    JOIN nodes att ON att.id = em.src_id AND att.type = 'Attempt'
    LEFT JOIN edges ev ON ev.src_id = att.id AND ev.rel = 'VERIFIED_BY' AND ev.valid_to IS NULL
    LEFT JOIN nodes v ON v.id = ev.dst_id AND v.type = 'Verdict' AND v.authority = 'host_comparator'
    WHERE em.dst_id IN (${ph}) AND em.rel = 'MODIFIES' AND em.valid_to IS NULL
    ORDER BY att.valid_from DESC, att.id DESC
    LIMIT ?
  `).all(...artifactIds, cap + 1);

  const deRows = db.prepare(`
    SELECT DISTINCT de.id, de.label, de.payload, er.dst_id AS refutes
    FROM edges em
    JOIN edges er ON er.dst_id = em.src_id AND er.rel = 'REFUTES' AND er.valid_to IS NULL
    JOIN nodes de ON de.id = er.src_id AND de.type = 'DeadEnd' AND de.authority = 'host_comparator'
    WHERE em.dst_id IN (${ph}) AND em.rel = 'MODIFIES' AND em.valid_to IS NULL
    ORDER BY de.valid_from DESC
    LIMIT ?
  `).all(...artifactIds, cap + 1);

  const rc = sliceBounded(rcRows, cap);
  const inv = sliceBounded(invRows, cap);
  const att = sliceBounded(attRows, cap);
  const de = sliceBounded(deRows, cap);

  return {
    command: "brief",
    readOnly: true,
    target,
    scope: cov.scope,
    coverage: cov.coverage,
    truncated: rc.truncated || inv.truncated || att.truncated || de.truncated,
    data: {
      rootCauses: rc.items.map((r) => ({
        id: r.id,
        status: r.status,
        summary: clip(r.label),
      })),
      invariants: inv.items.map((r) => {
        const p = safeJson(r.payload);
        return {
          id: r.id,
          contract: r.contract,
          rule: r.label,
          reason: clip(p.reason ?? ""),
        };
      }),
      attempts: att.items.map((r) => {
        const p = safeJson(r.payload);
        const vp = safeJson(r.verdict_payload);
        return {
          id: r.id,
          commit: p.commit ?? null,
          milestone: p.milestone ?? null,
          status: r.status,
          what: clip(p.what ?? r.label),
          observed: clip(p.observed ?? ""),
          hostVerdict: r.verdict_status
            ? { status: r.verdict_status, summary: clip(vp.summary ?? "") }
            : null,
        };
      }),
      deadEnds: de.items.map((r) => {
        const p = safeJson(r.payload);
        return {
          id: r.id,
          refutes: r.refutes,
          reason: clip(r.label),
          counterexample: clip(p.counterexample ?? ""),
        };
      }),
    },
  };
}

export function getStaleModels(db, fromModel, toModel, { scope, limit } = {}) {
  const cap = clampLimit(limit);
  const params = scope ? [fromModel, toModel, scope, cap + 1] : [fromModel, toModel, cap + 1];
  const scopeClause = scope ? "AND a.scope = ?" : "";

  const rows = db.prepare(`
    SELECT a.id, a.scope, a.label, a.payload,
           GROUP_CONCAT(DISTINCT art.label) AS files
    FROM nodes a
    JOIN edges em ON em.src_id = a.id AND em.rel = 'EVALUATED_ON' AND em.valid_to IS NULL
    JOIN nodes m1 ON m1.id = em.dst_id AND m1.type = 'Model' AND m1.label = ?
    LEFT JOIN edges ef ON ef.src_id = a.id AND ef.rel = 'MODIFIES' AND ef.valid_to IS NULL
    LEFT JOIN nodes art ON art.id = ef.dst_id AND art.type = 'Artifact'
    WHERE a.type = 'Attempt'
      AND a.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM edges e2
        JOIN nodes m2 ON m2.id = e2.dst_id AND m2.type = 'Model'
        WHERE e2.src_id = a.id AND e2.rel = 'EVALUATED_ON'
          AND e2.valid_to IS NULL AND m2.label = ?
      )
      ${scopeClause}
    GROUP BY a.id
    ORDER BY a.id
    LIMIT ?
  `).all(...params);

  const bounded = sliceBounded(rows, cap);
  return {
    command: "stale-models",
    readOnly: true,
    fromModel,
    toModel,
    scope: scope ?? null,
    truncated: bounded.truncated,
    itemsReturned: bounded.items.length,
    data: bounded.items.map((r) => {
      const p = safeJson(r.payload);
      return {
        attemptId: r.id,
        scope: r.scope,
        commit: p.commit ?? null,
        milestone: p.milestone ?? null,
        label: clip(r.label),
        files: r.files ? r.files.split(",") : [],
      };
    }),
  };
}

export function listDeadEnds(db, { scope, limit } = {}) {
  const cap = clampLimit(limit);
  const params = scope ? [scope, cap + 1] : [cap + 1];
  const scopeClause = scope ? "AND de.scope = ?" : "";

  const rows = db.prepare(`
    SELECT de.id, de.scope, de.label, de.payload, de.valid_from,
           GROUP_CONCAT(DISTINCT er.dst_id) AS refutes
    FROM nodes de
    LEFT JOIN edges er ON er.src_id = de.id AND er.rel = 'REFUTES' AND er.valid_to IS NULL
    WHERE de.type = 'DeadEnd' AND de.authority = 'host_comparator' ${scopeClause}
    GROUP BY de.id
    ORDER BY de.valid_from DESC
    LIMIT ?
  `).all(...params);

  const bounded = sliceBounded(rows, cap);
  return {
    command: "dead-ends",
    readOnly: true,
    scope: scope ?? null,
    truncated: bounded.truncated,
    itemsReturned: bounded.items.length,
    data: bounded.items.map((r) => {
      const p = safeJson(r.payload);
      return {
        id: r.id,
        scope: r.scope,
        reason: clip(r.label),
        counterexample: clip(p.counterexample ?? ""),
        refutes: r.refutes ? r.refutes.split(",") : [],
        recordedAt: r.valid_from,
      };
    }),
  };
}

export function searchSemantic(db, query, { type, scope, limit } = {}) {
  const cap = clampLimit(limit);
  const fts = safeFtsQuery(query);
  if (!fts) {
    return { command: "search", readOnly: true, query, truncated: false, itemsReturned: 0, data: [] };
  }

  const filters = ["nodes_fts MATCH ?"];
  const params = [fts];
  if (type) { filters.push("n.type = ?"); params.push(type); }
  if (scope) { filters.push("n.scope = ?"); params.push(scope); }
  params.push(cap + 1);

  const rows = db.prepare(`
    SELECT n.id, n.type, n.scope, n.status, n.label, n.authority
    FROM nodes_fts
    JOIN nodes n ON n.id = nodes_fts.node_id
    WHERE ${filters.join(" AND ")}
    ORDER BY bm25(nodes_fts)
    LIMIT ?
  `).all(...params);

  const bounded = sliceBounded(rows, cap);
  return {
    command: "search",
    readOnly: true,
    query,
    truncated: bounded.truncated,
    itemsReturned: bounded.items.length,
    data: bounded.items.map((r) => ({
      id: r.id,
      type: r.type,
      scope: r.scope,
      status: r.status,
      authority: r.authority,
      label: clip(r.label),
    })),
  };
}
