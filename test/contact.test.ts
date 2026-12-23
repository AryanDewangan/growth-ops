// Contact discovery against a mocked Hunter: executives are asked for first, a senior security
// or compliance head is looked for only when needed, off-domain emails are refused, and a re-run
// reuses the saved search instead of spending credits again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-contact-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.HUNTER_API_KEY = "test-key-not-real";
const { insert, get } = await import("../src/db.ts");
const { enqueue, drain } = await import("../src/orchestrator.ts");
const { classifyTitle, onDomain, searchContactNow } = await import("../src/agents/contact.ts");
const { enforceWorkWindow } = await import("../src/workWindow.ts");
const { run, all } = await import("../src/db.ts");
await import("../src/app.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const person = (first: string, last: string, position: string, email: string) => ({ value: email, first_name: first, last_name: last, position, confidence: 95, verification: { status: "valid" }, sources: [] });
const PEOPLE: Record<string, Record<string, any[]>> = {
  "brainy.example": {
    executive: [person("Ada", "Ng", "Chief Technology Officer", "ada@brainy.example"), person("Raj", "Mehta", "CEO", "raj@gmail.com")],
    senior: [person("Lena", "Park", "Head of Security", "lena@brainy.example")],
  },
  "founded.example": { executive: [person("Sam", "Lee", "Co-Founder", "sam@other.example")], senior: [] },
  // Like brain.co: the CEO has no email; executives with emails have titles off the role list.
  "leaders.example": {
    executive: [{ ...person("Dan", "Ash", "CEO", ""), value: null }, { ...person("Zara", "Ben", "Head of Government Engineering", "zara@leaders.example"), department: "it" }, { ...person("Shay", "Sp", "Head of Design", "shay@leaders.example"), department: "design" }],
    senior: [],
  },
};
const searches: string[] = [];
globalThis.fetch = (async (url: string) => {
  const u = new URL(url);
  if (u.hostname === "api.hunter.io" && u.pathname.endsWith("/domain-search")) {
    const d = u.searchParams.get("domain")!, s = u.searchParams.get("seniority") || "";
    searches.push(`${d}:${s}`);
    const emails = PEOPLE[d]?.[s] || [];
    return new Response(JSON.stringify({ data: { emails } }), { status: 200, headers: { "x-credits-used": emails.length ? "1" : "0" } });
  }
  if (u.hostname === "api.hunter.io" && u.pathname.endsWith("/email-verifier")) return new Response(JSON.stringify({ data: { status: "valid" } }), { status: 200, headers: { "x-credits-used": "0.5" } });
  if (u.hostname === "api.hunter.io" && u.pathname.endsWith("/email-finder")) return new Response(JSON.stringify({ data: {} }), { status: 200 });
  return new Response("not found", { status: 404 });
}) as any;

async function find(domain: string) {
  const id = get<any>("SELECT id FROM companies WHERE domain=?", [domain])?.id ?? insert("companies", { name: domain, domain, website: `https://${domain}`, status: "icp_qualified" });
  enqueue({ agent: "contact_agent", companyId: id, key: `contact:${id}:${Math.random()}` });
  await drain(20000);
  return { id, ct: get<any>("SELECT * FROM contacts WHERE company_id=? AND is_primary=1", [id]), company: get<any>("SELECT status FROM companies WHERE id=?", [id]) };
}

test("titles: founders count as a last resort; the company's domain is required", () => {
  assert.equal(classifyTitle("Co-Founder")?.label, "Founder");
  assert.equal(classifyTitle("Co-founder & CEO")?.label, "CEO");
  assert.equal(classifyTitle("Co-founder, CTO")?.label, "CTO");
  assert.equal(classifyTitle("Founding Engineer"), null);
  assert.ok(onDomain("a@brainy.example", "brainy.example"));
  assert.ok(onDomain("a@eu.brainy.example", "www.brainy.example"));
  assert.ok(!onDomain("a@gmail.com", "brainy.example"));
  assert.ok(!onDomain("a@notbrainy.example", "brainy.example"));
});

test("executives first, then a senior security head outranks the CTO; re-runs use the saved search", async () => {
  const { ct, company } = await find("brainy.example");
  assert.deepEqual(searches, ["brainy.example:executive", "brainy.example:senior"]);
  assert.equal(ct.full_name, "Lena Park");
  assert.equal(ct.role_label, "Head of Security");
  assert.equal(ct.email, "lena@brainy.example");
  assert.ok(["contact_identified", "outreach_pending_approval"].includes(company.status), company.status);

  searches.length = 0;
  const again = await find("brainy.example");
  assert.deepEqual(searches, [], "a re-run must not search Hunter again");
  assert.equal(again.ct.email, "lena@brainy.example");
});

test("an email on another domain is never used", async () => {
  const { ct, company } = await find("founded.example");
  assert.equal(ct.full_name, "Sam Lee");
  assert.equal(ct.role_label, "Founder");
  assert.equal(ct.email, null);
  assert.equal(company.status, "contact_unavailable");
  assert.match(ct.alternatives, /not on founded\.example/);
});

test("no usable email for anyone on the role list: falls back to a senior leader Hunter has an email for", async () => {
  const { ct, company } = await find("leaders.example");
  assert.equal(ct.full_name, "Zara Ben", ct.rationale);
  assert.equal(ct.email, "zara@leaders.example");
  assert.equal(ct.role_label, "Senior leader");
  assert.match(ct.rationale, /Skipped for lack of a usable email: Dan Ash \(CEO\)/);
  assert.ok(["contact_identified", "outreach_pending_approval"].includes(company.status), company.status);
});

test("Search again runs at once, even outside the hour after a Scan", async () => {
  run("DELETE FROM settings WHERE key='work_window'");
  enforceWorkWindow(true);
  try {
    PEOPLE["now.example"] = { executive: [person("Mo", "Diaz", "Chief Information Security Officer", "mo@now.example")], senior: [] };
    const id = insert("companies", { name: "Now", domain: "now.example", website: "https://now.example", status: "contact_unavailable" });
    const r = await searchContactNow(id, `contact:${id}:manual:test`);
    assert.equal(r.ok, true, String(r.error));
    assert.equal(r.contact.full_name, "Mo Diaz");
    assert.equal(r.contact.email, "mo@now.example");
  } finally {
    enforceWorkWindow(false);
  }
});

test("leftover repeat searches for one company are skipped, so Hunter is asked only once", async () => {
  PEOPLE["dup.example"] = { executive: [person("Ivy", "Roe", "Chief Technology Officer", "ivy@dup.example")], senior: [] };
  const id = insert("companies", { name: "Dup", domain: "dup.example", website: "https://dup.example", status: "icp_qualified" });
  for (let i = 0; i < 3; i++) enqueue({ agent: "contact_agent", companyId: id, key: `contact:${id}:dup:${i}` });
  searches.length = 0;
  await drain(20000);
  assert.deepEqual(searches.filter((x) => x.startsWith("dup.example")), ["dup.example:executive", "dup.example:senior"], "one search, not three");
  const out = all<any>("SELECT output FROM tasks WHERE agent='contact_agent' AND company_id=? ORDER BY id", [id]).map((r) => JSON.parse(r.output));
  assert.equal(out.filter((o) => o?.skipped).length, 2);
});
