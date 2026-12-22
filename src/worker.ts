// The agent worker for the hosted app, run by GitHub Actions (.github/workflows/agent-worker.yml)
// after "Scan for companies". It runs the agents and scrapers, checks the inbox and sends due
// follow-ups while the one-hour work window is open, lets running tasks finish, then exits.
// Usage: node --env-file=.env src/worker.ts
import "./app.ts";
import { isPg } from "./db.ts";
import { enforceWorkWindow, workWindow } from "./workWindow.ts";
import { startWorker, stopWorker, activeTasks, log } from "./orchestrator.ts";
import { tick } from "./scheduler.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (!isPg) {
  console.error("DATABASE_URL isn't set: the worker must use the Supabase database the hosted app reads.");
  process.exit(1);
}

enforceWorkWindow();
const w = workWindow();
if (!w.open) {
  console.log("The work window is closed (no Scan for companies in the last hour). Nothing to do.");
  process.exit(0);
}
console.log(`Working until ${w.until} (${w.minutesLeft} min).`);
log("orchestrator", `GitHub Actions worker started; working until ${w.until}`);
startWorker();
let lastMinute = -1;
while (workWindow().open) {
  const m = Math.floor(Date.now() / 60000);
  if (m !== lastMinute) {
    lastMinute = m;
    try {
      tick(); // inbox check every 5 min, follow-up sweep every 15 min
    } catch (e: any) {
      console.error("tick failed:", e.message);
    }
  }
  await sleep(5000);
}
// The hour is over: start nothing new, let running tasks finish (up to 10 minutes).
stopWorker();
const deadline = Date.now() + 10 * 60000;
while (activeTasks() > 0 && Date.now() < deadline) await sleep(2000);
log("orchestrator", `GitHub Actions worker stopped: the work window ended${activeTasks() ? ` (${activeTasks()} task(s) cut off; they'll be retried next window)` : ""}`);
console.log("Work window ended.");
process.exit(0);
