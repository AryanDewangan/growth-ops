// Headless runs: `npm run discover` (one discovery run, waits for the whole pipeline),
// `npm run worker:once` (process whatever is queued, then exit).
import "./app.ts";
import { drain } from "./orchestrator.ts";
import { startDiscoveryRun, startManualRun } from "./scheduler.ts";
import { all, get, parseJSON } from "./db.ts";

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "discover") {
  const runId = startDiscoveryRun("manual");
  console.log(`Discovery run #${runId} started…`);
  await drain();
  const r = get<any>("SELECT * FROM runs WHERE id=?", [runId]);
  console.log(JSON.stringify(parseJSON(r.summary, {}), null, 2));
  for (const c of all<any>("SELECT name, domain, status, icp_score FROM companies WHERE discovery_run_id=?", [runId])) console.log(`  ${c.status.padEnd(26)} ${String(c.icp_score ?? "").padEnd(5)} ${c.name} (${c.domain})`);
} else if (cmd === "intake") {
  const runId = startManualRun(rest);
  await drain();
  for (const c of all<any>("SELECT name, decision, decision_reason FROM candidates WHERE run_id=?", [runId])) console.log(`  ${c.decision.padEnd(16)} ${c.name}: ${c.decision_reason}`);
} else if (cmd === "drain") {
  await drain();
  console.log("Queue drained.");
} else {
  console.log("usage: node src/cli.ts discover | intake <url...> | drain");
}
process.exit(0);
