// Inbox (IMAP): only replies to our emails are downloaded; matching by message id, contact
// address, or a unique "Re:" subject; nothing about other mail is stored or logged; Reply-To.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-inbox-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.IMAP_HOST = "imap.example.test";
process.env.IMAP_USER = "inbox@example.test";
process.env.IMAP_PASS = "abcd efgh ijkl mnop";
const { insert, get, all } = await import("../src/db.ts");
const { env, integrationStatus } = await import("../src/config.ts");
const mail = await import("../src/integrations/mail.ts");
const { threadFor, baseSubject, ingestReply } = await import("../src/agents/replies.ts");
process.on("exit", () => rmSync(DB, { force: true }));

let n = 0;
function seed(subject: string) {
  n++;
  const id = insert("companies", { name: `Co${n}`, domain: `co${n}.example`, website: `https://co${n}.example`, status: "email_sent" });
  const contact = insert("contacts", { company_id: id, full_name: "Asha Rao", first_name: "Asha", email: `asha@co${n}.example` });
  const thread = insert("threads", { company_id: id, contact_id: contact, subject, state: "awaiting_reply" });
  const mid = `<out-${n}@sprinto.example>`;
  insert("messages", { thread_id: thread, direction: "out", from_addr: "onboarding@resend.dev", to_addr: `asha@co${n}.example`, subject, body: "Hi", message_id: mid, delivery: "smtp" });
  return { id, thread, mid };
}

test("config: app password spaces removed, Reply-To defaults to the mailbox, status explains what is read", () => {
  assert.equal(env.imap?.pass, "abcdefghijklmnop");
  assert.equal(env.replyTo, "inbox@example.test");
  assert.match((integrationStatus() as any).inbox.note, /Only replies to emails this app sent are downloaded/);
});

test("subjects compare without reply prefixes or the test-mode tag", () => {
  assert.equal(baseSubject("Re: RE: Fwd: [TEST → asha@co.example] Audit prep for Co1"), "audit prep for co1");
  assert.equal(baseSubject("AW: Audit  prep for Co1"), "audit prep for co1");
});

test("matching: message id first, then contact address, then a unique Re: subject; otherwise not ours", () => {
  const a = seed("Audit prep at Alpha before the bank deal");
  const b = seed("Same subject twice");
  const c = seed("Same subject twice");
  assert.equal(threadFor({ from: "someone@else.example", subject: "x", inReplyTo: a.mid, references: [] })?.id, a.thread);
  assert.equal(threadFor({ from: "ASHA@co2.example", subject: "hello", inReplyTo: null, references: [] })?.id, b.thread);
  // Test mode: the reply comes from the Growth Lead's own inbox, Resend may have rewritten the id.
  assert.equal(threadFor({ from: "me@gmail.example", subject: "Re: [TEST → asha@co1.example] Audit prep at Alpha before the bank deal", inReplyTo: "<resend-rewritten@x>", references: [] })?.id, a.thread);
  assert.equal(threadFor({ from: "me@gmail.example", subject: "Re: Same subject twice", inReplyTo: null, references: [] }), null, "two conversations fit: no guess");
  assert.equal(threadFor({ from: "news@shop.example", subject: "Audit prep at Alpha before the bank deal", inReplyTo: null, references: [] }), null, "not a reply");
  assert.equal(threadFor({ from: "friend@example.org", subject: "Re: dinner", inReplyTo: "<personal@x>", references: [] }), null);
  void c;
});

test("ingest: a matched reply is stored and moves the company to replied; unmatched mail leaves no trace", () => {
  const a = seed("Quick question on SOC 2 timing");
  const logsBefore = all<any>("SELECT * FROM agent_log").length;
  const r1 = ingestReply({ from: "friend@example.org", to: "inbox@example.test", subject: "Weekend plans", text: "private", messageId: "<p1@x>", inReplyTo: null, references: [], date: new Date().toISOString() });
  assert.deepEqual(r1, { messageId: null, matched: false });
  assert.equal(all<any>("SELECT * FROM agent_log").length, logsBefore, "nothing logged about personal mail");
  assert.equal(get<any>("SELECT COUNT(*) n FROM messages WHERE body='private'").n, 0);
  const r2 = ingestReply({ from: "asha@co4.example", to: "inbox@example.test", subject: "Re: Quick question on SOC 2 timing", text: "Yes, let's talk", messageId: "<r1@co4>", inReplyTo: a.mid, references: [a.mid], date: new Date().toISOString() });
  assert.equal(r2.matched, true);
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [a.id]).status, "replied");
});

test("poll: headers are read for every message, only our replies are downloaded", async () => {
  const a = seed("Compliance before your US expansion");
  const fetchCalls: any[] = [];
  mail.setImapClientFactory(async () => ({
    async connect() {},
    async getMailboxLock() { return { release() {} }; },
    async search() { return [10, 11, 12]; },
    async *fetch(range: any, q: any) {
      fetchCalls.push({ range, q });
      if (q.headers) {
        yield { uid: 10, envelope: { from: [{ address: "bank@alerts.example" }], subject: "Your statement" }, headers: Buffer.from("References: <stmt@bank>\r\n") };
        yield { uid: 11, envelope: { from: [{ address: "me@gmail.example" }], subject: "Re: Compliance before your US expansion" }, headers: Buffer.from(`In-Reply-To: ${a.mid}\r\nReferences: <x@y>\r\n ${a.mid}\r\n`) };
        yield { uid: 12, envelope: { from: [{ address: "friend@example.org" }], subject: "Re: lunch" }, headers: Buffer.from("In-Reply-To: <lunch@x>\r\n") };
      } else {
        for (const uid of range) yield { uid, source: Buffer.from(`From: me@gmail.example\r\nTo: inbox@example.test\r\nSubject: Re: Compliance before your US expansion\r\nMessage-ID: <reply-${uid}@gmail>\r\nIn-Reply-To: ${a.mid}\r\n\r\nSounds good.\r\n`) };
      }
    },
    async logout() {},
  }));
  const got = await mail.pollInbox((h) => Boolean(threadFor(h)));
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].q.source, undefined, "first pass reads headers only");
  assert.deepEqual(fetchCalls[1].range, [11], "only the reply to our email is downloaded");
  assert.equal(got.length, 1);
  assert.equal(got[0].inReplyTo, a.mid);
  assert.equal(get<any>("SELECT value FROM settings WHERE key='imap_last_uid'").value, "12");
});

test("connection check opens the inbox without reading messages; bad password gets a Gmail hint", async () => {
  mail.setImapClientFactory(async () => ({ mailbox: { exists: 42 }, async connect() {}, async getMailboxLock() { return { release() {} }; }, async search() { return []; }, async *fetch() { throw new Error("should not fetch"); }, async logout() {} }));
  assert.deepEqual(await mail.checkInbox(), { ok: true, messages: 42 });
  mail.setImapClientFactory(async () => ({ async connect() { throw Object.assign(new Error("Command failed"), { responseText: "Invalid credentials (Failure)" }); }, async getMailboxLock() { return { release() {} }; }, async search() { return []; }, async *fetch() {}, async logout() {} }));
  const r: any = await mail.checkInbox();
  assert.equal(r.ok, false);
  assert.match(r.error, /Invalid credentials.*App Password/);
});
