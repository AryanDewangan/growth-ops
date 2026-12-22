// HighLevel CRM + calendar: headers, one Contact per company (stage tag, person merged in), notes,
// busy time (appointments + blocked slots), and appointment booking with notifications off.
// Network is mocked; nothing reaches HighLevel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-hl-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.CRM_PROVIDER = "highlevel";
process.env.CALENDAR_PROVIDER = "highlevel";
process.env.HIGHLEVEL_TOKEN = "pit-test-token";
process.env.HIGHLEVEL_LOCATION_ID = "LOC123";
process.env.HIGHLEVEL_CALENDAR_ID = "CAL9";
const hlm = await import("../src/integrations/highlevel.ts");
const cal = await import("../src/integrations/calendar.ts");
const { crmAdapter } = await import("../src/integrations/crm.ts");
const { integrationStatus } = await import("../src/config.ts");
process.on("exit", () => rmSync(DB, { force: true }));

function mock(handler: (u: URL, init: any, body: any) => any) {
  const calls: { url: URL; init: any; body: any }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const u = new URL(String(input));
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, init, body });
    const r = handler(u, init, body);
    return r instanceof Response ? r : Response.json(r, { status: init.method === "POST" ? 201 : 200 });
  }) as any;
  return { calls, restore: () => (globalThis.fetch = real) };
}

test("HighLevel is the active CRM and calendar once configured", () => {
  const st = integrationStatus() as any;
  assert.equal(st.crm.mode, "highlevel");
  assert.equal(st.calendar.mode, "highlevel");
  assert.equal(crmAdapter()?.name, "highlevel");
  assert.deepEqual([cal.externalCalendar()?.name, cal.externalCalendar()?.sendsInvite], ["highlevel", false]);
});

test("companies: one Contact each, created with stage tags, then updated in place keeping manual tags", async () => {
  const m = mock((u, init) => {
    if (init.method === "POST" && u.pathname === "/contacts/") return { contact: { id: "cACME" } };
    if (init.method === "GET" && u.pathname === "/contacts/cACME") return { contact: { id: "cACME", tags: ["vip", "sprinto prospect", "stage: discovered"] } };
    if (init.method === "GET" && u.pathname === "/contacts/bOLD") return Response.json({ message: "Contact not found" }, { status: 400 });
    if (init.method === "PUT") return { contact: { id: u.pathname.split("/").pop() } };
    throw new Error("unexpected " + init.method + " " + u);
  });
  try {
    assert.equal(await hlm.upsertCompany({ name: "Acme", domain: "acme.example", status: "Discovered" }), "cACME");
    const post = m.calls[0];
    assert.equal(post.init.headers.authorization, "Bearer pit-test-token");
    assert.equal(post.init.headers.version, "v3");
    assert.deepEqual(post.body, { locationId: "LOC123", companyName: "Acme", website: "https://acme.example", firstName: "Acme", source: "Sprinto Growth Ops", tags: ["sprinto prospect", "stage: discovered"] });
    m.calls.length = 0;
    assert.equal(await hlm.upsertCompany({ name: "Acme", domain: "acme.example", status: "ICP Qualified" }, "cACME"), "cACME");
    const put = m.calls.find((c) => c.init.method === "PUT")!;
    assert.equal(put.url.pathname, "/contacts/cACME");
    assert.deepEqual(put.body.tags, ["vip", "sprinto prospect", "stage: icp qualified"]);
    assert.equal(put.body.firstName, "Acme");
    m.calls.length = 0;
    // An id from the old Businesses sync isn't a Contact: a new Contact is made.
    assert.equal(await hlm.upsertCompany({ name: "Acme", domain: "acme.example", status: "x" }, "bOLD"), "cACME");
    assert.equal(m.calls.at(-1)!.init.method, "POST");
  } finally {
    m.restore();
  }
});

test("contacts: the person goes onto the company's Contact; notes go on that Contact", async () => {
  const m = mock((u, init) => {
    if (init.method === "PUT" && u.pathname === "/contacts/cACME") return { contact: { id: "cACME" } };
    if (u.pathname === "/contacts/cACME/notes") return { note: { id: "n1" } };
    throw new Error("unexpected " + u);
  });
  try {
    assert.equal(await hlm.upsertContact({ email: "asha@acme.example", firstName: "Asha", lastName: "Rao", companyName: "Acme", website: "https://acme.example" }, "cACME"), "cACME");
    assert.deepEqual(m.calls[0].body, { email: "asha@acme.example", firstName: "Asha", lastName: "Rao", companyName: "Acme", website: "https://acme.example" });
    assert.equal(await hlm.addNote("cACME", "cACME", "[Sprinto Growth Ops] email_sent: intro", "2026-12-21T10:00:00Z"), "n1");
    assert.deepEqual(m.calls[1].body, { body: "[Sprinto Growth Ops] email_sent: intro" });
  } finally {
    m.restore();
  }
});

