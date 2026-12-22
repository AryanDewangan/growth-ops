// Central orchestration: a durable task queue in SQLite. Each task is one agent step
// for one company. Agents return structured output and enqueue the next step; the
// orchestrator handles concurrency, retries with backoff, crash recovery and run status.
import { isWorking } from "./workWindow.ts";
import { all, get, insert, run, update, parseJSON } from "./db.ts";

export class NeedsHuman extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NeedsHuman";
  }
}
export class Permanent extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Permanent";
  }
}

export type Task = { id: number; run_id: number | null; agent: string; company_id: number | null; input: any; attempts: number; max_attempts: number };
export type TaskCtx = {
  task: Task;
  runId: number | null;
  companyId: number | null;
  input: any;
  log: (message: string, data?: any, level?: "info" | "warn" | "error") => void;
  enqueue: (spec: EnqueueSpec) => number | null;
};
export type EnqueueSpec = { agent: string; companyId?: number | null; input?: any; key?: string; maxAttempts?: number; delayMs?: number; runId?: number | null };
type AgentFn = (ctx: TaskCtx) => Promise<any>;

const registry = new Map<string, AgentFn>();
export function registerAgent(name: string, fn: AgentFn) {
  registry.set(name, fn);
}

export function log(agent: string, message: string, extra: { runId?: number | null; taskId?: number | null; companyId?: number | null; data?: any; level?: string } = {}) {
  insert("agent_log", { agent, message, run_id: extra.runId ?? null, task_id: extra.taskId ?? null, company_id: extra.companyId ?? null, data: extra.data ?? null, level: extra.level ?? "info" });
}

export function startRun(type: string, trigger: "cron" | "manual", input: any = null): number {
  return insert("runs", { type, trigger, input, status: "running" });
}

/** Add a task. Tasks with the same idempotency key are only ever created once. */
export function enqueue(spec: EnqueueSpec): number | null {
  if (!registry.has(spec.agent)) throw new Error(`unknown agent ${spec.agent}`);
  const next = new Date(Date.now() + (spec.delayMs ?? 0)).toISOString().replace("T", " ").slice(0, 19);
  const r = run(
    `INSERT OR IGNORE INTO tasks (run_id, agent, company_id, input, idempotency_key, max_attempts, next_attempt_at) VALUES (?,?,?,?,?,?,?)`,
    [spec.runId ?? null, spec.agent, spec.companyId ?? null, JSON.stringify(spec.input ?? null), spec.key ?? null, spec.maxAttempts ?? 3, next],
  );
  if (!r.changes) return null;
  kick();
  return Number(r.lastInsertRowid);
}

let concurrency = Number(process.env.AGENT_CONCURRENCY || 3);
let active = 0;
let timer: NodeJS.Timeout | null = null;
let pumping = false;
let heartbeat: NodeJS.Timeout | null = null;
// Several processes (the server and a CLI run) can share one database. Each claims tasks
// under its own id and keeps a heartbeat on them; only tasks whose owner stopped
// heart-beating are taken back, so a live process never has its work stolen.
const WORKER_ID = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const STALE_AFTER_SECONDS = 90;

function recoverStale() {
  const n = run(
    `UPDATE tasks SET status='queued', owner=NULL WHERE status='running'
     AND (heartbeat_at IS NULL OR heartbeat_at < datetime('now', '-${STALE_AFTER_SECONDS} seconds'))`,
  );
  if (n.changes) log("orchestrator", `Re-queued ${n.changes} task(s) left running by a process that stopped`, { level: "warn" });
}

function claim(): Task | null {
  if (!isWorking()) return null; // outside the hour after a Scan click, queued tasks wait
  const row = get<any>(
    `UPDATE tasks SET status='running', started_at=datetime('now'), attempts=attempts+1, owner='${WORKER_ID}', heartbeat_at=datetime('now')
     WHERE id = (SELECT id FROM tasks WHERE status='queued' AND next_attempt_at <= datetime('now') ORDER BY id LIMIT 1) AND status='queued'
     RETURNING id, run_id, agent, company_id, input, attempts, max_attempts`,
  );
  if (!row) return null;
  return { ...row, input: parseJSON(row.input, null) };
}

