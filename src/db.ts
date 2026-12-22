// Central database (Agent 5's storage).
// - DATABASE_URL set (Supabase Postgres): the live system. Vercel, the GitHub Actions worker
//   and the laptop all read and write the same database. SQL is translated in sqlpg.ts.
// - Otherwise: Node's built-in SQLite, one file under data/ (tests and offline use).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { toPg, ddlToPg, PG_FUNCTIONS } from "./sqlpg.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..");
const PG_URL = (process.env.DATABASE_URL || "").trim();
/** True when the app runs on Supabase Postgres instead of the local SQLite file. */
export const isPg = Boolean(PG_URL);
const PG_SCHEMA = (process.env.DB_SCHEMA || "app").replace(/[^a-z0-9_]/gi, "");
const DB_PATH = process.env.DB_PATH || path.join(ROOT, "data", "growth-ops.db");

export const db: DatabaseSync = isPg ? (null as any) : openSqlite();
function openSqlite() {
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const d = new DatabaseSync(DB_PATH);
  d.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  // JSON helpers with the same meaning as their Postgres versions in sqlpg.ts.
  const at = (doc: any, p: string) => {
    try {
      let v: any = JSON.parse(String(doc));
      for (const k of p.replace(/^\$\.?/, "").split(".").filter(Boolean)) v = v?.[k];
      return v;
    } catch {
      return undefined;
    }
  };
  d.function("jtxt", { deterministic: true }, (doc: any, p: any) => {
    const v = at(doc, p);
    return v == null ? null : typeof v === "object" ? JSON.stringify(v) : String(v);
  });
  d.function("jnum", { deterministic: true }, (doc: any, p: any) => {
    const n = Number(at(doc, p));
    return at(doc, p) == null || Number.isNaN(n) ? null : n;
  });
  d.function("jbool", { deterministic: true }, (doc: any, p: any) => {
    const v = at(doc, p);
    return v && v !== "false" && v !== "0" ? 1 : 0;
  });
  return d;
}

// ---------- Postgres bridge ----------
// The app's database calls are synchronous. For Postgres, a worker thread holds the connection
// and the caller waits on a shared flag until it answers (src/pgworker.mjs).
let pgb: { port: any; flag: Int32Array } | null = null;
function pgBridge() {
  if (pgb) return pgb;
  const sab = new SharedArrayBuffer(4);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL("./pgworker.mjs", import.meta.url), { workerData: { sab, port: port2, url: PG_URL, schema: PG_SCHEMA }, transferList: [port2] });
  worker.unref();
  (port1 as any).unref?.();
  pgb = { port: port1, flag: new Int32Array(sab) };
  return pgb;
}
/** Close the Postgres connection now (Vercel calls this at the end of each request; the next query reconnects). */
export function releaseDb() {
  if (isPg && pgb) pgSend({ sql: "", close: true });
}

function pgSend(msg: { sql: string; values?: any[]; exec?: boolean; close?: boolean }): { rows: any[]; rowCount: number } {
  const b = pgBridge();
  Atomics.store(b.flag, 0, 0);
  b.port.postMessage(msg);
  if (Atomics.wait(b.flag, 0, 0, 120000) === "timed-out") throw new Error("Database did not answer within 120 s");
  const m = receiveMessageOnPort(b.port);
  if (!m) throw new Error("Database reply missing");
  const r = m.message as any;
  if (r.error) {
    const e: any = new Error(`Database: ${r.error}${r.detail ? ` (${r.detail})` : ""} — in: ${msg.sql.slice(0, 160)}`);
    e.code = r.code;
    throw e;
  }
  return r;
}
function pgQuery(sql: string, params?: Params) {
  const p = params === undefined ? [] : Array.isArray(params) ? params.map(norm) : Object.fromEntries(Object.entries(params).map(([k, v]) => [k, norm(v)]));
  const { text, values } = toPg(sql, p);
  return pgSend({ sql: text, values });
}
/** Run SQL with no parameters (DDL, several statements). */
export function execSql(sql: string) {
  if (isPg) pgSend({ sql, exec: true });
  else db.exec(sql);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,              -- discovery | manual | followups | replies
  trigger TEXT NOT NULL,           -- cron | manual
  status TEXT NOT NULL DEFAULT 'running',  -- running | succeeded | failed | partial
  input TEXT, summary TEXT, error TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES runs(id),
  agent TEXT NOT NULL,
  company_id INTEGER,
  input TEXT, output TEXT,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | running | succeeded | failed | waiting_human | skipped
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  error TEXT,
  idempotency_key TEXT UNIQUE,
  next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS agent_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER, task_id INTEGER, company_id INTEGER,
  agent TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'info', message TEXT NOT NULL, data TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  name TEXT NOT NULL, norm_name TEXT NOT NULL, domain TEXT, website TEXT,
  funding_stage TEXT, funding_amount TEXT, category TEXT, description TEXT,
  sources TEXT NOT NULL DEFAULT '[]',     -- [{source,url,title,snippet,published_at}]
  stage1 TEXT,                             -- {stage:{pass,value,evidence}, category:{pass,value,evidence}, pass, reasons[]}
  decision TEXT NOT NULL DEFAULT 'pending', -- shortlisted | rejected | duplicate | already_tracked | over_limit | pending
  decision_reason TEXT,
  company_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, website TEXT NOT NULL,
  description TEXT, category TEXT, funding_stage TEXT, funding_amount TEXT,
  status TEXT NOT NULL DEFAULT 'discovered',
  stage1 TEXT, stage2 TEXT, icp_score REAL, icp_decision TEXT, icp_summary TEXT,
  discovery_run_id INTEGER, origin TEXT NOT NULL DEFAULT 'discovery',  -- discovery | manual
  last_researched_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS company_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source TEXT NOT NULL, url TEXT NOT NULL, title TEXT, snippet TEXT, published_at TEXT,
  UNIQUE(company_id, url)
);

