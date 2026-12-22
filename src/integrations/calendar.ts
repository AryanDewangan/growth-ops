// Growth Lead's calendar: local store always; Google Calendar or Zoho Calendar when configured
// (CALENDAR_PROVIDER). Free/busy from the remote calendar is merged with local bookings.
import { deliveryTarget } from "../guardrails.ts";
import { env, activeCalendar } from "../config.ts";
import { zohoFetch, calendarApi, ZohoError } from "./zoho.ts";
import { highlevelBusy, highlevelClosed, createHighLevelAppointment, cancelHighLevelAppointment } from "./highlevel.ts";
import { all } from "../db.ts";

/** kind "closed": a time the booking calendar (HighLevel) does not offer at all. */
export type Busy = { start: string; end: string; kind: "intro_call" | "busy" | "closed"; title?: string };

let token: { value: string; exp: number } | null = null;
async function googleToken(): Promise<string> {
  if (token && token.exp > Date.now() + 60000) return token.value;
  const g = env.google!;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, refresh_token: g.refreshToken, grant_type: "refresh_token" }),
  });
  const d: any = await res.json();
  if (!res.ok) throw new Error(`Google OAuth failed: ${d.error_description || d.error}`);
  token = { value: d.access_token, exp: Date.now() + d.expires_in * 1000 };
  return token.value;
}

