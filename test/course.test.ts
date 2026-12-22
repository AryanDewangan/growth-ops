// Course-alignment features (MU-AIAS Sessions 2–4): hard rules, test inbox, correction memory,
// disagreement score, and the scheduling loop's memory and caps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-course-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const { insert, get, run, all } = await import("../src/db.ts");
const { saveSettings } = await import("../src/config.ts");
const { existingCustomer, deliveryTarget } = await import("../src/guardrails.ts");
const { approveAndSend } = await import("../src/send.ts");
const { captureEdit, disagreementMetrics, isoWeek } = await import("../src/agents/learning.ts");
const { retrieveCorrections, correctionsForPrompt, keywordScore, changedParts } = await import("../src/agents/corrections.ts");
const { proposeSlots } = await import("../src/agents/scheduling.ts");
const orch = await import("../src/orchestrator.ts");
await import("../src/app.ts");
process.on("exit", () => rmSync(DB, { force: true }));

let n = 0;
function company(over: Record<string, any> = {}) {
  n++;
  const id = insert("companies", { name: `Co${n}`, domain: `co${n}.example`, website: `https://co${n}.example`, funding_stage: "Series B", category: "B2B fintech SaaS", description: "Payments infrastructure for lenders", ...over });
  const contact = insert("contacts", { company_id: id, full_name: "Asha Rao", first_name: "Asha", title: "CTO", role_label: "CTO", role_rank: 5, email: `asha@co${n}.example`, verification_status: "valid", is_primary: 1 });
  return { id, contact };
}

test("existing customers: matched by domain, subdomain or email, and never emailed", async () => {
  saveSettings({ icp: { existingCustomerDomains: ["customer.example"] } } as any);
  assert.equal(existingCustomer("customer.example"), "customer.example");
  assert.equal(existingCustomer("https://www.app.customer.example/login"), "customer.example");
  assert.equal(existingCustomer("cto@customer.example"), "customer.example");
  assert.equal(existingCustomer("notcustomer.example"), null);
  const c = company({ domain: "customer.example" });
  const draftId = insert("drafts", { company_id: c.id, contact_id: c.contact, kind: "initial", body_original: "Hi", body: "Hi Asha,\n\nQuick question?\n\nBest", subject: "Hello", status: "pending_approval" });
  await assert.rejects(() => approveAndSend(draftId, {}, "growth_lead"), /existing Sprinto customer/);
  assert.equal(get<any>("SELECT status FROM drafts WHERE id=?", [draftId]).status, "rejected");
  assert.equal(get<any>("SELECT COUNT(*) n FROM messages").n, 0);
  saveSettings({ icp: { existingCustomerDomains: [] } } as any);
});

test("existing customers are never researched: qualification short-circuits", async () => {
  saveSettings({ icp: { existingCustomerDomains: ["paying.example"] } } as any);
  const c = company({ domain: "paying.example", status: "researching" });
  orch.enqueue({ agent: "qualification_agent", companyId: c.id, key: `q:${c.id}` });
  await orch.drain();
  const row = get<any>("SELECT status, icp_decision, icp_summary FROM companies WHERE id=?", [c.id]);
  assert.equal(row.icp_decision, "not_fit");
  assert.equal(row.status, "not_a_fit");
  assert.match(row.icp_summary, /existing Sprinto customer/);
  assert.equal(get<any>("SELECT COUNT(*) n FROM tasks WHERE agent='contact_agent' AND company_id=?", [c.id]).n, 0);
  saveSettings({ icp: { existingCustomerDomains: [] } } as any);
});

test("fixed recipient: every email and invite goes to blacklistgamers05@gmail.com, and the send record says so", async () => {
  assert.deepEqual(deliveryTarget("asha@co.example"), { to: "blacklistgamers05@gmail.com", redirected: true, original: "asha@co.example" });
  saveSettings({ outreach: { testInbox: "growth-test@sprinto.example" } } as any); // the old setting no longer changes anything
  assert.equal(deliveryTarget("asha@co.example").to, "blacklistgamers05@gmail.com");
  saveSettings({ outreach: { testInbox: "" } } as any);
  const c = company();
  run("UPDATE companies SET status='outreach_pending_approval' WHERE id=?", [c.id]);
  const draftId = insert("drafts", { company_id: c.id, contact_id: c.contact, kind: "initial", body_original: "Hi Asha,\n\nIs a short call worth it?\n\nBest", body: "Hi Asha,\n\nIs a short call worth it?\n\nBest", subject: "SOC 2", status: "pending_approval" });
  await approveAndSend(draftId, {}, "growth_lead");
  const h = get<any>("SELECT reason FROM status_history WHERE company_id=? ORDER BY id DESC LIMIT 1", [c.id]);
  assert.match(h.reason, /delivered to blacklistgamers05@gmail\.com/);
});