CREATE TABLE IF NOT EXISTS evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  signal TEXT NOT NULL,          -- security | compliance | enterprise | hiring
  source_type TEXT NOT NULL,     -- website | greenhouse | lever | ashby | wellfound | indeed | g2 | news | web_search
  url TEXT, title TEXT, quote TEXT NOT NULL, reason TEXT,
  verification TEXT NOT NULL,    -- verified (quote found verbatim in fetched source) | inferred
  strength TEXT NOT NULL,        -- weak | moderate | strong
  extracted_by TEXT NOT NULL,    -- rules | llm
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(company_id, signal, url, quote)
);

CREATE TABLE IF NOT EXISTS source_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, url TEXT, items INTEGER DEFAULT 0,
  checked_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(company_id, source)
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  full_name TEXT, first_name TEXT, last_name TEXT, title TEXT,
  role_rank INTEGER, role_label TEXT, rationale TEXT,
  email TEXT, email_source TEXT, email_confidence INTEGER,
  verification_status TEXT,      -- valid | accept_all | unknown | invalid | not_checked | manual
  linkedin TEXT, person_source TEXT, person_source_url TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  alternatives TEXT,             -- other people considered, with why they lost
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_email ON contacts(company_id, email) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id),
  subject TEXT,
  state TEXT NOT NULL DEFAULT 'draft',   -- draft | awaiting_reply | replied | closed | paused
  followups_sent INTEGER NOT NULL DEFAULT 0,
  paused_until TEXT, next_followup_at TEXT,
  last_outbound_at TEXT, last_inbound_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id),
  thread_id INTEGER REFERENCES threads(id),
  kind TEXT NOT NULL,            -- initial | followup | scheduling | reply
  subject_original TEXT, body_original TEXT NOT NULL,
  subject TEXT, body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval', -- pending_approval | approved | sent | rejected | superseded | failed
  lint TEXT, rationale TEXT, preferences_applied TEXT, generated_by TEXT,
  meeting_id INTEGER, meta TEXT,
  approved_by TEXT, approved_at TEXT, sent_at TEXT, error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,       -- out | in
  from_addr TEXT, to_addr TEXT, subject TEXT, body TEXT NOT NULL,
  message_id TEXT UNIQUE, in_reply_to TEXT,
  draft_id INTEGER, delivery TEXT, -- smtp | local
  analysis TEXT,                 -- reply agent's structured understanding
  intent TEXT, recommended_action TEXT, needs_human INTEGER NOT NULL DEFAULT 0,
  handled INTEGER NOT NULL DEFAULT 0, handled_note TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id),
  thread_id INTEGER REFERENCES threads(id),
  status TEXT NOT NULL DEFAULT 'proposing', -- proposing | awaiting_prospect | confirming | booked | cancelled | expired
  proposed_slots TEXT NOT NULL DEFAULT '[]',
  start_utc TEXT, end_utc TEXT,
  calendar_event_id INTEGER, external_event_id TEXT, invite_sent INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, kind TEXT NOT NULL,   -- intro_call | busy
  start_utc TEXT NOT NULL, end_utc TEXT NOT NULL,
  attendees TEXT NOT NULL DEFAULT '[]', description TEXT,
  meeting_id INTEGER UNIQUE, external_id TEXT, provider TEXT NOT NULL DEFAULT 'local',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS crm_records (
  company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  external_company_id TEXT, external_contact_id TEXT,
  stage TEXT, payload TEXT, synced_at TEXT, provider TEXT NOT NULL DEFAULT 'local', last_error TEXT
);

