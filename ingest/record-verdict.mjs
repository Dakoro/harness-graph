#!/usr/bin/env node
import { openWritableDb, withTransaction, upsertNode, linkEdge, touchMeta, sha256Short } from "../lib/db.mjs";

export function recordHostVerdict(db, input) {
  const { attemptId, scope, passed, summary, counterexample, metrics = {} } = input;
  if (!attemptId || !scope || typeof passed !== "boolean") {
    throw new Error("recordHostVerdict requires { attemptId, scope, passed: boolean }");
  }

  const verdictId = `verdict:${scope}:${sha256Short(`${attemptId}:${Date.now()}:${passed}`)}`;
  let deadEndId = null;

  withTransaction(db, () => {
    upsertNode(db, {
      id: verdictId,
      type: "Verdict",
      scope,
      label: `${passed ? "PASS" : "FAIL"}: ${String(summary ?? "").slice(0, 120)}`,
      status: passed ? "passed" : "failed",
      authority: "host_comparator",
      payload: { passed, summary: summary ?? "", metrics },
    });

    // Déclenche le trigger mini-SHACL trg_ontology_verified_by
    linkEdge(db, attemptId, "VERIFIED_BY", verdictId, { passed });

    if (!passed && counterexample) {
      deadEndId = `deadend:${scope}:${sha256Short(`${attemptId}:${counterexample}`)}`;
      upsertNode(db, {
        id: deadEndId,
        type: "DeadEnd",
        scope,
        label: summary || "Comparator failure",
        status: "failed",
        authority: "host_comparator",
        payload: { counterexample, metrics },
      });
      // Déclenche le trigger mini-SHACL trg_ontology_refutes
      linkEdge(db, deadEndId, "REFUTES", attemptId, { verdictId });
    }

    touchMeta(db, "last_sync_at", new Date().toISOString());
  });

  return { verdictId, deadEndId };
}
