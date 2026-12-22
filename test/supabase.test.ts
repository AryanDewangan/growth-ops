import { test as nodeTest } from "node:test";
// These tests cover the one-way copy from the local SQLite file to Supabase. When Supabase is
// the app's own database (DATABASE_URL), that copy is switched off, so they don't apply.
const test = (name: string, fn: (t: any) => any) => nodeTest(name, { skip: process.env.DATABASE_URL ? "Supabase is the database; no copy needed" : false }, fn);
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-sb-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.SUPABASE_URL = "https://test-project.supabase.co/";
process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJ.test-not-real";
const { db, insert, update, run, get } = await import("../src/db.ts");
const sb = await import("../src/sync/supabase.ts");
const orch = await import("../src/orchestrator.ts");
process.on("exit", () => rmSync(DB, { force: true }));

// A tiny fake PostgREST: keeps rows per table in memory.
type Req = { method: string; url: string; headers: any; body: any };
function fakeSupabase(opts: { fail?: (r: Req) => Response | null } = {}) {
  const tables = new Map<string, Map<number, any>>();
  const reqs: Req[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const r: Req = { method: init.method || "GET", url: url.toString(), headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null };
    reqs.push(r);
    const failed = opts.fail?.(r);
    if (failed) return failed;
    const t = url.pathname.replace("/rest/v1/", "");
    const store = tables.get(t) || new Map();
    tables.set(t, store);
    if (r.method === "POST") for (const row of r.body) store.set(row.id, { ...(store.get(row.id) || {}), ...row });
    if (r.method === "DELETE") for (const id of (url.searchParams.get("id") || "").replace(/^in\.\(|\)$/g, "").split(",")) store.delete(Number(id));
    if (r.method === "GET") return new Response(JSON.stringify([...store.values()].map((x) => ({ id: x.id }))), { status: 200 });
    return new Response(null, { status: 201 });
  }) as any;
  return { tables, reqs, restore: () => (globalThis.fetch = real) };
}