CREATE TABLE IF NOT EXISTS crm_activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  type TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  synced INTEGER NOT NULL DEFAULT 0, external_id TEXT, error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  from_status TEXT, to_status TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  company_id INTEGER,
  before_subject TEXT, after_subject TEXT, before_body TEXT, after_body TEXT,
  edit_ratio REAL, observations TEXT, analyzed_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,       -- opening | pitch_placement | cta | length | tone | avoid_phrase | structure | other
  key TEXT NOT NULL,            -- stable merge key, e.g. "cta:max_words"
  rule TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'recurring',  -- recurring | company_specific | one_off
  status TEXT NOT NULL DEFAULT 'candidate', -- candidate | active | disabled
  support_count INTEGER NOT NULL DEFAULT 1,
  value TEXT, source TEXT NOT NULL DEFAULT 'learned', -- learned | manual | seed
  edit_ids TEXT NOT NULL DEFAULT '[]', company_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(key, scope, company_id)
);

CREATE TABLE IF NOT EXISTS approved_examples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER UNIQUE, company_id INTEGER, kind TEXT,
  subject TEXT, body TEXT NOT NULL, was_edited INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ICP Scanner: one row per company checked in a scan run (Hunter search or pasted websites).
CREATE TABLE IF NOT EXISTS icp_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  domain TEXT NOT NULL, name TEXT,
  origin TEXT NOT NULL,                     -- hunter | manual
  status TEXT NOT NULL DEFAULT 'queued',    -- queued | scanning | done | error
  verdict TEXT,                             -- icp_fit | needs_review | not_fit
  score REAL,
  hunter TEXT,                              -- Discover row (email counts)
  firmographics TEXT,                       -- Hunter company enrichment
  checks TEXT,                              -- firmographic / Stage 1 checks
  stage2 TEXT,                              -- signal scores, decision, reasons
  evidence TEXT, sources TEXT, summary TEXT, error TEXT,
  company_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(run_id, domain)
);

-- One row per execution of a task (tasks keeps only the latest attempt's state).
CREATE TABLE IF NOT EXISTS task_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL, run_id INTEGER, company_id INTEGER,
  agent TEXT NOT NULL, attempt INTEGER NOT NULL, worker TEXT,
  status TEXT NOT NULL DEFAULT 'running',   -- running | succeeded | failed | retrying | waiting_human
  error TEXT, output TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT, duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS task_attempts_task ON task_attempts(task_id);

-- Supabase live copy: triggers on mirrored tables write row ids here; the sync worker
-- pushes them to Supabase and deletes them once Supabase has accepted the change.
CREATE TABLE IF NOT EXISTS sync_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tbl TEXT NOT NULL, row_id INTEGER NOT NULL, op TEXT NOT NULL,   -- upsert | delete
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT);

-- Credits spent on paid/metered scrapers, per calendar month.
CREATE TABLE IF NOT EXISTS scraper_usage (
  month TEXT NOT NULL, provider TEXT NOT NULL, credits REAL NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (month, provider)
);

