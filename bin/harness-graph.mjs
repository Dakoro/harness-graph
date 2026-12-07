#!/usr/bin/env node
import { openReadOnlyDb } from "../lib/db.mjs";
import {
  getReadiness,
  checkCoverage,
  getArtifactBrief,
  getStaleModels,
  listDeadEnds,
  searchSemantic,
} from "../lib/query-api.mjs";

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) {
      const key = rest[i].slice(2);
      flags[key] = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true;
    } else {
      pos.push(rest[i]);
    }
  }
  return { cmd, pos, flags };
}

const { cmd, pos, flags } = parseArgs(process.argv.slice(2));
const USAGE = `Usage (strictly read-only semantic CLI):
  harness-graph readiness [--db <path>]
  harness-graph check-coverage <artifact> [--scope <name>]
  harness-graph brief <artifact> [--scope <name>] [--limit <n>]
  harness-graph stale-models --from <modelA> --to <modelB> [--scope <name>]
  harness-graph dead-ends [--scope <name>] [--limit <n>]
  harness-graph search <query> [--type <NodeType>] [--scope <name>] [--limit <n>]`;

if (!cmd || cmd === "-h" || cmd === "--help") {
  console.log(USAGE);
  process.exit(0);
}

const { db, dbPath } = openReadOnlyDb(flags.db);
try {
  let result;
  switch (cmd) {
    case "readiness":
      result = getReadiness(db, dbPath);
      break;
    case "check-coverage":
      if (!pos[0]) throw new Error("Missing <artifact>");
      result = checkCoverage(db, pos[0], { scope: flags.scope });
      break;
    case "brief":
      if (!pos[0]) throw new Error("Missing <artifact>");
      result = getArtifactBrief(db, pos[0], { scope: flags.scope, limit: flags.limit });
      break;
    case "stale-models":
      if (!flags.from || !flags.to) throw new Error("Missing --from <modelA> --to <modelB>");
      result = getStaleModels(db, flags.from, flags.to, { scope: flags.scope, limit: flags.limit });
      break;
    case "dead-ends":
      result = listDeadEnds(db, { scope: flags.scope, limit: flags.limit });
      break;
    case "search":
      if (!pos[0]) throw new Error("Missing <query>");
      result = searchSemantic(db, pos.join(" "), { type: flags.type, scope: flags.scope, limit: flags.limit });
      break;
    default:
      throw new Error(`Unknown read-only command: ${cmd}`);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
} finally {
  db.close();
}