test("schema SQL covers the three groups, uses jsonb/timestamptz, RLS and Realtime", () => {
  const sql = sb.schemaSql();
  for (const t of ["companies", "evidence", "preferences", "edits", "runs", "tasks", "task_attempts", "agent_log"]) assert.match(sql, new RegExp(`create table if not exists public\\.${t} \\(`));
  assert.match(sql, /companies \(\n  id bigint primary key/);
  assert.match(sql, /stage2 jsonb/);
  assert.match(sql, /created_at timestamptz/);
  assert.match(sql, /alter table public\.task_attempts enable row level security/);
  assert.match(sql, /supabase_realtime/);
  assert.doesNotMatch(sql, /public\.settings|public\.actions|sync_outbox/); // config, side-effect ledger and outbox stay local
});

test("local rows convert to Supabase rows (JSON → objects, SQLite times → UTC ISO)", () => {
  const r = sb.toRemote("companies", { id: 1, stage2: '{"score":9}', stage1: "not json", created_at: "2026-12-21 10:30:00", name: "Acme" });
  assert.deepEqual(r.stage2, { score: 9 });
  assert.equal(r.stage1, "not json");
  assert.equal(r.created_at, "2026-12-21T10:30:00Z");
  assert.equal(sb.toTimestamp("2026-12-21T10:30:00.123Z"), "2026-12-21T10:30:00.123Z");
  assert.equal(sb.toTimestamp("soon"), null);
});

test("inserts, updates and deletes reach Supabase; the key goes in headers only", async () => {
  sb.installTriggers(true);
  const fake = fakeSupabase();
  try {
    const id = insert("companies", { name: "Acme", domain: "acme.example", website: "https://acme.example", stage2: JSON.stringify({ score: 7 }) });
    update("companies", id, { status: "icp_qualified" });
    const ev = insert("evidence", { company_id: id, signal: "security", source_type: "website", quote: "SOC 2 Type II", verification: "verified", strength: "strong", extracted_by: "rules" });
    insert("preferences", { category: "cta", key: "cta:max_words", rule: "Keep the CTA under 12 words" });
    while (await sb.syncOnce()) {}
    assert.equal(fake.tables.get("companies")!.get(id).status, "icp_qualified");
    assert.deepEqual(fake.tables.get("companies")!.get(id).stage2, { score: 7 });
    assert.ok(fake.tables.get("evidence")!.get(ev));
    assert.equal(fake.tables.get("preferences")!.size, 1);
    const post = fake.reqs.find((r) => r.method === "POST")!;
    assert.equal(post.headers.apikey, "eyJ.test-not-real");
    assert.equal(post.headers.authorization, "Bearer eyJ.test-not-real");
    assert.match(post.headers.prefer, /merge-duplicates/);
    assert.match(post.url, /^https:\/\/test-project\.supabase\.co\/rest\/v1\/\w+\?on_conflict=id$/); // trailing slash trimmed, no key in URL
    assert.ok(fake.reqs.every((r) => !r.url.includes("eyJ")));

    run("DELETE FROM evidence WHERE id=?", [ev]);
    while (await sb.syncOnce()) {}
    assert.equal(fake.tables.get("evidence")!.has(ev), false);
    assert.equal(get<any>("SELECT COUNT(*) n FROM sync_outbox").n, 0);
  } finally {
    fake.restore();
  }
});

test("each agent attempt is recorded and mirrored, including retries", async () => {
  const fake = fakeSupabase();
  try {
    let calls = 0;
    orch.registerAgent("flaky_test_agent", async (ctx: any) => {
      calls++;
      ctx.log(`attempt ${calls}`);
      if (calls === 1) throw new Error("temporary outage");
      return { ok: true };
    });
    const runId = insert("runs", { type: "manual", trigger: "manual" });
    orch.enqueue({ runId, agent: "flaky_test_agent", input: {}, key: "flaky-1" });
    run("UPDATE tasks SET next_attempt_at=datetime('now','-1 minute')");
    await orch.drain();
    run("UPDATE tasks SET next_attempt_at=datetime('now','-1 minute') WHERE status='queued'");
    await orch.drain();
    const attempts = db.prepare("SELECT attempt, status, error, duration_ms FROM task_attempts WHERE agent='flaky_test_agent' ORDER BY id").all() as any[];
    assert.deepEqual(attempts.map((a) => [a.attempt, a.status]), [[1, "retrying"], [2, "succeeded"]]);
    assert.equal(attempts[0].error, "temporary outage");
    assert.ok(attempts.every((a) => a.duration_ms >= 0));
    while (await sb.syncOnce()) {}
    const remote = [...fake.tables.get("task_attempts")!.values()].filter((a) => a.agent === "flaky_test_agent");
    assert.equal(remote.length, 2);
    assert.equal(remote.find((a) => a.attempt === 2).status, "succeeded");
    assert.ok([...fake.tables.get("agent_log")!.values()].some((l) => l.message === "attempt 2"));
    assert.ok(fake.tables.get("tasks")!.size >= 1);
  } finally {
    fake.restore();
  }
});

test("when Supabase is down nothing is lost: changes wait and go out later", async () => {
  const down = fakeSupabase({ fail: () => new Response(JSON.stringify({ message: "upstream unavailable" }), { status: 503 }) });
  const id = insert("companies", { name: "Later Co", domain: "later.example", website: "https://later.example" });
  try {
    await assert.rejects(() => sb.syncOnce(), /503/);
    assert.ok(get<any>("SELECT COUNT(*) n FROM sync_outbox").n > 0);
  } finally {
    down.restore();
  }
  const up = fakeSupabase();
  try {
    while (await sb.syncOnce()) {}
    assert.equal(up.tables.get("companies")!.get(id).name, "Later Co");
    assert.equal(get<any>("SELECT COUNT(*) n FROM sync_outbox").n, 0);
  } finally {
    up.restore();
  }
});

test("a missing Supabase table gives a clear fix", async () => {
  insert("companies", { name: "Hint Co", domain: "hint.example", website: "https://hint.example" });
  const fake = fakeSupabase({ fail: () => new Response(JSON.stringify({ code: "PGRST205", message: "Could not find the table 'public.companies'" }), { status: 404 }) });
  try {
    await assert.rejects(() => sb.syncOnce(), (e: any) => /schema SQL/.test(e.hint));
  } finally {
    fake.restore();
    run("DELETE FROM sync_outbox");
  }
});

test("full resync re-sends everything and removes rows deleted locally", async () => {
  const fake = fakeSupabase();
  try {
    fake.tables.set("companies", new Map([[999999, { id: 999999, name: "Ghost" }]]));
    const r = await sb.fullResync();
    assert.equal(r.removed, 1);
    sb.stopSync();
    while (await sb.syncOnce()) {}
    assert.equal(fake.tables.get("companies")!.has(999999), false);
    assert.equal(fake.tables.get("companies")!.size, get<any>("SELECT COUNT(*) n FROM companies").n);
  } finally {
    fake.restore();
  }
});

test("without Supabase, no triggers and no outbox growth", () => {
  sb.installTriggers(false);
  insert("companies", { name: "Quiet Co", domain: "quiet.example", website: "https://quiet.example" });
  assert.equal(get<any>("SELECT COUNT(*) n FROM sync_outbox").n, 0);
  assert.equal(get<any>("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'sync_%'").n, 0);
});

test("emails, meetings and CRM records are mirrored; crm_records is keyed by company", async () => {
  const { TABLES, schemaSql, keyOf, toRemote } = await import("../src/sync/supabase.ts");
  for (const t of ["threads", "messages", "meetings", "calendar_events", "crm_records", "crm_activities"]) assert.ok(TABLES.includes(t), t);
  assert.equal(keyOf("crm_records"), "company_id");
  assert.equal(keyOf("messages"), "id");
  const sql = schemaSql();
  assert.match(sql, /create table if not exists public\.crm_records \(\n  company_id bigint primary key,/);
  assert.match(sql, /crm_synced_at timestamptz/);
  assert.doesNotMatch(sql.split("create table if not exists public.crm_records")[1].split(");")[0], /\n  synced_at timestamptz,/);
  const r = toRemote("crm_records", { company_id: 7, stage: "email_sent", payload: '{"a":1}', synced_at: "2026-12-22 10:00:00" });
  assert.equal(r.crm_synced_at, "2026-12-22T10:00:00Z");
  assert.deepEqual(r.payload, { a: 1 });
  assert.notEqual(r.synced_at, "2026-12-22T10:00:00Z");
});
