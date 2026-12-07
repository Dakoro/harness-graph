import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, "..", "schema.sql");

export function resolveDbPath(explicitPath) {
  return (
    explicitPath ||
    process.env.HARNESS_GRAPH_DB ||
    path.join(os.homedir(), ".local", "share", "harness-graph", "graph.db")
  );
}

export function sha256Short(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex").slice(0, 12);
}

export function openWritableDb(explicitPath) {
  const dbPath = resolveDbPath(explicitPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(fs.readFileSync(SCHEMA_PATH, "utf8"));
  return { db, dbPath };
}

export function openReadOnlyDb(explicitPath) {
  const dbPath = resolveDbPath(explicitPath);
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Graph database not found (fail-closed): ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA query_only = ON;");
  return { db, dbPath };
}

export function withTransaction(db, fn) {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function upsertNode(db, node) {
  const stmt = db.prepare(`
    INSERT INTO nodes (id, type, scope, label, status, authority, content_sha, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      label       = excluded.label,
      status      = CASE WHEN nodes.status = 'superseded' THEN nodes.status ELSE excluded.status END,
      authority   = excluded.authority,
      content_sha = COALESCE(excluded.content_sha, nodes.content_sha),
      payload     = excluded.payload
  `);
  stmt.run(
    node.id,
    node.type,
    node.scope,
    node.label,
    node.status ?? "active",
    node.authority,
    node.content_sha ?? null,
    JSON.stringify(node.payload ?? {})
  );
}

export function linkEdge(db, srcId, rel, dstId, evidence = {}) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO edges (src_id, rel, dst_id, evidence)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(srcId, rel, dstId, JSON.stringify(evidence));
}

export function touchMeta(db, key, value) {
  db.prepare(`
    INSERT INTO meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}
