#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { openWritableDb, withTransaction, upsertNode, linkEdge, touchMeta, sha256Short } from "../lib/db.mjs";

export function syncContractFile(db, contractPath) {
  const raw = fs.readFileSync(contractPath, "utf8");
  const c = JSON.parse(raw);
  if (!c.name || !Array.isArray(c.allowedMutablePaths)) {
    throw new Error(`Invalid contract JSON: ${contractPath}`);
  }

  const scope = c.name;
  const sha = sha256Short(raw);
  const contractId = `contract:${scope}:${c.baseRef ?? "head"}`;
  let stats = { artifacts: 0, invariants: 0 };

  withTransaction(db, () => {
    upsertNode(db, {
      id: contractId,
      type: "Contract",
      scope,
      label: `${scope}@${c.baseRef ?? "head"}`,
      status: "active",
      authority: "host_comparator",
      content_sha: sha,
      payload: {
        baseRef: c.baseRef ?? null,
        repoPath: c.repoPath ?? null,
        allowedMutablePaths: c.allowedMutablePaths,
      },
    });

    for (const file of c.allowedMutablePaths) {
      const artId = `art:${scope}:${file}`;
      upsertNode(db, {
        id: artId,
        type: "Artifact",
        scope,
        label: file,
        status: "active",
        authority: "host_comparator",
        payload: { path: file },
      });
      linkEdge(db, artId, "GOVERNED_BY", contractId, { mutableAllowed: true });
      stats.artifacts++;
    }

    for (const rule of c.staticRules ?? []) {
      const invId = `inv:${scope}:${rule.id}`;
      upsertNode(db, {
        id: invId,
        type: "Invariant",
        scope,
        label: rule.id,
        status: "active",
        authority: "host_comparator",
        payload: {
          appliesTo: rule.appliesTo ?? [],
          reason: rule.reason ?? "",
        },
      });
      linkEdge(db, contractId, "ENFORCES", invId);
      stats.invariants++;
    }

    if (c.hermeticityCanary?.forbiddenSubdirInPiDir) {
      const invId = `inv:${scope}:hermeticity-canary`;
      upsertNode(db, {
        id: invId,
        type: "Invariant",
        scope,
        label: "hermeticity-canary",
        status: "active",
        authority: "host_comparator",
        payload: {
          reason: `Forbidden subdir during tests: ${c.hermeticityCanary.forbiddenSubdirInPiDir}`,
        },
      });
      linkEdge(db, contractId, "ENFORCES", invId);
      stats.invariants++;
    }

    touchMeta(db, "last_sync_at", new Date().toISOString());
  });

  return { contractId, stats };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const contractPath = args[0];
  const dbIdx = args.indexOf("--db");
  if (!contractPath) {
    console.error("Usage: sync-contracts.mjs <path/to/name.contract.json> [--db <path>]");
    process.exit(2);
  }
  const { db, dbPath } = openWritableDb(dbIdx >= 0 ? args[dbIdx + 1] : undefined);
  try {
    const out = syncContractFile(db, path.resolve(contractPath));
    console.log(JSON.stringify({ ok: true, dbPath, ...out }, null, 2));
  } finally {
    db.close();
  }
}
