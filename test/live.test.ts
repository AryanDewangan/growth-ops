// The Live page feed: all 8 panels, the demo-only recipient, silences in the action log, reply time and the disagreement score.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-live-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const { insert, run } = await import("../src/db.ts");
const { liveView } = await import("../src/live.ts");
const { logSilent } = await import("../src/agents/replies.ts");
process.on("exit", () => rmSync(DB, { force: true }));

test("live view has all 8 panels with real records", () => {
  const co = insert("companies", { name: "Acme", domain: "acme.example", website: "https://acme.example", status: "email_sent", icp_score: 82, icp_decision: "icp_fit" });
  insert("evidence", { company_id: co, signal: "compliance", source_type: "website", url: "https://acme.example/trust", quote: "Working towards SOC 2", verification: "verified", strength: "strong", extracted_by: "rules" });
  const ct = insert("contacts", { company_id: co, full_name: "Asha Rao", first_name: "Asha", title: "CTO", email: "asha@acme.example", verification_status: "valid", is_primary: 1 });
  const th = insert("threads", { company_id: co, contact_id: ct, subject: "SOC 2", state: "awaiting_reply" });
  insert("messages", { thread_id: th, direction: "out", subject: "SOC 2", body: "Hi Asha", message_id: "<a@x>", at: "2026-12-01 10:00:00" });
  insert("messages", { thread_id: th, direction: "in", subject: "Re: SOC 2", body: "Sure, let's talk next week.", message_id: "<b@x>", at: "2026-12-01 13:00:00", intent: "interested", analysis: JSON.stringify({ intent: "interested", why: "Asked to talk", quote: "let's talk next week", confidence: "high", by: "rules" }) });
  insert("meetings", { company_id: co, contact_id: ct, thread_id: th, status: "booked", start_utc: "2026-12-03T05:30:00.000Z", end_utc: "2026-12-03T06:00:00.000Z", invite_sent: 1 });
  insert("drafts", { company_id: co, contact_id: ct, kind: "initial", subject: "SOC 2", body: "Hi Asha, a b c d", body_original: "Hi Asha, a b c d", status: "sent" });
  insert("drafts", { company_id: co, contact_id: ct, kind: "followup", subject: "Re: SOC 2", body: "Hi Asha, changed words here", body_original: "Hi Asha, original words here", status: "pending_approval", meta: JSON.stringify({ followupNumber: 1 }) });
  logSilent("followup_agent", co, "no reply yet");
  logSilent("followup_agent", co, "no reply yet"); // deduplicated

  const v = liveView();
  assert.equal(v.deliverTo, "info@dayoneconsulting.in");
  assert.equal(v.icp[0].name, "Acme");
  assert.equal(v.icp[0].reasons[0].url, "https://acme.example/trust");
  assert.equal(v.icp[0].contact.demoOnly, true);
  assert.equal(v.review.length, 1);
  assert.equal(v.review[0].changedPct, 20); // 1 of 5 words changed
  assert.deepEqual([v.counters.emailsSent, v.counters.replies, v.counters.meetingsBooked, v.counters.medianReplyHours], [1, 1, 1, 3]);
  // Conversations is the inbox: one entry per thread, holding both emails, the reply tagged.
  assert.equal(v.conversations.length, 1);
  assert.deepEqual(v.conversations[0].messages.map((m: any) => m.direction), ["out", "in"]);
  assert.equal(v.conversations[0].messages[1].verdict, "interested");
  assert.equal(v.readings[0].label, "interested");
  assert.equal(v.readings[0].verdict, "interested");
  assert.equal(v.readingCounts.interested, 1);
  assert.equal(v.readings[0].quote, "let's talk next week");
  assert.equal(v.actions.filter((a: any) => a.silent).length, 1);
  assert.match(v.meetings[0].whenIst, /11:00/);
  assert.equal(v.meetings[0].inviteSent, true);
  assert.equal(v.disagreement.score, 0);
  assert.equal(v.disagreement.n, 1);
});

test("counters include test conversations (what Conversations shows) and say how many were tests", () => {
  const before = liveView().counters;
  const loop = insert("companies", { name: "Inbox test", domain: "inbox-loop-test.example.com", website: "https://inbox-loop-test.example.com", origin: "loop_test", status: "email_sent" });
  const th = insert("threads", { company_id: loop, subject: "Inbox test", state: "replied" });
  insert("messages", { thread_id: th, direction: "out", subject: "Inbox test", body: "Hi", message_id: "<t1@x>", at: "2026-12-02 10:00:00" });
  insert("messages", { thread_id: th, direction: "in", subject: "Re: Inbox test", body: "Sounds good", message_id: "<t2@x>", at: "2026-12-02 10:30:00" });
  const c = liveView().counters;
  assert.equal(c.emailsSent, before.emailsSent + 1);
  assert.equal(c.replies, before.replies + 1);
  assert.deepEqual(c.fromTests, { emailsSent: 1, replies: 1, meetingsBooked: 0 });
  assert.equal(c.repliesTimed, before.repliesTimed + 1);
});

test("disagreement counts only drafts you reviewed; the action log shows tests but not request errors; cancelled meetings say why", () => {
  const co = insert("companies", { name: "Dz Co", domain: "dz.example", website: "https://dz.example", status: "email_sent" });
  const t = insert("companies", { name: "Inbox test", domain: "loop.example", website: "https://loop.example", status: "email_sent", origin: "loop_test" });
  const base = { kind: "initial", subject: "s", subject_original: "s", body_original: "one two three four", company_id: co };
  insert("drafts", { ...base, body: "one two three four", status: "sent", approved_by: "growth_lead" }); // as written: 0
  insert("drafts", { ...base, body: "x", status: "rejected" }); // 100
  insert("drafts", { ...base, kind: "followup", body: "auto", status: "sent", approved_by: "system" }); // not reviewed: ignored
  insert("drafts", { ...base, company_id: t, kind: "scheduling", body: "one two three four", status: "sent", approved_by: "growth_lead" }); // test, as written
  const before = liveView().disagreement;
  assert.equal(before.rejected >= 1, true);
  assert.ok(!before.recent.some((r: any) => r.kind === "followup" && r.company_name === "Dz Co"), "auto-sent emails are not counted");
  assert.ok(before.recent.some((r: any) => r.isTest), "reviewed test drafts are counted and flagged");
  assert.ok(before.fromTests >= 1);

  insert("agent_log", { agent: "reply_agent", company_id: t, message: "Reply classified as interested (high, groq)" });
  insert("agent_log", { agent: "orchestrator", message: "API GET /api/live failed: Connection terminated" });
  insert("agent_log", { agent: "reply_agent", company_id: t, message: "groq usage" });
  const acts = liveView().actions;
  assert.ok(acts.some((a: any) => a.isTest && /classified as interested/.test(a.message)));
  assert.ok(!acts.some((a: any) => /^API /.test(a.message) || a.message === "groq usage"));

  insert("meetings", { company_id: t, status: "cancelled", notes: "Cancelled: they declined" });
  assert.ok(liveView().meetings.some((m: any) => m.status === "cancelled" && m.notes === "Cancelled: they declined" && m.isTest));
});
