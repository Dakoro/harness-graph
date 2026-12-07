import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openWritableDb, openReadOnlyDb, upsertNode, linkEdge } from "../lib/db.mjs";
import { syncSimFile } from "../ingest/sync-sim.mjs";
import { syncContractFile } from "../ingest/sync-contracts.mjs";
import { recordHostVerdict } from "../ingest/record-verdict.mjs";
import {
  getReadiness,
  checkCoverage,
  getArtifactBrief,
  getStaleModels,
  listDeadEnds,
  searchSemantic,
} from "../lib/query-api.mjs";
import { evaluateAblation } from "../bin/ablation-eval.mjs";

function makeTmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-graph-test-"));
  const dbPath = path.join(dir, "graph.db");
  return { dir, dbPath };
}

test("mini-SHACL: bloque auto-validation, type MODIFIES invalide et gère SUPERSEDES", () => {
  const { dir, dbPath } = makeTmpDb();
  const { db } = openWritableDb(dbPath);
  try {
    upsertNode(db, { id: "att:1", type: "Attempt", scope: "s", label: "a1", authority: "git_sync" });
    upsertNode(db, { id: "att:2", type: "Attempt", scope: "s", label: "a2", authority: "git_sync" });
    upsertNode(db, { id: "v:fake", type: "Verdict", scope: "s", label: "self", authority: "agent_proposal" });
    upsertNode(db, { id: "rc:1", type: "RootCause", scope: "s", label: "rc", authority: "git_sync" });

    assert.throws(
      () => linkEdge(db, "att:1", "VERIFIED_BY", "v:fake"),
      /Ontology violation: VERIFIED_BY/
    );
    assert.throws(
      () => linkEdge(db, "att:1", "MODIFIES", "rc:1"),
      /Ontology violation: MODIFIES/
    );

    linkEdge(db, "att:2", "SUPERSEDES", "att:1");
    const oldRow = db.prepare("SELECT status, valid_to FROM nodes WHERE id = 'att:1'").get();
    assert.equal(oldRow.status, "superseded");
    assert.ok(oldRow.valid_to, "valid_to doit être horodaté sans supprimer la ligne");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ingestion idempotente + lecture sémantique bornée + absence detection + RO strict", () => {
  const { dir, dbPath } = makeTmpDb();
  const simPath = path.join(dir, "HARNESS_SIM.json");
  const contractPath = path.join(dir, "pi-hybrid-compact.contract.json");

  fs.writeFileSync(simPath, JSON.stringify({
    schema_version: 1,
    entries: [{
      id: "P1",
      root_cause: "Les signaux CUDA/Docker disparaissent apres compaction.",
      attempts: [{
        commit: "04e85f4",
        provenance: { harness: "pi-hybrid-compact", milestone: "1A", models: ["local-llamacpp"] },
        what: "Ajout StubRegistry dans stub-registry.mjs",
        files: ["extensions/hybrid/stub-registry.mjs"],
        predicted: "Conserver OOM et pod <= 280 chars",
        observed: "7/7 tests OK; live pending",
      }],
    }],
  }));

  fs.writeFileSync(contractPath, JSON.stringify({
    name: "pi-hybrid-compact",
    baseRef: "v0.2.0-m2",
    allowedMutablePaths: ["extensions/hybrid/stub-registry.mjs"],
    staticRules: [{
      id: "no-fs-io-in-pure-extractors",
      appliesTo: ["extensions/hybrid/stub-registry.mjs"],
      reason: "stub-registry.mjs doit rester pur (0 I/O disque)",
    }],
  }));

  const { db } = openWritableDb(dbPath);
  try {
    syncSimFile(db, simPath, "pi-hybrid-compact");
    syncSimFile(db, simPath, "pi-hybrid-compact"); // Idempotence
    syncContractFile(db, contractPath);

    const att = db.prepare("SELECT id FROM nodes WHERE type = 'Attempt'").get();
    recordHostVerdict(db, {
      attemptId: att.id,
      scope: "pi-hybrid-compact",
      passed: false,
      summary: "Regex -df mal parse",
      counterexample: "docker compose -df gpu.yml logs worker",
    });
  } finally {
    db.close();
  }

  const { db: ro } = openReadOnlyDb(dbPath);
  try {
    assert.throws(() => ro.exec("DELETE FROM nodes"), /readonly|read-only|attempt to write/i);

    const ready = getReadiness(ro, dbPath);
    assert.equal(ready.ready, true);
    assert.equal(ready.hostVerifiedVerdicts, 1);

    const missing = checkCoverage(ro, "extensions/unknown-file.mjs");
    assert.equal(missing.coverage, "uncovered");

    const brief = getArtifactBrief(ro, "extensions/hybrid/stub-registry.mjs", { limit: 5 });
    assert.equal(brief.coverage, "covered");
    assert.equal(brief.data.invariants[0].rule, "no-fs-io-in-pure-extractors");
    assert.equal(brief.data.deadEnds.length, 1);
    assert.match(brief.data.deadEnds[0].counterexample, /docker compose -df/);

    const stale = getStaleModels(ro, "local-llamacpp", "glm-5.3-flash");
    assert.equal(stale.itemsReturned, 1);

    const deadEnds = listDeadEnds(ro, { scope: "pi-hybrid-compact" });
    assert.equal(deadEnds.itemsReturned, 1);

    const fts = searchSemantic(ro, "stub-registry.mjs");
    assert.ok(fts.itemsReturned >= 1);
  } finally {
    ro.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ablation-eval: détecte fixed, flipped et décision PROMOTE / REJECT", () => {
  const control = [
    { taskId: "T1", passed: false, failureReason: "repeated dead-end -df", deadEndRepeated: true, inputTokens: 12000 },
    { taskId: "T2", passed: true, inputTokens: 10000 },
  ];
  const treatmentGood = [
    { taskId: "T1", passed: true, deadEndRepeated: false, inputTokens: 12600, briefChars: 1100 },
    { taskId: "T2", passed: true, inputTokens: 10500, briefChars: 900 },
  ];
  const goodReport = evaluateAblation(control, treatmentGood);
  assert.equal(goodReport.decision, "PROMOTE");
  assert.equal(goodReport.fixed.length, 1);
  assert.equal(goodReport.flipped.length, 0);
  assert.equal(goodReport.delta.deadEndRepeatsDelta, -1);

  const treatmentBad = [
    { taskId: "T1", passed: false, inputTokens: 12600 },
    { taskId: "T2", passed: false, failureReason: "regression", staticViolations: 1, inputTokens: 10500 },
  ];
  const badReport = evaluateAblation(control, treatmentBad);
  assert.equal(badReport.decision, "REJECT");
  assert.equal(badReport.flipped.length, 1);
});
