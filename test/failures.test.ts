// The failure table (Session 4): every tool's failures are classified as transient, permanent or
// bounced, and handled by the cell decided in advance: retry then skip, retry then escalate,
// escalate, or abort. HighLevel is mocked; nothing reaches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-failures-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.CRM_PROVIDER = "highlevel";
process.env.CALENDAR_PROVIDER = "highlevel";
process.env.HIGHLEVEL_TOKEN = "pit-test-token";
process.env.HIGHLEVEL_LOCATION_ID = "LOC123";
process.env.HIGHLEVEL_CALENDAR_ID = "CAL9";
process.env.HIGHLEVEL_USER_ID = "USER1";
const { insert, get } = await import("../src/db.ts");
const f = await import("../src/failures.ts");
const { HighLevelError, createHighLevelAppointment } = await import("../src/integrations/highlevel.ts");
const { NeedsHuman, enqueue, drain } = await import("../src/orchestrator.ts");
const { busyFor } = await import("../src/agents/scheduling.ts");
const { handleBounce } = await import("../src/agents/replies.ts");
await import("../src/agents/crmOps.ts");
process.on("exit", () => rmSync(DB, { force: true }));
f.setRetryDelay(1);

function mock(handler: (u: URL, init: any) => any) {
  const calls: { url: URL; init: any }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const u = new URL(String(input));
    calls.push({ url: u, init });
    const r = handler(u, init);
    return r instanceof Response ? r : Response.json(r, { status: 200 });
  }) as any;
  return { calls, restore: () => (globalThis.fetch = real) };
}

let n = 0;
function seed(status = "email_sent") {
  n++;
  const id = insert("companies", { name: `Co${n}`, domain: `co${n}.example`, website: `https://co${n}.example`, status });
  const contact = insert("contacts", { company_id: id, full_name: "Asha Rao", first_name: "Asha", email: `asha@co${n}.example`, is_primary: 1, verification_status: "valid" });
  const thread = insert("threads", { company_id: id, contact_id: contact, subject: `Audit prep for Co${n}`, state: "awaiting_reply" });
  const mid = `<out-${n}@sprinto.example>`;
  insert("messages", { thread_id: thread, direction: "out", from_addr: "me@example.test", to_addr: `asha@co${n}.example`, subject: `Audit prep for Co${n}`, body: "Hi", message_id: mid, delivery: "smtp" });
  return { id, contact, thread, mid };
}

test("the table covers the deck's four tools, each with a transient and a permanent cell", () => {
  assert.deepEqual(f.FAILURE_TABLE.map((r) => r.tool), ["send_email", "check_calendar", "book_meeting", "update_crm"]);
  assert.equal(f.rule("send_email", "transient").action, "retry_then_skip");
  assert.equal(f.rule("check_calendar", "transient").action, "retry_then_escalate");
  assert.equal(f.rule("check_calendar", "transient").maxTries, 3);
  assert.equal(f.rule("update_crm", "permanent").action, "escalate");
  assert.equal(f.rule("book_meeting", "bounced").action, "abort");
});

test("question 1: would trying again help?", () => {
  assert.equal(f.classify({ code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }), "bounced");
  assert.equal(f.classify({ responseCode: 421, command: "CONN" }), "transient");
  assert.equal(f.classify({ code: "EAUTH", responseCode: 535 }), "permanent");
  assert.equal(f.classify(new HighLevelError("down", 503, true)), "transient");
  assert.equal(f.classify(new HighLevelError("scope", 401, false)), "permanent");
  assert.equal(f.classify(new Error("HighLevel request failed: fetch failed")), "transient");
  assert.equal(f.classify(new Error("invalid calendar id")), "permanent");
});

test("emails are retried only when the server certainly didn't take them", () => {
  assert.ok(f.notYetDelivered({ command: "CONN", code: "ETIMEDOUT" }));
  assert.ok(f.notYetDelivered({ responseCode: 451 }));
  assert.ok(!f.notYetDelivered({ command: "DATA", code: "ETIMEDOUT" }));
  assert.ok(!f.notYetDelivered({ code: "ECONNRESET" })); // unknown stage: could have been delivered
});

