// The app works only for one hour after the Growth Lead clicks "Scan for companies".
// Outside that hour nothing runs on its own: no inbox checks, no follow-up sweeps, no queued
// agent tasks, so no Groq tokens, Hunter or Firecrawl credits are used. Tasks queued meanwhile
// (e.g. a Send or Qualify click) wait and run in the next window. A task already running when
// the hour ends is allowed to finish; nothing new starts after it.
import { get, run } from "./db.ts";

export const WORK_WINDOW_MINUTES = 60;

/** Set by the server at startup. Tests and CLI scripts run tasks directly and aren't gated. */
let enforced = false;
export function enforceWorkWindow(on = true) {
  enforced = on;
}

export function openWorkWindow(now = new Date()) {
  const until = new Date(now.getTime() + WORK_WINDOW_MINUTES * 60000);
  const value = JSON.stringify({ startedAt: now.toISOString(), until: until.toISOString() });
  run("INSERT INTO settings (key, value) VALUES ('work_window', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [value]);
  return workWindow(now);
}

export function workWindow(now = new Date()) {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key='work_window'");
  let w: { startedAt: string | null; until: string | null } = { startedAt: null, until: null };
  try {
    if (row) w = JSON.parse(row.value);
  } catch {}
  const left = w.until ? Date.parse(w.until) - now.getTime() : 0;
  return { open: left > 0, startedAt: w.startedAt, until: w.until, minutesLeft: Math.max(0, Math.ceil(left / 60000)), minutes: WORK_WINDOW_MINUTES };
}

/** Whether background work may start now. Always true where the window isn't enforced (tests, CLI). */
export function isWorking(now = new Date()) {
  return !enforced || workWindow(now).open;
}
