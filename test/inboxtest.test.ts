// The inbox test runs like a real conversation: the reply is read at once (even outside the work
// window), tagged, and an interested reply is answered automatically with times + the booking link.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-inboxtest-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.BOOKING_URL = "https://book.example/aryan";
const { insert, get, all, run } = await import("../src/db.ts");
const { ingestReply } = await import("../src/agents/replies.ts");
const { runNow } = await import("../src/orchestrator.ts");
const { suppressed, ALL_MAIL_TO } = await import("../src/guardrails.ts");
await import("../src/app.ts");
process.on("exit", () => rmSync(DB, { force: true }));

function testThread() {
  const cid = get<any>("SELECT id FROM companies WHERE origin='loop_test'")?.id ?? insert("companies", { name: "Inbox test", domain: "inbox-loop-test.example.com", website: "https://inbox-loop-test.example.com", origin: "loop_test", status: "email_sent" });
  if (!get<any>("SELECT id FROM contacts WHERE company_id=?", [cid])) insert("contacts", { company_id: cid, full_name: "Test inbox", first_name: "Test", email: ALL_MAIL_TO, is_primary: 1 });
  run("UPDATE companies SET status='email_sent' WHERE id=?", [cid]); // what Send test email does
  const tid = insert("threads", { company_id: cid, contact_id: get<any>("SELECT id FROM contacts WHERE company_id=? ORDER BY id DESC", [cid]).id, subject: `Inbox test ${Math.random()}`, state: "awaiting_reply" });
  insert("messages", { thread_id: tid, direction: "out", from_addr: "onboarding@resend.dev", to_addr: ALL_MAIL_TO, subject: "Inbox test", body: "Hi,\n\nTest.\n\nBest,\nAryan", message_id: `<out-${tid}@x.example>` });
  return { cid, tid };
}
const reply = async (tid: number, text: string) => {
  const r = ingestReply({ from: ALL_MAIL_TO, to: "onboarding@resend.dev", subject: "Re: Inbox test", text, messageId: `<in-${Math.random()}@x.example>`, inReplyTo: `<out-${tid}@x.example>`, references: [], date: new Date().toISOString() });
  assert.equal(r.test, true);
  await runNow(r.taskId!); // fetchReplies does this for test replies
  return get<any>("SELECT intent, needs_human, handled_note, analysis FROM messages WHERE id=?", [r.messageId]);
};

test("interested: tagged, and times + booking link are sent without waiting for approval", async () => {
  const { tid } = testThread();
  const m = await reply(tid, "Sounds good, let's talk next week.");
  assert.equal(JSON.parse(m.analysis).verdict, "interested");
  const d = get<any>("SELECT status, body FROM drafts WHERE thread_id=? AND kind='scheduling'", [tid]);
  assert.equal(d.status, "sent", m.handled_note);
  assert.match(d.body, /https:\/\/book\.example\/aryan/);
  assert.match(m.handled_note, /Sent times and the booking link/);
  assert.equal(all<any>("SELECT 1 FROM crm_activities").length, 0, "test records stay out of the CRM");
});

test("not interested: tagged, nothing sent, and your own inbox is not suppressed", async () => {
  const { tid } = testThread();
  const m = await reply(tid, "Not interested, thanks.");
  assert.equal(JSON.parse(m.analysis).verdict, "not_interested");
  assert.equal(get<any>("SELECT count(*) n FROM drafts WHERE thread_id=? AND status='sent'", [tid]).n, 0);
  assert.equal(suppressed(ALL_MAIL_TO), null);
});

test("unclear: needs human review and nothing is sent", async () => {
  const { tid } = testThread();
  const m = await reply(tid, "Maybe later, ask me again in a few months.");
  assert.equal(JSON.parse(m.analysis).verdict, "needs_human");
  assert.equal(get<any>("SELECT count(*) n FROM drafts WHERE thread_id=? AND status='sent'", [tid]).n, 0);
});

test("Send test email to an address you type: only the test conversation goes there", async () => {
  const { deliveryTarget, ALL_MAIL_TO } = await import("../src/guardrails.ts");
  const { run } = await import("../src/db.ts");
  run("INSERT INTO settings (key, value) VALUES ('test_recipient', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", ["me@test.example"]);
  assert.equal(deliveryTarget("me@test.example").to, "me@test.example");
  assert.equal(deliveryTarget("ceo@prospect.example").to, ALL_MAIL_TO, "real prospects still only reach info@");
  run("UPDATE settings SET value='' WHERE key='test_recipient'");
  assert.equal(deliveryTarget("me@test.example").to, ALL_MAIL_TO);
});

test("a reply saved just before a crash (no reading job) is read on the next inbox check", async () => {
  const { fetchReplies } = await import("../src/agents/replies.ts");
  const { tid } = testThread();
  const id = insert("messages", { thread_id: tid, direction: "in", from_addr: ALL_MAIL_TO, to_addr: "a@x.example", subject: "Re: Inbox test", body: "Sounds good, let's talk next week", message_id: `<stranded-${tid}@x.example>`, at: new Date().toISOString().replace("T", " ").slice(0, 19) });
  await fetchReplies();
  assert.equal(JSON.parse(get<any>("SELECT analysis FROM messages WHERE id=?", [id]).analysis).verdict, "interested");
  assert.equal(get<any>("SELECT status FROM drafts WHERE thread_id=? AND kind='scheduling'", [tid])?.status, "sent");
});