/** Everything that blocks a slot between from and to (ISO UTC). */
export async function busyBetween(fromIso: string, toIso: string): Promise<Busy[]> {
  const local = all<{ start_utc: string; end_utc: string; kind: "intro_call" | "busy"; title: string }>(
    "SELECT start_utc, end_utc, kind, title FROM calendar_events WHERE end_utc > ? AND start_utc < ?",
    [fromIso, toIso],
  ).map((e) => ({ start: e.start_utc, end: e.end_utc, kind: e.kind, title: e.title }));
  const provider = activeCalendar();
  if (provider === "zoho") return mergeRemote(local, await zohoBusy(fromIso, toIso));
  if (provider === "highlevel") {
    const [busy, closed] = await Promise.all([highlevelBusy(fromIso, toIso), highlevelClosed(fromIso, toIso)]);
    return mergeRemote(local, [...busy, ...closed]);
  }
  if (provider !== "google" || !env.google) return local;
  const res = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    headers: { authorization: `Bearer ${await googleToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ timeMin: fromIso, timeMax: toIso, items: [{ id: env.google.calendarId }] }),
  });
  const d: any = await res.json();
  if (!res.ok) throw new Error(`Google freeBusy failed: ${d.error?.message || res.status}`);
  const remote: Busy[] = (d.calendars?.[env.google.calendarId]?.busy || []).map((b: any) => ({ start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString(), kind: "busy" as const, title: "Google Calendar busy" }));
  return mergeRemote(local, remote);
}

/** Intro calls we booked exist in both; keep the local copy (it knows it is an intro call). */
function mergeRemote(local: Busy[], remote: Busy[]): Busy[] {
  return [...local, ...remote.filter((r) => !local.some((l) => l.start === r.start && l.end === r.end))];
}

// ---------- Zoho Calendar ----------
/** 2026-12-21T10:30:00.000Z → 20261221T103000Z (Zoho's GMT format); without Z for free/busy parameters. */
export function zohoTime(iso: string, z = true): string {
  return new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, z ? "Z" : "");
}
/** 20261221T103000Z → ISO. */
export function fromZohoTime(t: string): string {
  const m = t.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (!m) return new Date(t).toISOString();
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])).toISOString();
}

/**
 * Busy periods from Zoho's free/busy API (all of the user's calendars). Zoho's sdate/edate carry no
 * time zone, so the window is padded by a day each side and results are clipped to the real window.
 */
export async function zohoBusy(fromIso: string, toIso: string): Promise<Busy[]> {
  const pad = 24 * 3600 * 1000;
  const d = await zohoFetch(`${calendarApi()}/calendars/freebusy`, {
    query: { uemail: env.zoho.calendarEmail, sdate: zohoTime(new Date(Date.parse(fromIso) - pad).toISOString(), false), edate: zohoTime(new Date(Date.parse(toIso) + pad).toISOString(), false), ftype: "eventbased" },
  });
  const from = Date.parse(fromIso), to = Date.parse(toIso);
  return (d?.freebusy || [])
    .filter((b: any) => b && b.fbtype !== "free" && b.startTime && b.endTime)
    .map((b: any) => ({ start: fromZohoTime(b.startTime), end: fromZohoTime(b.endTime), kind: "busy" as const, title: "Zoho Calendar busy" }))
    .filter((b: Busy) => Date.parse(b.end) > from && Date.parse(b.start) < to);
}

let calendarUid: string | null = null;
/** ZOHO_CALENDAR_UID, else the account's default calendar (else its first). */
export async function zohoCalendarUid(): Promise<string> {
  if (env.zoho.calendarUid) return env.zoho.calendarUid;
  if (calendarUid) return calendarUid;
  const d = await zohoFetch(`${calendarApi()}/calendars`);
  const cals: any[] = d?.calendars || [];
  const pick = cals.find((c) => c.isdefault === true || c.isdefault === "true") || cals[0];
  if (!pick?.uid) throw new ZohoError("No Zoho calendar found for this account; set ZOHO_CALENDAR_UID");
  calendarUid = String(pick.uid);
  return calendarUid;
}

/** Create the intro call in Zoho Calendar; Zoho emails the invitation to the attendees. */
export async function createZohoEvent(ev: { meetingId: number; title: string; startUtc: string; endUtc: string; attendees: string[]; description: string }): Promise<string> {
  const uid = await zohoCalendarUid();
  const eventdata = {
    title: ev.title,
    dateandtime: { timezone: "Asia/Kolkata", start: zohoTime(ev.startUtc), end: zohoTime(ev.endUtc) },
    description: `${ev.description}\n\n[sgo-meeting-${ev.meetingId}]`,
    attendees: ev.attendees.map((email) => ({ email: deliveryTarget(email).to, permission: 1, attendance: 1 })),
    notify_attendee: 2,
    reminders: [{ action: "popup", minutes: 15 }],
  };
  const d = await zohoFetch(`${calendarApi()}/calendars/${encodeURIComponent(uid)}/events`, { method: "POST", query: { eventdata: JSON.stringify(eventdata) } });
  const created = d?.events?.[0];
  if (!created?.uid) throw new ZohoError(`Zoho event create returned no event: ${JSON.stringify(d).slice(0, 200)}`);
  return String(created.uid);
}

/**
 * The calendar in use and a function that creates the booked intro call there (null: local only).
 * sendsInvite: whether that calendar emails the invitation itself; if not, the app sends the .ics.
 */
export function externalCalendar(): { name: "google" | "zoho" | "highlevel"; create: typeof createZohoEvent; sendsInvite: boolean } | null {
  const p = activeCalendar();
  if (p === "highlevel") return { name: "highlevel", create: createHighLevelAppointment, sendsInvite: false };
  if (p === "zoho") return { name: "zoho", create: createZohoEvent, sendsInvite: true };
  if (p === "google" && env.google) return { name: "google", create: createGoogleEvent, sendsInvite: true };
  return null;
}

/** Create the event in Google with invitations sent by Google. Idempotent via a deterministic event id. */
export async function createGoogleEvent(ev: { meetingId: number; title: string; startUtc: string; endUtc: string; attendees: string[]; description: string }): Promise<string> {
  const id = `sgo0mtg0${ev.meetingId}`; // Google ids: base32hex chars a-v and 0-9
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.google!.calendarId)}/events`;
  const res = await fetch(`${base}?sendUpdates=all`, {
    method: "POST",
    headers: { authorization: `Bearer ${await googleToken()}`, "content-type": "application/json" },
    body: JSON.stringify({
      id,
      summary: ev.title,
      description: ev.description,
      start: { dateTime: ev.startUtc, timeZone: "Asia/Kolkata" },
      end: { dateTime: ev.endUtc, timeZone: "Asia/Kolkata" },
      attendees: ev.attendees.map((email) => ({ email: deliveryTarget(email).to })),
      reminders: { useDefault: true },
    }),
  });
  if (res.status === 409) return id; // already created by an earlier attempt
  const d: any = await res.json();
  if (!res.ok) throw new Error(`Google event insert failed: ${d.error?.message || res.status}`);
  return d.id;
}

function icsDate(iso: string) {
  return iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}
export function buildIcs(ev: { uid: string; title: string; startUtc: string; endUtc: string; organizer: string; organizerName: string; attendees: string[]; description: string }): string {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
  return [
    "BEGIN:VCALENDAR",
    "PRODID:-//Sprinto Growth Ops//EN",
    "VERSION:2.0",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:${ev.uid}`,
    `DTSTAMP:${icsDate(new Date().toISOString())}`,
    `DTSTART:${icsDate(ev.startUtc)}`,
    `DTEND:${icsDate(ev.endUtc)}`,
    `SUMMARY:${esc(ev.title)}`,
    `DESCRIPTION:${esc(ev.description)}`,
    `ORGANIZER;CN=${esc(ev.organizerName)}:mailto:${ev.organizer}`,
    // The invite file names only the address it is delivered to, never the prospect's own email.
    ...[...new Set(ev.attendees.map((a) => deliveryTarget(a).to))].map((a) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

/** Cancel an event this app created on the external calendar (HighLevel only; others are left to the Growth Lead). */
export async function cancelExternalEvent(externalId: string): Promise<void> {
  const cal = externalCalendar();
  if (cal?.name !== "highlevel") throw new Error(`cancelling on ${cal?.name ?? "the local calendar"} is not automated`);
  await cancelHighLevelAppointment(externalId);
}