-- Ledger of external side effects (emails, invites, CRM writes). A retried
-- operation finds its key here and returns the stored result instead of acting twice.
CREATE TABLE IF NOT EXISTS suppressions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  company_id INTEGER, reason TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS actions (
  idempotency_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL, status TEXT NOT NULL, result TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;
// Additive migrations for databases created by earlier versions.
const ADDED: [string, string, string][] = [];
function addColumn(table: string, col: string, ddl: string) {
  if (isPg) return void ADDED.push([table, col, ddl]);
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}
if (!isPg) db.exec(SCHEMA);
addColumn("tasks", "owner", "TEXT");
addColumn("tasks", "heartbeat_at", "TEXT");
// Feedback loop: each correction keeps its situation and which parts changed (hook/body/CTA).
addColumn("edits", "context", "TEXT");
addColumn("edits", "parts", "TEXT");
// Scheduling state: times the prospect already turned down are never offered again.
addColumn("meetings", "rejected_slots", "TEXT NOT NULL DEFAULT '[]'");
addColumn("meetings", "offer_round", "INTEGER NOT NULL DEFAULT 0");
// Earlier versions could seed the same recurring preference more than once (NULL company_id
// slips past the UNIQUE constraint). Keep the copy with the most support.
const CLEANUP = `DELETE FROM preferences WHERE company_id IS NULL AND id NOT IN (
  SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY key, scope ORDER BY support_count DESC, id) rn FROM preferences WHERE company_id IS NULL) AS ranked WHERE rn = 1);
CREATE UNIQUE INDEX IF NOT EXISTS preferences_global_key ON preferences(key, scope) WHERE company_id IS NULL;
UPDATE contacts SET is_primary=1 WHERE id IN (SELECT (SELECT b.id FROM contacts b WHERE b.company_id=c.id ORDER BY CASE WHEN b.email IS NULL THEN 1 ELSE 0 END, COALESCE(b.role_rank, 99), b.id DESC LIMIT 1)
  FROM companies c WHERE EXISTS (SELECT 1 FROM contacts x WHERE x.company_id=c.id) AND NOT EXISTS (SELECT 1 FROM contacts p WHERE p.company_id=c.id AND p.is_primary=1));`;
if (isPg) {
  // One process at a time creates or upgrades the schema (Vercel, the worker and the laptop may start together).
  const migrations = ADDED.map(([t, c, ddl]) => `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${c} ${ddlToPg(ddl)};`).join("\n");
  pgSend({ sql: `BEGIN; SELECT pg_advisory_xact_lock(72131); ${PG_FUNCTIONS} ${ddlToPg(SCHEMA)} ${migrations} ${CLEANUP} COMMIT;`, exec: true });
} else db.exec(CLEANUP);

// ---------- helpers ----------
type Params = Record<string, any> | any[];

function bind(params?: Params): any[] {
  if (params === undefined) return [];
  if (Array.isArray(params)) return params.map(norm);
  const o: Record<string, any> = {};
  for (const [k, v] of Object.entries(params)) o[k] = norm(v);
  return [o];
}
function norm(v: any): any {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v !== null && typeof v === "object" && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

export function all<T = any>(sql: string, params?: Params): T[] {
  if (isPg) return pgQuery(sql, params).rows as T[];
  return db.prepare(sql).all(...bind(params)) as T[];
}
export function get<T = any>(sql: string, params?: Params): T | undefined {
  if (isPg) return pgQuery(sql, params).rows[0] as T | undefined;
  return db.prepare(sql).get(...bind(params)) as T | undefined;
}
export function run(sql: string, params?: Params): { changes: number; lastInsertRowid: number | bigint } {
  if (isPg) {
    const r = pgQuery(sql, params);
    return { changes: r.rowCount, lastInsertRowid: r.rows[0]?.id ?? 0 };
  }
  return db.prepare(sql).run(...bind(params)) as any;
}
export function insert(table: string, row: Record<string, any>): number {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined);
  const sql = `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((k) => "@" + k).join(",")})`;
  const o: Record<string, any> = {};
  for (const k of keys) o[k] = row[k];
  return Number(run(sql, o).lastInsertRowid);
}
export function update(table: string, id: number, patch: Record<string, any>, idCol = "id") {
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
  if (!keys.length) return;
  const o: Record<string, any> = { __id: id };
  for (const k of keys) o[k] = patch[k];
  run(`UPDATE ${table} SET ${keys.map((k) => `${k}=@${k}`).join(",")} WHERE ${idCol}=@__id`, o);
}
export function tx<T>(fn: () => T): T {
  execSql(isPg ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const r = fn();
    execSql("COMMIT");
    return r;
  } catch (e) {
    execSql("ROLLBACK");
    throw e;
  }
}
export function parseJSON<T = any>(s: string | null | undefined, fallback: T): T {
  if (s == null || s === "") return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
export function nowIso() {
  return new Date().toISOString();
}

/** Run an external side effect at most once per key. */
export async function once<T>(key: string, kind: string, fn: () => Promise<T>): Promise<{ result: T; replayed: boolean }> {
  const prev = get<{ status: string; result: string }>("SELECT status, result FROM actions WHERE idempotency_key=?", [key]);
  if (prev && prev.status === "done") return { result: parseJSON<T>(prev.result, null as any), replayed: true };
  if (prev && prev.status === "pending") {
    // A previous attempt crashed mid-flight. We cannot know whether the remote side acted,
    // so refuse to repeat it automatically; a human resolves it from the Agents page.
    throw new Error(`Action ${key} was interrupted earlier; marked for manual check to avoid a duplicate.`);
  }
  run("INSERT INTO actions (idempotency_key, kind, status) VALUES (?,?, 'pending') ON CONFLICT(idempotency_key) DO UPDATE SET kind=excluded.kind, status='pending', result=NULL, updated_at=datetime('now')", [key, kind]);
  try {
    const result = await fn();
    run("UPDATE actions SET status='done', result=?, updated_at=datetime('now') WHERE idempotency_key=?", [JSON.stringify(result ?? null), key]);
    return { result, replayed: false };
  } catch (e: any) {
    // Failed before/at the remote call: safe to retry.
    run("DELETE FROM actions WHERE idempotency_key=?", [key]);
    throw e;
  }
}
