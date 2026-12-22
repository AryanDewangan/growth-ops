// Time-based triggers: follow-up sweeps and inbox polling. Discovery never runs on its own:
// the Growth Lead starts it with "Scan for companies" on the dashboard.
import { get } from "./db.ts";
import { env } from "./config.ts";
import { enqueue, log, startRun } from "./orchestrator.ts";
import { istParts } from "./scheduling-rules.ts";
import { isWorking, openWorkWindow } from "./workWindow.ts";

export function startDiscoveryRun(trigger: "cron" | "manual"): number {
  // The Scan click opens (or restarts) the one-hour work window.
  if (trigger === "manual") openWorkWindow();
  // One discovery run at a time: a second click joins the running one.
  const running = get<{ id: number }>("SELECT id FROM runs WHERE type='discovery' AND status='running' AND started_at >= datetime('now','-2 hours') ORDER BY id DESC LIMIT 1");
  if (running) return running.id;
  const runId = startRun("discovery", trigger);
  enqueue({ agent: "discovery_agent", runId, key: `discovery:${runId}`, maxAttempts: 2 });
  log("orchestrator", `Discovery run #${runId} started (${trigger})`, { runId });
  return runId;
}

export function startManualRun(urls: string[]): number {
  const runId = startRun("manual", "manual", { urls });
  enqueue({ agent: "manual_intake", runId, input: { urls }, key: `manual:${runId}`, maxAttempts: 2 });
  return runId;
}

let timer: NodeJS.Timeout | null = null;

export function tick(now = new Date()) {
  if (!isWorking(now)) return; // no inbox checks or follow-up sweeps outside the work window
  const p = istParts(now);
  const dateKey = `${p.y}-${p.m + 1}-${p.d}`;
  const quarter = Math.floor(p.mm / 15);
  enqueue({ agent: "followup_agent", key: `followups:${dateKey}:${p.hh}:${quarter}`, maxAttempts: 1 });
  // Every minute while working, so a reply is read and answered within about a minute (MU-AIAS S5 p31).
  if (env.imap) enqueue({ agent: "inbox_poller", key: `inbox:${dateKey}:${p.hh}:${p.mm}`, maxAttempts: 1 });
}

export function startScheduler() {
  if (env.disableCron || timer) return;
  timer = setInterval(() => {
    try {
      tick();
    } catch (e: any) {
      log("orchestrator", `scheduler tick failed: ${e.message}`, { level: "error" });
    }
  }, 60000);
  tick();
}
