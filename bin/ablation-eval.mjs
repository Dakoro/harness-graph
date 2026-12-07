#!/usr/bin/env node
import fs from "node:fs";

function readRuns(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  if (raw.startsWith("[")) return JSON.parse(raw);
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function evaluateAblation(controlRuns, treatmentRuns) {
  const ctrlMap = new Map(controlRuns.map((r) => [r.taskId, r]));
  const trtMap = new Map(treatmentRuns.map((r) => [r.taskId, r]));

  const missingInTreatment = [...ctrlMap.keys()].filter((id) => !trtMap.has(id));
  const missingInControl = [...trtMap.keys()].filter((id) => !ctrlMap.has(id));
  if (missingInTreatment.length || missingInControl.length) {
    throw new Error(
      `Unpaired ablation arms: missingInTreatment=${JSON.stringify(missingInTreatment)}, missingInControl=${JSON.stringify(missingInControl)}`
    );
  }

  const taskIds = [...ctrlMap.keys()].sort();
  let ctrlPass = 0;
  let trtPass = 0;
  let ctrlDeadEndRepeats = 0;
  let trtDeadEndRepeats = 0;
  let trtStaticViolations = 0;
  let trtTruncatedBriefs = 0;
  const fixed = [];
  const flipped = [];
  const tokenDeltas = [];
  const briefChars = [];

  for (const id of taskIds) {
    const c = ctrlMap.get(id);
    const t = trtMap.get(id);

    const cOk = Boolean(c.passed) && Number(c.staticViolations ?? 0) === 0;
    const tOk = Boolean(t.passed) && Number(t.staticViolations ?? 0) === 0;

    if (cOk) ctrlPass++;
    if (tOk) trtPass++;
    if (c.deadEndRepeated) ctrlDeadEndRepeats++;
    if (t.deadEndRepeated) trtDeadEndRepeats++;
    trtStaticViolations += Number(t.staticViolations ?? 0);
    if (t.briefTruncated) trtTruncatedBriefs++;
    if (typeof t.briefChars === "number") briefChars.push(t.briefChars);
    if (typeof c.inputTokens === "number" && typeof t.inputTokens === "number") {
      tokenDeltas.push(t.inputTokens - c.inputTokens);
    }

    if (!cOk && tOk) {
      fixed.push({ taskId: id, controlReason: c.failureReason ?? "failed" });
    } else if (cOk && !tOk) {
      flipped.push({ taskId: id, treatmentReason: t.failureReason ?? "failed" });
    }
  }

  const total = taskIds.length;
  const netGain = fixed.length - flipped.length;
  let decision = "HOLD";
  if (trtStaticViolations > 0 || flipped.length > fixed.length) {
    decision = "REJECT";
  } else if (netGain > 0 && flipped.length === 0) {
    decision = "PROMOTE";
  }

  return {
    pairedTasks: total,
    control: {
      passed: ctrlPass,
      passRate: total ? Number((ctrlPass / total).toFixed(4)) : 0,
      deadEndRepeats: ctrlDeadEndRepeats,
    },
    treatment: {
      passed: trtPass,
      passRate: total ? Number((trtPass / total).toFixed(4)) : 0,
      deadEndRepeats: trtDeadEndRepeats,
      staticViolations: trtStaticViolations,
      truncatedBriefs: trtTruncatedBriefs,
      medianBriefChars: median(briefChars),
    },
    delta: {
      passCount: trtPass - ctrlPass,
      passRatePts: total ? Number((((trtPass - ctrlPass) / total) * 100).toFixed(2)) : 0,
      deadEndRepeatsDelta: trtDeadEndRepeats - ctrlDeadEndRepeats,
      medianInputTokensDelta: median(tokenDeltas),
    },
    fixed,
    flipped,
    decision,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [ctrlPath, trtPath] = process.argv.slice(2);
  if (!ctrlPath || !trtPath) {
    console.error("Usage: ablation-eval.mjs <control.jsonl> <treatment.jsonl>");
    process.exit(2);
  }
  const report = evaluateAblation(readRuns(ctrlPath), readRuns(trtPath));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.decision === "REJECT" ? 1 : 0);
}