test("transient: retried up to the cap, then the cell's last step (skip or escalate)", async () => {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls < 3) throw new Error("socket hang up timeout");
    return "ok";
  };
  assert.equal(await f.underTable("check_calendar", flaky), "ok");
  assert.equal(calls, 3);

  calls = 0;
  const down = async () => {
    calls++;
    throw new Error("connect ETIMEDOUT");
  };
  await assert.rejects(f.underTable("check_calendar", down), (e: any) => e instanceof f.ToolFailure && e.action === "escalate" && e.tries === 3);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(f.underTable("send_email", down), (e: any) => e.action === "skip" && e.tries === 3);

  // Retries an integration already made count toward the cap (HighLevel tries GETs 4 times itself).
  calls = 0;
  const hlDown = async () => {
    calls++;
    const e = new HighLevelError("503", 503, true);
    e.attempts = 4;
    throw e;
  };
  await assert.rejects(f.underTable("check_calendar", hlDown), (e: any) => e.action === "escalate" && e.tries === 4);
  assert.equal(calls, 1);
});

test("permanent: no retry; bounced: abort", async () => {
  let calls = 0;
  await assert.rejects(f.underTable("update_crm", async () => { calls++; throw new HighLevelError("forbidden", 403, false); }), (e: any) => e.action === "escalate" && e.tries === 1);
  assert.equal(calls, 1);
  await assert.rejects(f.underTable("send_email", async () => { throw Object.assign(new Error("550 no such user"), { code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }); }), (e: any) => e.action === "abort" && e.kind === "bounced");
  // A transient email failure at an unknown stage is not retried, so it can't be sent twice.
  calls = 0;
  await assert.rejects(f.underTable("send_email", async () => { calls++; throw Object.assign(new Error("Connection closed"), { code: "ECONNRESET" }); }, { canRetry: f.notYetDelivered }), (e: any) => e.action === "skip");
  assert.equal(calls, 1);
});

test("check_calendar escalates: the prospect goes to the review queue with the reason", async () => {
  const s = seed("interested");
  const m = mock(() => new Response(JSON.stringify({ message: "Invalid JWT" }), { status: 401 }));
  try {
    await assert.rejects(busyFor(null, s.id), (e: any) => e instanceof NeedsHuman && /Checking the calendar failed/.test(e.message));
  } finally {
    m.restore();
  }
  // Permanent: each lookup (appointments, blocked time, open times) asked once, never repeated.
  assert.equal(m.calls.length, 3);
  assert.equal(new Set(m.calls.map((c) => c.url.pathname)).size, 3);
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [s.id]).status, "needs_human_review");
  const h = get<any>("SELECT actor, reason FROM status_history WHERE company_id=? ORDER BY id DESC LIMIT 1", [s.id]);
  assert.equal(h.actor, "failure_table");
  assert.match(h.reason, /offer times from the company page/);
});

test("book_meeting retries never double-book: an appointment that already landed is reused", async () => {
  const start = "2026-12-23T06:00:00.000Z", end = "2026-12-23T06:30:00.000Z";
  const m = mock((u, init) => {
    if (init.method === "GET" && u.pathname === "/calendars/events") return { events: [{ id: "APPT7", startTime: start, endTime: end, title: "Sprinto intro call: Co × Aryan", description: "x\n\n[sgo-meeting-42]" }] };
    throw new Error(`unexpected ${init.method} ${u.pathname}`);
  });
  try {
    const id = await createHighLevelAppointment({ meetingId: 42, title: "Sprinto intro call: Co × Aryan", startUtc: start, endUtc: end, attendees: ["asha@co.example"], description: "x", contactId: "C1" });
    assert.equal(id, "APPT7");
  } finally {
    m.restore();
  }
  assert.ok(!m.calls.some((c) => c.init.method === "POST"));
});

