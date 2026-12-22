// Fixes from the 2026-12-22 health check: network outages don't produce verdicts, missing data
// goes to review instead of rejection, email clean-up, holidays and requested periods in
// scheduling, funding amounts, one discovery run at a time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-healthfix-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";

const { isNetworkError } = await import("../src/agents/research.ts");
const { decide } = await import("../src/agents/qualification.ts");
const { tidyEmail, lintEmail } = await import("../src/agents/outreach.ts");
const { validateSlot, findSlots } = await import("../src/scheduling-rules.ts");
const { periodStart } = await import("../src/agents/replies.ts");
const { normalizeAmount, parseAmount } = await import("../src/agents/discovery.ts");
const { startDiscoveryRun } = await import("../src/scheduler.ts");
const { getSettings } = await import("../src/config.ts");

test.after(() => rmSync(DB, { force: true }));

test("connection failures are told apart from refusals", () => {
  for (const m of ["Groq request failed: fetch failed", "connect UND_ERR_CONNECT_TIMEOUT", "getaddrinfo ENOTFOUND api.groq.com", "The operation was aborted due to timeout"]) assert.ok(isNetworkError(m), m);
  for (const m of ["Groq openai/gpt-oss-120b failed (400): bad schema", "blocked (403)", "not found (404)"]) assert.ok(!isNetworkError(m), m);
});

test("an unreadable website or zero evidence goes to review, not rejection", () => {
  const low = { scores: [{ points: 30 }], certified: null } as any;
  assert.equal(decide(low, { websiteOk: false, jobSourcesOk: 0, evidenceCount: 0 }).decision, "needs_review");
  assert.equal(decide(low, { websiteOk: true, jobSourcesOk: 2, evidenceCount: 0 }).decision, "needs_review");
  // With a readable site and real evidence, a low score still drops the company.
  assert.equal(decide(low, { websiteOk: true, jobSourcesOk: 2, evidenceCount: 6 }).decision, "not_fit");
  // Already certified stays a hard no even when the site couldn't be read.
  const cert = { scores: [{ points: 30 }], certified: { cert: "SOC 2", item: { quote: "We are SOC 2 Type II certified" } } } as any;
  assert.equal(decide(cert, { websiteOk: false, jobSourcesOk: 0, evidenceCount: 1 }).decision, "not_fit");
});

test("drafts get a greeting and lose research source tags", () => {
  const raw = "I noticed Viktor is SOC 2 compliant (G2) and hiring (Indeed) [82]. Worth a chat?\n\nBest,\nGrowth Lead";
  const out = tidyEmail(raw, "Priya");
  assert.ok(out.startsWith("Hi Priya,\n\n"));
  assert.ok(!/\(G2\)|\(Indeed\)|\[82\]/.test(out));
  assert.ok(out.includes("SOC 2 compliant and hiring. Worth"));
  // An existing greeting is kept as is.
  assert.equal(tidyEmail("Hello Sam,\n\nThanks.", "Sam"), "Hello Sam,\n\nThanks.");
  const ctx = { companyName: "Viktor", evidenceText: "", prefs: [], kind: "initial" };
  const codes = lintEmail("Subject", raw, ctx).map((i) => i.code);
  assert.ok(codes.includes("no_greeting") && codes.includes("source_tag"));
});

test("no slots on holidays; the default list covers Christmas", () => {
  const cfg = getSettings().scheduling;
  assert.ok(cfg.holidays.includes("2026-12-25"));
  const now = new Date("2026-12-22T07:00:00Z");
  const xmas = validateSlot("2026-12-25T06:00:00Z", [], cfg, { now });
  assert.ok(!xmas.ok && xmas.problems.includes("falls on a holiday"));
  const slots = findSlots([], cfg, 3, { now });
  assert.ok(slots.length === 3 && !slots.some((s) => s.startsWith("2026-12-25") || s.startsWith("2026-12-31") || s.startsWith("2027-01-01")), slots.join());
});

test("a requested period moves the offer: 'next week' starts on that Monday", () => {
  const now = new Date("2026-12-22T07:00:00Z");
  const from = periodStart("2026-12-28", now)!;
  assert.equal(from.toISOString(), "2026-12-27T18:30:00.000Z"); // 28 Dec 00:00 IST
  const slots = findSlots([], getSettings().scheduling, 3, { now, notBefore: from });
  assert.ok(slots.every((s) => s >= "2026-12-28"), slots.join());
  assert.equal(periodStart("2026-12-01", now), undefined); // past
  assert.equal(periodStart("2028-01-01", now), undefined); // too far
  assert.equal(periodStart("next week", now), undefined);
});

test("funding amounts keep their unit or are dropped", () => {
  assert.equal(normalizeAmount("$34.5Million"), "$34.5M");
  assert.equal(normalizeAmount("$8"), null);
  assert.equal(normalizeAmount("$8", "Edgecom raises $8 million Series A"), "$8M");
  assert.equal(normalizeAmount("USD 150 million"), "$150M");
  assert.equal(normalizeAmount("€12M"), "€12M");
  assert.equal(parseAmount("Hercules raises $41M Series A"), "$41M");
});

test("only one discovery run at a time", () => {
  const a = startDiscoveryRun("manual");
  const b = startDiscoveryRun("manual");
  assert.equal(a, b);
});

test("the scheduler never starts discovery on its own", async () => {
  const { tick } = await import("../src/scheduler.ts");
  const { get } = await import("../src/db.ts");
  const before = get<{ n: number }>("SELECT COUNT(*) n FROM runs WHERE type='discovery'")!.n;
  tick(new Date("2026-12-23T02:31:00Z")); // Wednesday 08:01 IST, when the old daily run fired
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM runs WHERE type='discovery'")!.n, before);
});
