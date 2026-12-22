// The booking link reaches only interested prospects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-booking-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.BOOKING_URL = "https://book.example/aryan";
const { insert, get } = await import("../src/db.ts");
const { withBookingLink, threadInterest } = await import("../src/booking.ts");
const { draftFollowup } = await import("../src/agents/outreach.ts");
process.on("exit", () => rmSync(DB, { force: true }));

let n = 0;
function thread(reply?: { intent: string; needs_human?: number; analysis?: any }) {
  n++;
  const cid = insert("companies", { name: `Acme${n}`, domain: `acme${n}.example`, website: `https://acme${n}.example`, status: "contacted" });
  const ct = insert("contacts", { company_id: cid, full_name: "Asha Rao", first_name: "Asha", last_name: "Rao", email: `asha@acme${n}.example`, is_primary: 1 });
  const tid = insert("threads", { company_id: cid, contact_id: ct, subject: "SOC 2 before your next deal" });
  insert("messages", { thread_id: tid, direction: "out", from_addr: "a@x.example", to_addr: `asha@acme${n}.example`, subject: "SOC 2 before your next deal", body: "Hi Asha,\n\nWould a short call help?\n\nBest,\nAryan" });
  if (reply) insert("messages", { thread_id: tid, direction: "in", from_addr: `asha@acme${n}.example`, to_addr: "a@x.example", subject: "Re", body: "reply", intent: reply.intent, needs_human: reply.needs_human ?? 0, analysis: reply.analysis ?? { intent: reply.intent } });
  return tid;
}

test("the link goes above the sign-off, and only for interest", () => {
  const body = "Hi Asha,\n\nCatching up.\n\nBest,\nAryan";
  assert.equal(withBookingLink(body, "interested"), "Hi Asha,\n\nCatching up.\n\nIf it's easier, you can also pick any open time here: https://book.example/aryan\n\nBest,\nAryan");
  for (const v of ["not_interested", "needs_human", "no_reply", null]) assert.equal(withBookingLink(body, v), body);
});

test("interest comes from the latest reply; your call overrides the agent's", () => {
  assert.equal(threadInterest(thread()), null);
  assert.equal(threadInterest(thread({ intent: "interested" })), "interested");
  assert.equal(threadInterest(thread({ intent: "ambiguous", needs_human: 1 })), "needs_human");
  assert.equal(threadInterest(thread({ intent: "ambiguous", needs_human: 1, analysis: { intent: "ambiguous", verdict: "needs_human", human_verdict: "interested" } })), "interested");
  assert.equal(threadInterest(thread({ intent: "not_interested" })), "not_interested");
});

test("follow-ups carry the link only when the prospect is interested", async () => {
  const link = "https://book.example/aryan";
  const body = async (tid: number) => get<any>("SELECT body, rationale FROM drafts WHERE id=?", [await draftFollowup(tid, 1)]);
  const quiet = await body(thread());
  assert.ok(!quiet.body.includes(link));
  assert.match(quiet.rationale, /no booking link \(no reply yet\)/);
  const review = await body(thread({ intent: "ambiguous", needs_human: 1 }));
  assert.ok(!review.body.includes(link));
  const keen = await body(thread({ intent: "interested" }));
  assert.ok(keen.body.includes(link), keen.body);
  assert.match(keen.rationale, /booking link added/);
});

test("sending: Gmail when asked, or when Resend's test sender is the only alternative", async () => {
  const { gmailSend } = await import("../src/config.ts");
  const gmail = { IMAP_HOST: "imap.gmail.com", IMAP_USER: "me@gmail.example", IMAP_PASS: "x" };
  assert.equal(gmailSend({ ...gmail, SMTP_HOST: "smtp.resend.com", FROM_EMAIL: "onboarding@resend.dev" }), true);
  assert.equal(gmailSend({ ...gmail, SMTP_HOST: "smtp.resend.com", FROM_EMAIL: "aryan@verified.example" }), false);
  assert.equal(gmailSend({ ...gmail, SEND_VIA: "smtp", SMTP_HOST: "smtp.resend.com", FROM_EMAIL: "onboarding@resend.dev" }), false);
  assert.equal(gmailSend({ ...gmail, SEND_VIA: "gmail", SMTP_HOST: "smtp.resend.com", FROM_EMAIL: "aryan@verified.example" }), true);
  assert.equal(gmailSend({ IMAP_HOST: "imap.zoho.com", IMAP_USER: "a@z.example", IMAP_PASS: "x", FROM_EMAIL: "onboarding@resend.dev" }), false);
  assert.equal(gmailSend({ SEND_VIA: "gmail" }), false, "no sign-in, no Gmail");
});