test("a correction keeps the situation and which parts changed", async () => {
  const c = company();
  const evId = insert("evidence", { company_id: c.id, signal: "compliance", source_type: "website", quote: "Working towards SOC 2", verification: "verified", strength: "strong", extracted_by: "rules" });
  const draftId = insert("drafts", { company_id: c.id, contact_id: c.contact, kind: "initial", body_original: "x", body: "x", status: "pending_approval", rationale: `Angle (opening uses evidence #${evId})` });
  const before = "Hi Asha,\n\nI hope this email finds you well. Sprinto automates SOC 2 for fintechs. Would you be open to a 30-minute call next week?\n\nBest";
  const after = "Hi Asha,\n\nSaw you're working towards SOC 2. Sprinto automates SOC 2 for fintechs. Worth a quick chat?\n\nBest";
  await captureEdit({ id: draftId, company_id: c.id, contact_id: c.contact, rationale: `Angle (opening uses evidence #${evId})`, subject: "SOC 2", body: before, kind: "initial" }, "SOC 2", after, `Co${n}`);
  const e = get<any>("SELECT context, parts FROM edits WHERE draft_id=?", [draftId]);
  const ctx = JSON.parse(e.context);
  assert.equal(ctx.segment, "fintech");
  assert.equal(ctx.stage, "Series B");
  assert.equal(ctx.role, "CTO");
  assert.equal(ctx.trigger, "compliance");
  assert.equal(ctx.triggerQuote, "Working towards SOC 2");
  const parts = JSON.parse(e.parts);
  assert.equal(parts.hook, true);
  assert.equal(parts.cta, true);
  assert.equal(changedParts({ subject: "a", body: before }, { subject: "a", body: before }).hook, false);
});

test("retrieval: segment-aware, floor-gated, top K, and the prompt block carries before/after with context", () => {
  run("DELETE FROM edits");
  const sit = (over: any) => JSON.stringify({ company: "X", domain: "x.example", stage: "Series B", segment: "fintech", role: "CTO", trigger: "compliance", triggerQuote: null, kind: "initial", text: "Series B fintech payments lenders CTO compliance SOC 2", ...over });
  const owner = company();
  const draft = () => insert("drafts", { company_id: owner.id, contact_id: owner.contact, kind: "initial", body_original: "x", body: "x", status: "sent" });
  for (let i = 0; i < 7; i++) insert("edits", { draft_id: draft(), company_id: 999, before_body: `before ${i}`, after_body: `after ${i}`, edit_ratio: 0.3, context: sit({}), parts: JSON.stringify({ hook: true, body: false, cta: true, subject: false }) });
  insert("edits", { draft_id: draft(), company_id: 998, before_body: "health before", after_body: "health after", edit_ratio: 0.3, context: sit({ segment: "healthtech", stage: "Series C", role: "CEO", trigger: "enterprise", text: "clinic patients hospital" }) });
  const now = { company: "New", domain: "new.example", stage: "Series B", segment: "fintech", role: "CTO", trigger: "compliance", triggerQuote: null, kind: "initial", text: "Series B fintech lending CTO compliance" };
  const got = retrieveCorrections(now as any);
  assert.equal(got.length, 5, "top 5");
  assert.ok(got.every((g) => g.situation.segment === "fintech"));
  assert.ok(!got.some((g) => g.before === "health before"), "unrelated situation stays below the floor");
  const block = correctionsForPrompt(got);
  assert.match(block, /BEFORE:\nbefore \d\nAFTER:\nafter \d/);
  assert.match(block, /Series B · fintech · CTO · opened on compliance/);
  assert.match(block, /changed: hook, cta/);
  // Nothing relevant → nothing passed.
  const none = retrieveCorrections({ ...now, segment: "gaming", stage: "Seed", role: "CMO", trigger: "hiring", text: "mobile games studio" } as any);
  assert.equal(none.length, 0);
  assert.equal(correctionsForPrompt(none), "");
  assert.ok(keywordScore("series b fintech", "fintech series b") > 0.9);
});

