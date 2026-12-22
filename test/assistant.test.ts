// Dashboard assistant: finds the companies a question is about, gathers their records, works out
// the next step in code, and (without Groq) answers straight from the records.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-assistant-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const { insert } = await import("../src/db.ts");
const { ask, companiesIn, dossier, nextStep, pipelineOverview } = await import("../src/assistant.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const zeta = insert("companies", { name: "Zeta Labs", domain: "zetalabs.example", website: "https://zetalabs.example", status: "needs_human_review", icp_score: 55, icp_decision: "needs_review" });
const orbit = insert("companies", { name: "Orbit", domain: "orbit.example", website: "https://orbit.example", status: "email_sent", icp_score: 81, icp_decision: "icp_fit" });
insert("companies", { name: "Loop Test Co", domain: "loop.example", website: "https://loop.example", status: "discovered", origin: "loop_test" });
insert("contacts", { company_id: orbit, full_name: "Dana Ray", title: "CTO", email: "dana@orbit.example", verification_status: "valid", is_primary: 1 });
insert("drafts", { company_id: zeta, kind: "initial", status: "pending_approval", subject: "Quick question", body: "Hi there,\n\nHello.", body_original: "Hi there,\n\nHello.", subject_original: "Quick question", contact_id: null, meta: { early: true } });

test("finds companies by name or domain, whole words only, never test companies", () => {
  assert.deepEqual(companiesIn("Where is Zeta Labs?").map((c) => c.id), [zeta]);
  assert.deepEqual(companiesIn("check orbit.example please").map((c) => c.id), [orbit]);
  assert.equal(companiesIn("the orbital launch").length, 0);
  assert.equal(companiesIn("Loop Test Co").length, 0);
});

test("the next step comes from the stage, and early drafts are never offered for approval", () => {
  const r = nextStep("needs_human_review", true);
  assert.equal(r.needs_you, true);
  assert.match(r.next, /Qualify or Not a fit/);
  assert.match(r.next, /early draft/);
  assert.equal(nextStep("email_sent", false).needs_you, false);
});

test("the dossier and overview carry stage, score, contact and drafts", () => {
  const d: any = dossier(zeta);
  assert.equal(d.stage_key, "needs_human_review");
  assert.equal(d.icp.score, 55);
  assert.equal(d.drafts[0].early_no_recipient, true);
  assert.equal(d.needs_you, true);
  const o = pipelineOverview();
  assert.equal(o.length, 2);
  assert.match(o.find((c) => c.name === "Orbit")!.contact!, /Dana Ray <dana@orbit.example>/);
});

test("without Groq it answers from the records, and follow-ups keep the company in focus", async () => {
  const r = await ask([{ role: "user", content: "Tell me about Orbit" }]);
  assert.equal(r.by, "rules");
  assert.match(r.answer, /Orbit .* is at “Email Sent”/i);
  assert.match(r.answer, /Dana Ray, CTO <dana@orbit.example>/);
  const f = await ask([{ role: "user", content: "Tell me about Orbit" }, { role: "assistant", content: r.answer }, { role: "user", content: "and its contact?" }]);
  assert.deepEqual(f.companies.map((c) => c.id), [orbit]);
  const needs = await ask([{ role: "user", content: "Which companies need my review?" }]);
  assert.match(needs.answer, /Zeta Labs/);
  assert.doesNotMatch(needs.answer, /Orbit/);
});

test("the open company page is used when the question names none", async () => {
  const r = await ask([{ role: "user", content: "Summarise this company" }], { companyId: zeta });
  assert.deepEqual(r.companies.map((c) => c.id), [zeta]);
  await assert.rejects(ask([{ role: "user", content: "  " }]), /Ask a question/);
});