test("contacts: an email already on another Contact uses that Contact", async () => {
  const m = mock((u, init) => {
    if (init.method === "PUT") return Response.json({ message: "This location does not allow duplicated contacts." }, { status: 400 });
    if (u.pathname === "/contacts/upsert") return { contact: { id: "cOTHER" } };
    throw new Error("unexpected " + u);
  });
  try {
    assert.equal(await hlm.upsertContact({ email: "asha@acme.example", firstName: "Asha" }, "cACME"), "cOTHER");
  } finally {
    m.restore();
  }
});

test("a missing scope is reported with a fix", async () => {
  const m = mock(() => Response.json({ message: "The token is not authorized for this scope." }, { status: 403 }));
  try {
    await assert.rejects(() => hlm.addNote("b", null, "x", ""), /403.*missing a scope/);
  } finally {
    m.restore();
  }
});

test("busy time: the calendar's host's appointments and blocked time, cancelled ones and other days dropped", async () => {
  hlm.resetHighLevelCache();
  const m = mock((u) => {
    if (u.pathname === "/calendars/CAL9") return { calendar: { teamMembers: [{ userId: "U2" }, { userId: "U1", isPrimary: true }] } };
    if (u.pathname === "/calendars/events") return { events: [
      { startTime: "2026-12-22T11:00:00+05:30", endTime: "2026-12-22T11:30:00+05:30", appointmentStatus: "confirmed" },
      { startTime: "2026-12-22T12:00:00+05:30", endTime: "2026-12-22T12:30:00+05:30", appointmentStatus: "cancelled" },
      { startTime: "2026-12-21T09:00:00+05:30", endTime: "2026-12-21T09:30:00+05:30", appointmentStatus: "confirmed" },
    ] };
    if (u.pathname === "/calendars/blocked-slots") return { events: [{ startTime: "2026-12-22T15:00:00+05:30", endTime: "2026-12-22T16:00:00+05:30" }, { startTime: "2026-12-22T13:00:00+05:30", endTime: "2026-12-22T13:30:00+05:30", deleted: true }] };
    throw new Error("unexpected " + u);
  });
  try {
    const busy = await cal.busyBetween("2026-12-22T04:30:00.000Z", "2026-12-22T12:30:00.000Z");
    assert.deepEqual(busy.map((b) => [b.start, b.end, b.title]), [
      ["2026-12-22T05:30:00.000Z", "2026-12-22T06:00:00.000Z", "HighLevel appointment"],
      ["2026-12-22T09:30:00.000Z", "2026-12-22T10:30:00.000Z", "HighLevel blocked time"],
    ]);
    const ev = m.calls.find((c) => c.url.pathname === "/calendars/events")!;
    assert.equal(ev.url.searchParams.get("userId"), "U1");
    assert.equal(ev.url.searchParams.get("startTime"), String(Date.parse("2026-12-22T04:30:00.000Z")));
  } finally {
    m.restore();
  }
});

test("booking: appointment on the calendar with HighLevel notifications off, for the prospect's Contact", async () => {
  hlm.resetHighLevelCache();
  const m = mock((u) => {
    if (u.pathname === "/contacts/upsert") return { new: false, contact: { id: "c7" } };
    if (u.pathname === "/calendars/CAL9") return { calendar: { teamMembers: [{ userId: "U1" }] } };
    if (u.pathname === "/calendars/events/appointments") return { id: "appt-1", calendarId: "CAL9" };
    throw new Error("unexpected " + u);
  });
  try {
    const id = await cal.externalCalendar()!.create({ meetingId: 7, title: "Sprinto x Acme", startUtc: "2026-12-22T05:30:00.000Z", endUtc: "2026-12-22T06:00:00.000Z", attendees: ["asha@acme.example"], description: "Intro call" });
    assert.equal(id, "appt-1");
    const b = m.calls.find((c) => c.url.pathname === "/calendars/events/appointments")!.body;
    assert.equal(b.calendarId, "CAL9");
    assert.equal(b.locationId, "LOC123");
    assert.equal(b.contactId, "c7");
    assert.equal(b.assignedUserId, "U1");
    assert.equal(b.startTime, "2026-12-22T05:30:00.000Z");
    assert.equal(b.toNotify, false);
    assert.equal(b.ignoreFreeSlotValidation, true);
    assert.match(b.description, /\[sgo-meeting-7\]/);
    // With the company's Contact known from the CRM sync, no lookup by email is needed.
    m.calls.length = 0;
    await cal.externalCalendar()!.create({ meetingId: 8, title: "x", startUtc: "2026-12-22T05:30:00.000Z", endUtc: "2026-12-22T06:00:00.000Z", attendees: ["asha@acme.example"], description: "", contactId: "cACME" });
    assert.ok(!m.calls.some((c) => c.url.pathname === "/contacts/upsert"));
    assert.equal(m.calls.find((c) => c.url.pathname === "/calendars/events/appointments")!.body.contactId, "cACME");
  } finally {
    m.restore();
  }
});