test("disagreement score: 0 untouched, edit share, 100 rejected; per role per week; needs N; flags", () => {
  run("DELETE FROM drafts"); run("DELETE FROM edits"); run("DELETE FROM messages"); run("DELETE FROM threads");
  saveSettings({ learning: { disagreementMinN: 4, disagreementFlagAt: 30 } } as any);
  const c = company();
  const mk = (status: string, ratio: number | null, replied = false) => {
    const thread = insert("threads", { company_id: c.id, contact_id: c.contact, subject: "s", state: "awaiting_reply" });
    const d = insert("drafts", { company_id: c.id, contact_id: c.contact, thread_id: thread, kind: "initial", body_original: "b", body: "b", status, approved_at: status === "rejected" ? null : new Date().toISOString() });
    if (ratio) insert("edits", { draft_id: d, company_id: c.id, before_body: "a", after_body: "b", edit_ratio: ratio });
    if (replied) insert("messages", { thread_id: thread, direction: "in", body: "Sounds good", message_id: `<r${d}@x>` });
  };
  mk("sent", null, true); mk("sent", 0.4); mk("rejected", null); mk("sent", null);
  const m = disagreementMetrics();
  const g = m.byRoleWeek.find((x) => x.role === "CTO")!;
  assert.equal(g.week, isoWeek(new Date().toISOString()));
  assert.equal(g.n, 4);
  assert.equal(g.score, Math.round((0 + 40 + 100 + 0) / 4)); // 35
  assert.equal(g.flagged, true);
  assert.equal(g.editRate, 25);
  assert.equal(g.avgEditSize, 40);
  assert.equal(g.rejectionRate, 25);
  assert.equal(g.replyRate, 33);
  assert.deepEqual(m.outcome.untouched, { sent: 2, replied: 1 });
  saveSettings({ learning: { disagreementMinN: 50 } } as any);
  assert.equal(disagreementMetrics().byRoleWeek[0].score, null, "hidden until N outputs");
  saveSettings({ learning: { disagreementMinN: 5 } } as any);
});

test("scheduling never re-offers times the prospect passed on, and hands off at the round cap", async () => {
  const c = company();
  run("UPDATE companies SET status='interested' WHERE id=?", [c.id]);
  const thread = insert("threads", { company_id: c.id, contact_id: c.contact, subject: "Intro", state: "replied" });
  const seen = new Set<string>();
  for (let round = 1; round <= 3; round++) {
    const { slots } = await proposeSlots(c.id, thread);
    for (const s of slots) {
      assert.ok(!seen.has(s), `slot ${s} offered twice`);
      seen.add(s);
    }
    run("UPDATE drafts SET status='superseded' WHERE company_id=?", [c.id]);
  }
  const m = get<any>("SELECT offer_round, rejected_slots FROM meetings WHERE company_id=?", [c.id]);
  assert.equal(m.offer_round, 3);
  assert.equal(JSON.parse(m.rejected_slots).length, 6);
  await assert.rejects(() => proposeSlots(c.id, thread), /3-round cap/);
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [c.id]).status, "needs_human_review");
  // The Growth Lead can still offer times by hand, and they're new ones.
  const manual = await proposeSlots(c.id, thread, { manual: true });
  assert.ok(manual.slots.every((s) => !seen.has(s)));
});

test("silence after a nudged slot offer hands the prospect to the Growth Lead", async () => {
  const c = company();
  run("UPDATE companies SET status='meeting_scheduling' WHERE id=?", [c.id]);
  const meeting = insert("meetings", { company_id: c.id, contact_id: c.contact, status: "awaiting_prospect", proposed_slots: "[]", updated_at: "2026-01-01 10:00:00" });
  insert("drafts", { company_id: c.id, contact_id: c.contact, kind: "scheduling", body_original: "Did any work?", body: "Did any work?", status: "sent", meeting_id: meeting, meta: JSON.stringify({ nudge: 1 }) });
  orch.enqueue({ agent: "followup_agent", key: `sweep:${c.id}` });
  await orch.drain();
  assert.equal(get<any>("SELECT status FROM meetings WHERE id=?", [meeting]).status, "expired");
  const co = get<any>("SELECT status FROM companies WHERE id=?", [c.id]);
  assert.equal(co.status, "needs_human_review");
  assert.match(all<any>("SELECT reason FROM status_history WHERE company_id=? ORDER BY id DESC", [c.id])[0].reason, /went quiet/);
});

test("rescore: a qualified company not yet emailed is dropped; one in conversation keeps its status", async () => {
  const cert = (cid: number) => insert("evidence", { company_id: cid, signal: "compliance", source_type: "website", url: `https://x${cid}.example/`, quote: "SOC 2 Type II", verification: "verified", strength: "strong", extracted_by: "rules" });
  const a = company();
  run("UPDATE companies SET status='contact_unavailable', icp_decision='icp_fit' WHERE id=?", [a.id]);
  cert(a.id);
  const b = company();
  run("UPDATE companies SET status='email_sent', icp_decision='icp_fit' WHERE id=?", [b.id]);
  cert(b.id);
  orch.enqueue({ agent: "qualification_agent", companyId: a.id, key: `rq:${a.id}` });
  orch.enqueue({ agent: "qualification_agent", companyId: b.id, key: `rq:${b.id}` });
  await orch.drain();
  assert.deepEqual({ ...get<any>("SELECT status, icp_decision FROM companies WHERE id=?", [a.id]) }, { status: "not_a_fit", icp_decision: "not_fit" });
  assert.deepEqual({ ...get<any>("SELECT status, icp_decision FROM companies WHERE id=?", [b.id]) }, { status: "email_sent", icp_decision: "not_fit" });
});
