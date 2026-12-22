// Meetings booked by the prospect themselves through the HighLevel booking link (the link in the
// "times + booking link" email). The app doesn't see that booking happen, so it reads the
// calendar's appointments and matches each new one to a conversation by the booker's email.
// Appointments this app booked itself carry a [sgo-meeting-N] tag and are skipped.
import { all, get, run, insert, parseJSON } from "../db.ts";
import { env } from "../config.ts";
import { deliveryTarget } from "../guardrails.ts";
import { setStatus } from "../status.ts";
import { log } from "../orchestrator.ts";
import { formatIst } from "../scheduling-rules.ts";
import { hl } from "../integrations/highlevel.ts";

type Appt = { id: string; start: string; end: string; status: string; contactId: string | null; title: string; description: string };

const OPEN = ["proposing", "awaiting_prospect", "confirming"];

/** The HighLevel calendar's appointments from 30 days ago to 90 days ahead. */
async function appointments(): Promise<Appt[]> {
  const q = { locationId: env.highlevel.locationId, calendarId: env.highlevel.calendarId, startTime: String(Date.now() - 30 * 86400000), endTime: String(Date.now() + 90 * 86400000) };
  const d = await hl("GET", "/calendars/events", { query: q });
  return (d?.events || [])
    .filter((e: any) => e?.id && !e.deleted && (!e.calendarId || e.calendarId === env.highlevel.calendarId))
    .map((e: any) => ({ id: String(e.id), start: new Date(e.startTime).toISOString(), end: new Date(e.endTime).toISOString(), status: String(e.appointmentStatus || "confirmed"), contactId: e.contactId || null, title: String(e.title || ""), description: String(e.description || "") }));
}

/** The booker's email (HighLevel contact), cached for 30 days so each contact is looked up once. */
async function contactEmail(contactId: string): Promise<string | null> {
  const key = `hl_contact_email:${contactId}`;
  const hit = get<{ value: string }>("SELECT value FROM settings WHERE key=?", [key])?.value;
  if (hit !== undefined) return hit || null;
  const d = await hl("GET", `/contacts/${encodeURIComponent(contactId)}`);
  const email = String(d?.contact?.email || "").trim().toLowerCase();
  run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, email]);
  return email || null;
}

/** Conversations an email booked by `email` can belong to: those whose emails are delivered to that address. */
function candidates(email: string) {
  return all<any>(`SELECT t.id thread_id, t.company_id, t.contact_id, ct.email, (SELECT MAX(m.id) FROM messages m WHERE m.thread_id=t.id) last_id
    FROM threads t JOIN contacts ct ON ct.id=t.contact_id`).filter((t) => t.email && deliveryTarget(t.email).to === email);
}

/** Match the booking to a meeting: an offered time equal to the booked one first, then the newest open offer, then
 *  the newest conversation with an interested reply (a meeting record is created for it). */
function matchMeeting(email: string, startIso: string): { meetingId: number; companyId: number; how: string } | null {
  const threads = candidates(email);
  if (!threads.length) return null;
  const ids = threads.map((t) => t.thread_id);
  const open = all<any>(`SELECT id, company_id, thread_id, proposed_slots FROM meetings WHERE status IN ('${OPEN.join("','")}') AND thread_id IN (${ids.map(() => "?").join(",")}) ORDER BY id DESC`, ids);
  const exact = open.find((m) => parseJSON<string[]>(m.proposed_slots, []).some((s) => Date.parse(s) === Date.parse(startIso)));
  if (exact) return { meetingId: exact.id, companyId: exact.company_id, how: "the booked time is one the agent offered" };
  if (open[0]) return { meetingId: open[0].id, companyId: open[0].company_id, how: "the latest open offer of times" };
  const interested = threads
    .filter((t) => !get("SELECT 1 FROM meetings WHERE thread_id=? AND status='booked'", [t.thread_id]))
    .filter((t) => {
      const a = parseJSON<any>(get<any>("SELECT analysis FROM messages WHERE thread_id=? AND direction='in' AND analysis IS NOT NULL ORDER BY id DESC LIMIT 1", [t.thread_id])?.analysis, null);
      return (a?.human_verdict || a?.verdict) === "interested";
    })
    .sort((a, b) => (b.last_id ?? 0) - (a.last_id ?? 0))[0];
  if (!interested) return null;
  const meetingId = insert("meetings", { company_id: interested.company_id, contact_id: interested.contact_id, thread_id: interested.thread_id, status: "proposing" });
  return { meetingId, companyId: interested.company_id, how: "the latest conversation with an interested reply" };
}

/** Read the calendar and record bookings and cancellations. Safe to run often; does nothing without HighLevel. */
export async function syncBookedMeetings(): Promise<{ booked: number; cancelled: number; unmatched: number }> {
  const out = { booked: 0, cancelled: 0, unmatched: 0 };
  if (!env.highlevel.token || !env.highlevel.locationId || !env.highlevel.calendarId) return out;
  for (const a of await appointments()) {
    const known = get<any>("SELECT id, company_id, status FROM meetings WHERE external_event_id=?", [a.id]);
    const cancelled = ["cancelled", "invalid", "noshow"].includes(a.status);
    if (known) {
      if (cancelled && known.status === "booked") {
        run("UPDATE meetings SET status='cancelled', notes='Cancelled on the HighLevel calendar', updated_at=datetime('now') WHERE id=?", [known.id]);
        run("DELETE FROM calendar_events WHERE meeting_id=?", [known.id]);
        setStatus(known.company_id, "meeting_scheduling", "scheduling_agent", `The meeting was cancelled on the HighLevel calendar (${formatIst(a.start)})`, { force: true });
        out.cancelled++;
      }
      continue;
    }
    if (cancelled || /\[sgo-meeting-\d+\]/.test(a.description) || !a.contactId) continue; // ours, or not a booking
    if (get("SELECT 1 FROM settings WHERE key=?", [`hl_unmatched:${a.id}`])) continue;
    const email = await contactEmail(a.contactId);
    const m = email ? matchMeeting(email, a.start) : null;
    if (!m) {
      run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", [`hl_unmatched:${a.id}`, email || ""]);
      log("scheduling_agent", `A HighLevel booking for ${formatIst(a.start)}${email ? ` by ${email}` : ""} doesn't match any conversation, so it wasn't recorded as a meeting`, { level: "warn" });
      out.unmatched++;
      continue;
    }
    run("UPDATE meetings SET status='booked', start_utc=?, end_utc=?, external_event_id=?, notes=?, updated_at=datetime('now') WHERE id=?", [
      a.start, a.end, a.id, `Booked by the prospect through the HighLevel booking link (matched by ${m.how})`, m.meetingId,
    ]);
    const co = get<any>("SELECT name FROM companies WHERE id=?", [m.companyId]);
    run("DELETE FROM calendar_events WHERE meeting_id=?", [m.meetingId]);
    insert("calendar_events", { title: `Sprinto intro call: ${co?.name || "prospect"}`, kind: "intro_call", start_utc: a.start, end_utc: a.end, attendees: email ? [email] : [], description: "Booked by the prospect on the HighLevel booking page", meeting_id: m.meetingId, external_id: a.id, provider: "highlevel" });
    setStatus(m.companyId, "meeting_booked", "scheduling_agent", `Booked through the HighLevel booking link: ${formatIst(a.start)}${email ? ` by ${email}` : ""}`, { force: true });
    log("scheduling_agent", `Meeting booked through the HighLevel booking link: ${formatIst(a.start)} (matched by ${m.how})`, { companyId: m.companyId });
    out.booked++;
  }
  return out;
}
