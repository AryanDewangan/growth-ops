// Hard rule: whatever contact the agents find, every email (intro, follow-up, answer, calendar
// invite) physically goes to info@dayoneconsulting.in. Checked at the mail transport itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-fixedto-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const nodemailer = (await import("nodemailer")).default as any;
const sent: any[] = [];
nodemailer.createTransport = () => ({ sendMail: async (m: any) => (sent.push(m), { messageId: m.messageId }) });
const { env } = await import("../src/config.ts");
(env as any).smtp = { host: "smtp.test.example", port: 465, secure: true, user: "u", pass: "p" };
const { insert, get } = await import("../src/db.ts");
const { sendEmail } = await import("../src/integrations/mail.ts");
const { buildIcs } = await import("../src/integrations/calendar.ts");
const { approveAndSend } = await import("../src/send.ts");
const { ALL_MAIL_TO, deliveryTarget, isProspectAddress } = await import("../src/guardrails.ts");
await import("../src/app.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const cid = insert("companies", { name: "Acme", domain: "acme.example", website: "https://acme.example", status: "outreach_pending_approval" });
const ctid = insert("contacts", { company_id: cid, full_name: "Maya Iyer", first_name: "Maya", email: "maya@acme.example", is_primary: 1 });

test("an approved intro email to the identified contact is physically sent only to info@", async () => {
  const d = insert("drafts", { company_id: cid, contact_id: ctid, kind: "initial", subject: "SOC 2", body_original: "Hi Maya,\n\nQuick question.\n\nBest", body: "Hi Maya,\n\nQuick question.\n\nBest", status: "pending_approval" });
  await approveAndSend(d, {}, "growth_lead");
  const m = sent.at(-1);
  assert.equal(get<any>("SELECT to_addr FROM messages WHERE draft_id=?", [d]).to_addr, ALL_MAIL_TO, "the app records where it really went");
  assert.equal(m.to, ALL_MAIL_TO);
  assert.ok(!JSON.stringify(m).includes("maya@acme.example") || /this would have gone to maya@acme\.example/.test(m.text), "the prospect's address only appears in the test note");
  assert.equal(m.cc, undefined);
  assert.equal(m.bcc, undefined);
});

test("calendar invites: delivered to info@ and the invite file names only info@", async () => {
  const ics = buildIcs({ uid: "u1", title: "Intro", startUtc: "2027-01-05T10:00:00Z", endUtc: "2027-01-05T10:30:00Z", organizer: "lead@x.example", organizerName: "Lead", attendees: ["maya@acme.example"], description: "d" });
  assert.doesNotMatch(ics, /maya@acme\.example/);
  assert.match(ics, /ATTENDEE[^\n]*mailto:info@dayoneconsulting\.in/);
  await sendEmail({ to: "maya@acme.example", subject: "Invitation", body: "x", ics: { filename: "invite.ics", content: ics, method: "REQUEST" } });
  assert.equal(sent.at(-1).to, ALL_MAIL_TO);
});

test("a prospect's address can never become a test address", () => {
  const loop = insert("companies", { name: "Inbox test", domain: "inbox-loop-test.example.com", website: "https://inbox-loop-test.example.com", origin: "loop_test", status: "email_sent" });
  insert("contacts", { company_id: loop, full_name: "Test inbox", first_name: "Test", email: "maya@acme.example", is_primary: 0 });
  assert.equal(isProspectAddress("Maya@Acme.example"), true);
  assert.equal(deliveryTarget("maya@acme.example").to, ALL_MAIL_TO);
});

test("a bounce from the fixed inbox doesn't stop the prospect", async () => {
  const { handleBounce } = await import("../src/agents/replies.ts");
  const out = get<any>("SELECT message_id FROM messages WHERE to_addr=? ORDER BY id DESC LIMIT 1", [ALL_MAIL_TO]);
  const r = await handleBounce({ from: "mailer-daemon@smtp.test.example", to: "me@x.example", subject: "Undelivered", text: `Delivery to ${ALL_MAIL_TO} failed`, messageId: "<b1@x>", inReplyTo: out.message_id, references: [], date: new Date().toISOString() } as any);
  assert.equal(r.aborted, undefined);
  assert.notEqual(get<any>("SELECT status FROM companies WHERE id=?", [cid]).status, "needs_human_review");
});
