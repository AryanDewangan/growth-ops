// A meeting the prospect books themselves on the HighLevel booking page is picked up from the
// calendar, matched to its conversation and counted as booked; a cancellation there cancels it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-bookingsync-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.HIGHLEVEL_TOKEN = "test-token-not-real";
process.env.HIGHLEVEL_LOCATION_ID = "loc1";
process.env.HIGHLEVEL_CALENDAR_ID = "cal1";
const { insert, get, run } = await import("../src/db.ts");
const { syncBookedMeetings } = await import("../src/agents/bookingSync.ts");
const { liveView } = await import("../src/live.ts");
await import("../src/app.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const slot = new Date(Date.now() + 3 * 86400000).toISOString().replace(/:\d\d\.\d{3}Z$/, ":00.000Z");
let events: any[] = [];
const calls: string[] = [];
globalThis.fetch = (async (input: any) => {
  const u = new URL(String(input));
  calls.push(u.pathname);
  const json = (o: any) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  if (u.pathname.endsWith("/calendars/events")) return json({ events });
  if (u.pathname.startsWith("/contacts/hlc-")) return json({ contact: { id: "x", email: u.pathname.endsWith("hlc-1") ? "info@dayoneconsulting.in" : "stranger@x.example" } });
  return new Response("{}", { status: 404 });
}) as any;

const co = insert("companies", { name: "Acme", domain: "acme.example", website: "https://acme.example", status: "meeting_scheduling" });
const ct = insert("contacts", { company_id: co, full_name: "Maya Iyer", first_name: "Maya", email: "maya@acme.example", is_primary: 1 });
const th = insert("threads", { company_id: co, contact_id: ct, subject: "SOC 2", state: "replied" });
insert("messages", { thread_id: th, direction: "out", subject: "SOC 2", body: "Hi", message_id: "<o@x>" });
const mtg = insert("meetings", { company_id: co, contact_id: ct, thread_id: th, status: "awaiting_prospect", proposed_slots: JSON.stringify([slot]) });

test("a booking on the HighLevel booking page marks the meeting booked and counts it", async () => {
  const end = new Date(Date.parse(slot) + 30 * 60000).toISOString();
  events = [
    { id: "ev-own", calendarId: "cal1", startTime: slot, endTime: end, contactId: "hlc-9", appointmentStatus: "confirmed", description: "x [sgo-meeting-99]" },
    { id: "ev-1", calendarId: "cal1", startTime: slot, endTime: end, contactId: "hlc-1", appointmentStatus: "confirmed", title: "Booked" },
    { id: "ev-2", calendarId: "cal1", startTime: slot, endTime: end, contactId: "hlc-2", appointmentStatus: "confirmed", title: "Someone else" },
  ];
  const r = await syncBookedMeetings();
  assert.deepEqual(r, { booked: 1, cancelled: 0, unmatched: 1 });
  const m = get<any>("SELECT * FROM meetings WHERE id=?", [mtg]);
  assert.equal(m.status, "booked");
  assert.equal(m.external_event_id, "ev-1");
  assert.equal(m.start_utc, slot);
  assert.match(m.notes, /booking link/);
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [co]).status, "meeting_booked");
  assert.equal(liveView().counters.meetingsBooked, 1);
  // Running again changes nothing and looks up no contact twice.
  const before = calls.filter((c) => c.startsWith("/contacts/")).length;
  assert.deepEqual(await syncBookedMeetings(), { booked: 0, cancelled: 0, unmatched: 0 });
  assert.equal(calls.filter((c) => c.startsWith("/contacts/")).length, before);
});

test("cancelling it on HighLevel cancels the meeting", async () => {
  events = events.map((e) => (e.id === "ev-1" ? { ...e, appointmentStatus: "cancelled" } : e));
  const r = await syncBookedMeetings();
  assert.equal(r.cancelled, 1);
  assert.equal(get<any>("SELECT status FROM meetings WHERE id=?", [mtg]).status, "cancelled");
  assert.equal(liveView().counters.meetingsBooked, 0);
});
