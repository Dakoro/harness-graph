#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { openWritableDb, withTransaction, upsertNode, linkEdge, touchMeta, sha256Short } from "../lib/db.mjs";

export function syncSimFile(db, simPath, explicitScope) {
  const raw = fs.readFileSync(simPath, "utf8");
  const data = JSON.parse(raw);
  if (data.schema_version !== 1 || !Array.isArray(data.entries)) {
    throw new Error(`Invalid HARNESS_SIM schema in ${simPath}`);
  }

  const defaultScope = explicitScope || path.basename(path.dirname(path.resolve(simPath)));
  const fileSha = sha256Short(raw);
  let stats = { entries: 0, attempts: 0, artifacts: 0, models: 0 };

  withTransaction(db, () => {
    upsertNode(db, {
      id: `harness:${defaultScope}`,
      type: "Harness",
      scope: defaultScope,
      label: defaultScope,
      authority: "git_sync",
      content_sha: fileSha,
      payload: { simPath: path.resolve(simPath) },
    });

    for (const entry of data.entries) {
      if (!entry.id || !entry.root_cause || !Array.isArray(entry.attempts)) {
        throw new Error(`Invalid entry in ${simPath}: ${entry?.id ?? "unknown"}`);
      }
      const rcId = `rc:${defaultScope}:${entry.id}`;
      upsertNode(db, {
        id: rcId,
        type: "RootCause",
        scope: defaultScope,
        label: entry.title ? `${entry.id}: ${entry.title}` : `${entry.id}: ${entry.root_cause.slice(0, 140)}`,
        status: "active",
        authority: "git_sync",
        payload: {
          entryId: entry.id,
          root_cause: entry.root_cause,
          first_seen: entry.first_seen ?? null,
        },
      });
      stats.entries++;

      entry.attempts.forEach((att, idx) => {
        const commitKey = att.commit && att.commit !== "uncommitted" ? att.commit : `idx${idx}`;
        const attId = `att:${defaultScope}:${entry.id}:${commitKey}:${sha256Short(att.what ?? idx)}`;
        const prov = att.provenance ?? {};

        upsertNode(db, {
          id: attId,
          type: "Attempt",
          scope: defaultScope,
          label: `${entry.id}/${prov.milestone ?? idx}: ${(att.what ?? "").slice(0, 120)}`,
          status: "active",
          authority: "git_sync",
          content_sha: att.commit ?? null,
          payload: {
            commit: att.commit ?? null,
            milestone: prov.milestone ?? null,
            domain: prov.domain ?? null,
            what: att.what ?? "",
            predicted: att.predicted ?? "",
            observed: att.observed ?? "",
          },
        });
        linkEdge(db, attId, "ADDRESSES", rcId, { source: "HARNESS_SIM.json" });
        stats.attempts++;

        for (const file of att.files ?? []) {
          const artId = `art:${defaultScope}:${file}`;
          upsertNode(db, {
            id: artId,
            type: "Artifact",
            scope: defaultScope,
            label: file,
            status: "active",
            authority: "git_sync",
            payload: { path: file },
          });
          linkEdge(db, attId, "MODIFIES", artId);
          stats.artifacts++;
        }

        for (const model of prov.models ?? []) {
          const modelId = `model:${model}`;
          upsertNode(db, {
            id: modelId,
            type: "Model",
            scope: "global",
            label: model,
            status: "active",
            authority: "git_sync",
            payload: { name: model },
          });
          linkEdge(db, attId, "EVALUATED_ON", modelId, {
            observedPending: /pending/i.test(String(att.observed ?? "")),
          });
          stats.models++;
        }
      });
    }

    touchMeta(db, "last_sync_at", new Date().toISOString());
  });

  return stats;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const simPath = args[0];
  const scopeIdx = args.indexOf("--scope");
  const dbIdx = args.indexOf("--db");
  if (!simPath) {
    console.error("Usage: sync-sim.mjs <path/to/HARNESS_SIM.json> [--scope <name>] [--db <path>]");
    process.exit(2);
  }
  const { db, dbPath } = openWritableDb(dbIdx >= 0 ? args[dbIdx + 1] : undefined);
  try {
    const stats = syncSimFile(db, simPath, scopeIdx >= 0 ? args[scopeIdx + 1] : undefined);
    console.log(JSON.stringify({ ok: true, dbPath, simPath, stats }, null, 2));
  } finally {
    db.close();
  }
}
