// Early outreach drafts: written while a company waits for the Growth Lead's review (no contact
// lookup, no Hunter credit), never sendable without a recipient, re-addressed once a contact is
// found (keeping the Growth Lead's edits), and withdrawn if the company is marked not a fit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-early-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const { insert, get, all, update } = await import("../src/db.ts");
const { enqueue, drain } = await import("../src/orchestrator.ts");
const { readdress } = await import("../src/agents/outreach.ts");
const { approveAndSend } = await import("../src/send.ts");
const { setStatus } = await import("../src/status.ts");
await import("../src/app.ts");
process.on("exit", () => rmSync(DB, { force: true }));

let n = 0;
function company(status = "needs_human_review") {
  n++;
  const id = insert("companies", { name: `Acme${n}`, domain: `acme${n}.example`, website: `https://acme${n}.example`, status, icp_score: 55, icp_decision: "needs_review", icp_summary: "Selling to enterprises; hiring a security engineer." });
  insert("evidence", { company_id: id, signal: "enterprise", source_type: "website", url: `https://acme${n}.example`, quote: `Acme${n} is trusted by Fortune 500 security teams`, reason: "enterprise buyers", strength: "strong", verification: "verified", extracted_by: "rules" });
  return id;
}
async function early(id: number) {
  enqueue({ agent: "outreach_agent", companyId: id, input: { early: true }, key: `early:${id}:${Math.random()}` });
  await drain(20000);
  return get<any>("SELECT * FROM drafts WHERE company_id=? AND kind='initial' ORDER BY id DESC LIMIT 1", [id]);
}

test("a company awaiting review gets an early draft with no recipient, and it can't be sent", async () => {
  const id = company();
  const d = await early(id);
  assert.ok(d, "draft created");
  assert.equal(d.contact_id, null);
  assert.equal(JSON.parse(d.meta).early, true);
  assert.match(d.body, /^Hi there,/);
  assert.match(d.rationale, /^Early draft/);
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [id]).status, "needs_human_review"); // stage untouched
  await assert.rejects(approveAndSend(d.id, {}, "growth_lead"), /Qualify this company first/);
  assert.equal(get<any>("SELECT status FROM drafts WHERE id=?", [d.id]).status, "pending_approval");
});

test("early drafts are only for the review queue and companies with no contact found", async () => {
  assert.equal(await early(company("not_a_fit")), undefined);
  const id = company("contact_unavailable");
  insert("contacts", { company_id: id, full_name: "Vik Tor", first_name: "Vik", is_primary: 1, verification_status: "not_found" });
  const d = await early(id);
  assert.equal(d.contact_id, null); // a name without an email is not a recipient
  assert.match(d.rationale, /add the contact's email/);
});

test("greeting is re-addressed to the person found", () => {
  assert.equal(readdress("Hi there,\n\nBody", "Priya"), "Hi Priya,\n\nBody");
  assert.equal(readdress("Hello team,\n\nBody", "Priya"), "Hi Priya,\n\nBody");
  assert.equal(readdress("Body only", "Priya"), "Hi Priya,\n\nBody only");
});

test("after qualifying: an edited early draft keeps the edits and gets the name; an untouched one is rewritten", async () => {
  // Edited
  const a = company();
  const d = await early(a);
  update("drafts", d.id, { body: "Hi there,\n\nMy own words about Acme security reviews.\n\nBest,\nAryan" });
  setStatus(a, "icp_qualified", "growth_lead", "qualified", { force: true });
  setStatus(a, "contact_identified", "contact_agent", "found");
  const ct = insert("contacts", { company_id: a, full_name: "Priya Shah", first_name: "Priya", email: "priya@acme.example", is_primary: 1, verification_status: "valid", title: "Head of Security" });
  enqueue({ agent: "outreach_agent", companyId: a, input: { contactId: ct }, key: `outreach:initial:${a}:${ct}` });
  await drain(20000);
  const after = get<any>("SELECT * FROM drafts WHERE id=?", [d.id]);
  assert.equal(after.status, "pending_approval");
  assert.equal(after.contact_id, ct);
  assert.equal(after.body, "Hi Priya,\n\nMy own words about Acme security reviews.\n\nBest,\nAryan");
  assert.equal(JSON.parse(after.meta).early, false);
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [a]).status, "outreach_pending_approval");

  // Untouched
  const b = company();
  const e = await early(b);
  setStatus(b, "icp_qualified", "growth_lead", "qualified", { force: true });
  setStatus(b, "contact_identified", "contact_agent", "found");
  const ct2 = insert("contacts", { company_id: b, full_name: "Sam Lee", first_name: "Sam", email: "sam@acme.example", is_primary: 1, verification_status: "valid", title: "CTO" });
  enqueue({ agent: "outreach_agent", companyId: b, input: { contactId: ct2 }, key: `outreach:initial:${b}:${ct2}` });
  await drain(20000);
  assert.equal(get<any>("SELECT status FROM drafts WHERE id=?", [e.id]).status, "superseded");
  const fresh = all<any>("SELECT * FROM drafts WHERE company_id=? AND status='pending_approval'", [b]);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].contact_id, ct2);
  assert.match(fresh[0].body, /^Hi Sam,/);
});

test("marking the company not a fit withdraws its early draft", async () => {
  const id = company();
  const d = await early(id);
  setStatus(id, "not_a_fit", "growth_lead", "nope", { force: true });
  assert.equal(get<any>("SELECT status FROM drafts WHERE id=?", [d.id]).status, "superseded");
});

test("a qualified company with no contact email is sent to the fixed address", async () => {
  const id = insert("companies", { name: "NoMail", domain: "nomail.example", website: "https://nomail.example", status: "contact_unavailable", icp_decision: "icp_fit" });
  insert("contacts", { company_id: id, full_name: "Dan Ash", first_name: "Dan", title: "CEO", is_primary: 1, verification_status: "rejected" });
  const dId = insert("drafts", { company_id: id, contact_id: null, kind: "initial", subject: "SOC 2 at NoMail", body: "Hi Dan,\n\nSaw your SOC 2 push.\n\nWorth a chat?\n\nAryan", body_original: "x", subject_original: "x", status: "pending_approval", meta: JSON.stringify({ early: true }) });
  const r: any = await approveAndSend(dId, {}, "growth_lead");
  assert.equal(r.sent, true);
  const m = get<any>("SELECT to_addr FROM messages WHERE draft_id=?", [dId]);
  assert.equal(m.to_addr, "info@dayoneconsulting.in");
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [id]).status, "email_sent");
  assert.ok(get<any>("SELECT contact_id FROM threads WHERE id=?", [r.threadId]).contact_id, "the thread keeps the named person");
});