test("a bounce for our email aborts that prospect: thread closed, drafts withdrawn, meeting and appointment cancelled", async () => {
  const s = seed("meeting_scheduling");
  const draft = insert("drafts", { company_id: s.id, contact_id: s.contact, thread_id: s.thread, kind: "followup", body: "Bump", body_original: "Bump" });
  const meeting = insert("meetings", { company_id: s.id, contact_id: s.contact, thread_id: s.thread, status: "booked", start_utc: "2026-12-23T06:00:00.000Z", external_event_id: "APPT9" });
  const m = mock((u, init) => (init.method === "PUT" && u.pathname === "/calendars/events/appointments/APPT9" ? { id: "APPT9" } : {}));
  let r;
  try {
    r = await handleBounce({
      from: "mailer-daemon@googlemail.com", to: "me@example.test", subject: "Delivery Status Notification (Failure)",
      text: "Address not found\n\nYour message wasn't delivered to asha@co" + n + ".example because the address couldn't be found.",
      messageId: "<dsn-1@mx.google.com>", inReplyTo: null, references: [], date: new Date().toISOString(),
      extra: `Final-Recipient: rfc822; asha@co${n}.example\nMessage-ID: ${s.mid}`,
    });
  } finally {
    m.restore();
  }
  assert.deepEqual(r, { matched: true, aborted: true });
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [s.id]).status, "needs_human_review");
  assert.equal(get<any>("SELECT state FROM threads WHERE id=?", [s.thread]).state, "closed");
  assert.equal(get<any>("SELECT status FROM drafts WHERE id=?", [draft]).status, "superseded");
  assert.equal(get<any>("SELECT status FROM meetings WHERE id=?", [meeting]).status, "cancelled");
  assert.equal(get<any>("SELECT verification_status v FROM contacts WHERE id=?", [s.contact]).v, "invalid");
  const put = m.calls.find((c) => c.init.method === "PUT");
  assert.equal(JSON.parse(put!.init.body).appointmentStatus, "cancelled");
  assert.match(get<any>("SELECT reason FROM status_history WHERE company_id=? ORDER BY id DESC LIMIT 1", [s.id]).reason, /bounced.*appointment was cancelled/);
  // The same bounce again changes nothing.
  assert.deepEqual(await handleBounce({ from: "mailer-daemon@googlemail.com", to: "", subject: "", text: "", messageId: "<dsn-1@mx.google.com>", inReplyTo: s.mid, references: [], date: new Date().toISOString() }), { matched: true });
});

test("a bounce that isn't for our mail is dropped and nothing is stored", async () => {
  const before = get<any>("SELECT COUNT(*) n FROM messages").n;
  const r = await handleBounce({ from: "mailer-daemon@googlemail.com", to: "me@example.test", subject: "Undelivered", text: "Your message wasn't delivered to friend@elsewhere.example because the address couldn't be found.", messageId: "<dsn-2@mx>", inReplyTo: null, references: [], date: new Date().toISOString() });
  assert.deepEqual(r, { matched: false });
  assert.equal(get<any>("SELECT COUNT(*) n FROM messages").n, before);
  assert.equal(f.failedRecipient("Final-Recipient: rfc822; Bob@Example.COM\n"), "bob@example.com");
  assert.equal(f.failedRecipient("Your message wasn't delivered to x.y@co.example because the address couldn't be found."), "x.y@co.example");
});

test("update_crm escalates without touching the prospect's stage: flagged on the CRM page", async () => {
  const s = seed("email_sent");
  const m = mock(() => new Response(JSON.stringify({ message: "The token does not have access to this location" }), { status: 403 }));
  try {
    enqueue({ agent: "crm_agent", companyId: s.id, key: `crm:test:${s.id}` });
    await drain(20000);
  } finally {
    m.restore();
  }
  const t = get<any>("SELECT status, attempts FROM tasks WHERE idempotency_key=?", [`crm:test:${s.id}`]);
  assert.deepEqual([t.status, t.attempts], ["waiting_human", 1]);
  assert.match(get<any>("SELECT last_error FROM crm_records WHERE company_id=?", [s.id]).last_error, /^Needs you: log it by hand/);
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [s.id]).status, "email_sent");
});