async function execute(task: Task) {
  const fn = registry.get(task.agent)!;
  const ctx: TaskCtx = {
    task,
    runId: task.run_id,
    companyId: task.company_id,
    input: task.input,
    log: (message, data, level = "info") => log(task.agent, message, { runId: task.run_id, taskId: task.id, companyId: task.company_id, data, level }),
    enqueue: (spec) => enqueue({ runId: task.run_id, ...spec }),
  };
  const t0 = Date.now();
  const attemptId = insert("task_attempts", { task_id: task.id, run_id: task.run_id, company_id: task.company_id, agent: task.agent, attempt: task.attempts, worker: WORKER_ID });
  const endAttempt = (status: string, error: string | null, output: any = null) =>
    update("task_attempts", attemptId, { status, error, output, finished_at: sqlNow(), duration_ms: Date.now() - t0 });
  try {
    const output = await fn(ctx);
    update("tasks", task.id, { status: "succeeded", output: output ?? null, finished_at: sqlNow(), error: null });
    endAttempt("succeeded", null, output ?? null);
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (e instanceof NeedsHuman) {
      update("tasks", task.id, { status: "waiting_human", error: msg, finished_at: sqlNow() });
      endAttempt("waiting_human", msg);
      ctx.log(`Waiting for human: ${msg}`, null, "warn");
    } else if (e instanceof Permanent || task.attempts >= task.max_attempts) {
      update("tasks", task.id, { status: "failed", error: msg, finished_at: sqlNow() });
      endAttempt("failed", msg);
      ctx.log(`Failed after ${task.attempts} attempt(s): ${msg}`, { stack: e?.stack?.split("\n").slice(0, 4) }, "error");
    } else {
      const backoff = 15000 * 2 ** (task.attempts - 1);
      const next = new Date(Date.now() + backoff).toISOString().replace("T", " ").slice(0, 19);
      update("tasks", task.id, { status: "queued", error: msg, next_attempt_at: next });
      endAttempt("retrying", msg);
      ctx.log(`Attempt ${task.attempts} failed, retrying in ${backoff / 1000}s: ${msg}`, null, "warn");
    }
  } finally {
    if (task.run_id) finalizeRunIfDone(task.run_id);
  }
}

function sqlNow() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

export function finalizeRunIfDone(runId: number) {
  const open = get<{ n: number }>("SELECT COUNT(*) n FROM tasks WHERE run_id=? AND status IN ('queued','running')", [runId])!.n;
  if (open > 0) return;
  const counts = all<{ status: string; n: number }>("SELECT status, COUNT(*) n FROM tasks WHERE run_id=? GROUP BY status", [runId]);
  const by = Object.fromEntries(counts.map((c) => [c.status, c.n]));
  const r = get<{ status: string; summary: string }>("SELECT status, summary FROM runs WHERE id=?", [runId]);
  if (!r || r.status !== "running") return;
  const summary = { ...parseJSON(r.summary, {}), tasks: by };
  update("runs", runId, { status: by.failed ? "partial" : "succeeded", summary, finished_at: sqlNow() });
}

function kick() {
  if (!pumping) setImmediate(pump);
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (active < concurrency) {
      const t = claim();
      if (!t) break;
      active++;
      execute(t).finally(() => {
        active--;
        kick();
      });
    }
  } finally {
    pumping = false;
  }
}

export function startWorker() {
  recoverStale();
  if (!timer)
    timer = setInterval(() => {
      recoverStale();
      pump();
    }, 2000);
  if (!heartbeat) heartbeat = setInterval(() => run(`UPDATE tasks SET heartbeat_at=datetime('now') WHERE status='running' AND owner=?`, [WORKER_ID]), 20000);
  kick();
}
/** Tasks this process is running right now. */
export function activeTasks() {
  return active;
}
export function stopWorker() {
  if (timer) clearInterval(timer);
  if (heartbeat) clearInterval(heartbeat);
  timer = heartbeat = null;
}

/** Run until the queue has nothing due (CLI and tests). */
/** Runs one queued task right away, even outside the work window. Only for what the user just
 *  started themselves (an inbox test reply); everything else waits for the window. */
export async function runNow(taskId: number) {
  const row = get<any>(
    `UPDATE tasks SET status='running', started_at=datetime('now'), attempts=attempts+1, owner='${WORKER_ID}', heartbeat_at=datetime('now')
     WHERE id=? AND status='queued' RETURNING id, run_id, agent, company_id, input, attempts, max_attempts`,
    [taskId],
  );
  if (row) await execute({ ...row, input: parseJSON(row.input, null) });
}

export async function drain(maxMs = 30 * 60000) {
  const start = Date.now();
  startWorker();
  while (Date.now() - start < maxMs) {
    const due = get<{ n: number }>("SELECT COUNT(*) n FROM tasks WHERE status='running' OR (status='queued' AND next_attempt_at <= datetime('now'))")!.n;
    if (!due && active === 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  stopWorker();
}

export function retryTask(id: number) {
  run("UPDATE tasks SET status='queued', attempts=0, error=NULL, next_attempt_at=datetime('now') WHERE id=? AND status IN ('failed','waiting_human')", [id]);
  const t = get<{ run_id: number }>("SELECT run_id FROM tasks WHERE id=?", [id]);
  if (t?.run_id) run("UPDATE runs SET status='running', finished_at=NULL WHERE id=?", [t.run_id]);
  kick();
}

export function setConcurrency(n: number) {
  concurrency = n;
}
