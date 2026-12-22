// The app works only for one hour after "Scan for companies"; outside it, nothing starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
const DB = `/tmp/sgo-ww-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.on("exit", () => rmSync(DB, { force: true }));
const { enforceWorkWindow, openWorkWindow, workWindow, isWorking } = await import("../src/workWindow.ts");
const { run, get } = await import("../src/db.ts");
const { enqueue, drain } = await import("../src/orchestrator.ts");
const { tick } = await import("../src/scheduler.ts");
await import("../src/agents/replies.ts"); // registers followup_agent

test("paused until a scan; works for 60 minutes after it; queued tasks wait", async () => {
  run("DELETE FROM settings WHERE key='work_window'");
  enforceWorkWindow(true);
  try {
    assert.equal(isWorking(), false);
    const before = get<any>("SELECT COUNT(*) n FROM tasks")!.n;
    tick();
    assert.equal(get<any>("SELECT COUNT(*) n FROM tasks")!.n, before, "no inbox checks or follow-up sweeps while paused");
    const id = enqueue({ agent: "followup_agent", key: `ww-test:${Date.now()}`, maxAttempts: 1 });
    await drain(1500);
    assert.equal(get<any>("SELECT status FROM tasks WHERE id=?", [id]).status, "queued", "queued work waits");

    const now = new Date("2027-01-04T10:00:00Z");
    const w = openWorkWindow(now);
    assert.equal(w.open, true);
    assert.equal(w.until, "2027-01-04T11:00:00.000Z");
    assert.equal(isWorking(new Date("2027-01-04T10:59:00Z")), true);
    assert.equal(isWorking(new Date("2027-01-04T11:00:01Z")), false);
    assert.equal(workWindow(new Date("2027-01-04T10:30:00Z")).minutesLeft, 30);
  } finally {
    enforceWorkWindow(false);
    run("DELETE FROM settings WHERE key='work_window'");
  }
});
