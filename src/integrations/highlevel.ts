// HighLevel (LeadConnector API v2, services.leadconnectorhq.com) for CRM and calendar.
// One sub-account Private Integration token, sent as a Bearer header with a Version header.
// CRM: everything lives in Contacts. One Contact per prospect company: named after the company
// until the point of contact is found, then the same record takes that person's name and email.
// The pipeline stage is a "stage: …" tag (plus "sprinto prospect"); activities are Notes on it.
// Calendar: busy time = the host's appointments + blocked slots; the agreed call is created as an
// appointment with HighLevel's automations off (toNotify: false), because those would email the real
// prospect and skip the test inbox. The app sends the invite itself.
import { env, getSettings } from "../config.ts";
import { domainOf } from "../util/text.ts";

const BASE = "https://services.leadconnectorhq.com";

/** Scopes to tick on the Private Integration. */
export const HIGHLEVEL_SCOPES = ["contacts.readonly", "contacts.write", "notes.write", "calendars.readonly", "calendars/events.readonly", "calendars/events.write"];

export class HighLevelError extends Error {
  status: number | null;
  retryable: boolean;
  /** How many times the request was sent before giving up (the failure table counts these). */
  attempts = 1;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function hl(method: string, path: string, opts: { query?: Record<string, string>; body?: any } = {}): Promise<any> {
  const z = env.highlevel;
  if (!z.token || !z.locationId) throw new HighLevelError("HighLevel is not configured (HIGHLEVEL_TOKEN and HIGHLEVEL_LOCATION_ID are needed)", null, false);
  const u = new URL(BASE + path);
  for (const [k, v] of Object.entries(opts.query || {})) u.searchParams.set(k, v);
  let last: HighLevelError | null = null;
  let attempts = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(1000 * 2 ** (attempt - 1));
    attempts = attempt + 1;
    let res: Response;
    try {
      res = await fetch(u.toString(), {
        method,
        headers: { authorization: `Bearer ${z.token}`, version: z.version, accept: "application/json", ...(opts.body ? { "content-type": "application/json" } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(25000),
      });
    } catch (e: any) {
      // A write that may have reached HighLevel is not repeated blindly (contact creates and notes aren't idempotent).
      last = new HighLevelError(`HighLevel request failed: ${e.message}`, null, method === "GET");
      if (!last.retryable) break;
      continue;
    }
    const text = await res.text();
    let d: any = {};
    try {
      d = text ? JSON.parse(text) : {};
    } catch {
      d = { message: text.slice(0, 200) };
    }
    if (res.ok) return d;
    const msg = Array.isArray(d.message) ? d.message.join("; ") : d.message || d.error || res.statusText;
    const hint = res.status === 401 ? " (check HIGHLEVEL_TOKEN, and that the token belongs to this sub-account)" : res.status === 403 ? " (the Private Integration is missing a scope; add it in HighLevel → Settings → Private Integrations)" : "";
    last = new HighLevelError(`HighLevel ${method} ${u.pathname} → ${res.status}: ${msg}${hint}`, res.status, res.status === 429 || res.status >= 500);
    if (!last.retryable) break;
  }
  last!.attempts = attempts;
  throw last!;
}

const loc = () => env.highlevel.locationId;

// ---------- CRM ----------

export const PROSPECT_TAG = "sprinto prospect";
const isStageTag = (t: string) => /^stage: /i.test(t);

/** The company's Contact, created or updated. `knownId` is the id stored after the last sync. */
export async function upsertCompany(c: { name: string; domain: string; description?: string | null; status: string }, knownId?: string | null): Promise<string> {
  const base = { companyName: c.name, website: `https://${c.domain}` };
  const stage = `stage: ${c.status.toLowerCase()}`;
  if (knownId) {
    let cur: any = null;
    try {
      cur = (await hl("GET", `/contacts/${knownId}`))?.contact;
    } catch (e: any) {
      // Deleted in HighLevel, or an id from the old Businesses sync: make a new Contact below.
      if (!(e instanceof HighLevelError && (e.status === 400 || e.status === 404 || e.status === 422))) throw e;
    }
    if (cur?.id) {
      // Keep tags someone added by hand; replace only our stage tag.
      const tags = [...new Set([...(cur.tags || []).filter((t: string) => !isStageTag(t)), PROSPECT_TAG, stage])];
      await hl("PUT", `/contacts/${knownId}`, { body: { ...base, tags, ...(cur.email ? {} : { firstName: c.name }) } });
      return knownId;
    }
  }
  const d = await hl("POST", "/contacts/", { body: { locationId: loc(), ...base, firstName: c.name, source: "Sprinto Growth Ops", tags: [PROSPECT_TAG, stage] } });
  const id = d?.contact?.id;
  if (!id) throw new HighLevelError(`HighLevel contact create returned no id: ${JSON.stringify(d).slice(0, 200)}`, null, false);
  return String(id);
}

/** A contact by email (HighLevel's duplicate rule): used when no company Contact is known. */
export async function contactByEmail(email: string, extra: Record<string, any> = {}): Promise<string> {
  const d = await hl("POST", "/contacts/upsert", { body: { locationId: loc(), email, source: "Sprinto Growth Ops", ...extra } });
  const id = d?.contact?.id;
  if (!id) throw new HighLevelError(`HighLevel contact upsert returned no id: ${JSON.stringify(d).slice(0, 200)}`, null, false);
  return String(id);
}

/** The point of contact goes onto the company's Contact (same record). */
export async function upsertContact(p: { email: string; firstName?: string | null; lastName?: string | null; title?: string | null; companyName?: string | null; website?: string | null }, companyContactId?: string | null): Promise<string> {
  const person: Record<string, any> = { email: p.email };
  if (p.firstName) person.firstName = p.firstName;
  if (p.lastName) person.lastName = p.lastName;
  if (p.companyName) person.companyName = p.companyName;
  if (p.website) person.website = p.website;
  if (companyContactId) {
    try {
      await hl("PUT", `/contacts/${companyContactId}`, { body: person });
      return companyContactId;
    } catch (e: any) {
      // That email already belongs to another Contact in HighLevel: use that one.
      if (!(e instanceof HighLevelError && e.status === 400 && /duplicat/i.test(e.message))) throw e;
    }
  }
  return contactByEmail(p.email, { ...person, tags: [PROSPECT_TAG] });
}

/** Activity note on the person's Contact (or the company's, before a person is known). */
export async function addNote(companyContactId: string, contactId: string | null, body: string, _at: string): Promise<string> {
  const target = contactId || companyContactId;
  const d = await hl("POST", `/contacts/${target}/notes`, { body: { body: body.slice(0, 65000) } });
  const id = d?.note?.id || d?.id;
  if (!id) throw new HighLevelError(`HighLevel note create returned no id: ${JSON.stringify(d).slice(0, 200)}`, null, false);
  return String(id);
}

// ---------- Calendar ----------

let hostId: string | null = null;
/** HIGHLEVEL_USER_ID, else the calendar's (primary) team member. */
export async function calendarHost(): Promise<string | null> {
  if (env.highlevel.userId) return env.highlevel.userId;
  if (hostId) return hostId;
  const d = await hl("GET", `/calendars/${env.highlevel.calendarId}`);
  const members: any[] = d?.calendar?.teamMembers || [];
  const m = members.find((t) => t.isPrimary) || members[0];
  hostId = m?.userId ? String(m.userId) : null;
  return hostId;
}

/** For tests. */
export function resetHighLevelCache() {
  hostId = null;
}

type Busy = { start: string; end: string; kind: "busy" | "closed"; title: string };

/** The host's appointments and blocked time (or the calendar's, when it has no single host). */
export async function highlevelBusy(fromIso: string, toIso: string): Promise<Busy[]> {
  const user = await calendarHost();
  const who: Record<string, string> = user ? { userId: user } : { calendarId: env.highlevel.calendarId };
  const query = { locationId: loc(), ...who, startTime: String(Date.parse(fromIso)), endTime: String(Date.parse(toIso)) };
  const [ev, blocked] = await Promise.all([hl("GET", "/calendars/events", { query }), hl("GET", "/calendars/blocked-slots", { query })]);
  const from = Date.parse(fromIso), to = Date.parse(toIso);
  const out: Busy[] = [];
  for (const [list, label] of [[ev?.events || [], "HighLevel appointment"], [blocked?.events || [], "HighLevel blocked time"]] as const) {
    for (const e of list as any[]) {
      if (!e || e.deleted || ["cancelled", "invalid", "noshow"].includes(e.appointmentStatus)) continue;
      const s = Date.parse(e.startTime), en = Date.parse(e.endTime);
      if (!Number.isFinite(s) || !Number.isFinite(en) || en <= from || s >= to) continue; // HighLevel widens to whole days
      out.push({ start: new Date(s).toISOString(), end: new Date(en).toISOString(), kind: "busy", title: label });
    }
  }
  return out;
}

/**
 * Times HighLevel does not offer for booking (outside the host's availability, or already taken), as "closed" blocks
 * on its 30-minute grid, for weekday hours between the app's day start and end. Read from HighLevel's free-slots,
 * so the app only ever offers or books times the HighLevel calendar itself would accept.
 */
export async function highlevelClosed(fromIso: string, toIso: string): Promise<Busy[]> {
  const cfg = getSettings().scheduling;
  const from = Math.max(Date.parse(fromIso), Date.now() - 3600000), to = Date.parse(toIso);
  const free = new Set<number>();
  for (let s = from; s < to; s += 14 * 86400000) {
    const e = Math.min(to, s + 14 * 86400000);
    const d = await hl("GET", `/calendars/${env.highlevel.calendarId}/free-slots`, { query: { startDate: String(s), endDate: String(e), timezone: "Asia/Kolkata" } });
    for (const v of Object.values<any>(d || {})) for (const slot of v?.slots || []) free.add(Date.parse(slot));
  }
  const step = 30 * 60000, hm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const out: Busy[] = [];
  // Walk IST days in the window: every 30-minute slot in the app's hours that HighLevel doesn't list is closed.
  const IST = 330 * 60000;
  for (let day = Math.floor((from + IST) / 86400000) * 86400000 - IST; day < to; day += 86400000) {
    for (let m = hm(cfg.dayStart); m + 30 <= hm(cfg.dayEnd); m += 30) {
      const s = day + m * 60000;
      if (s + step <= from || s >= to || free.has(s)) continue;
      out.push({ start: new Date(s).toISOString(), end: new Date(s + step).toISOString(), kind: "closed", title: "Not open on the HighLevel calendar" });
    }
  }
  return out;
}

/** Book the intro call as a HighLevel appointment. The attendee becomes (or matches) a contact. */
export async function createHighLevelAppointment(ev: { meetingId: number; title: string; startUtc: string; endUtc: string; attendees: string[]; description: string; contactId?: string | null }): Promise<string> {
  // The prospect's own Contact when the CRM sync has one; otherwise matched or created by email.
  const contactId = ev.contactId || (await contactByEmail(ev.attendees[0]));
  const user = await calendarHost();
  const body: Record<string, any> = {
    calendarId: env.highlevel.calendarId,
    locationId: loc(),
    contactId,
    startTime: new Date(ev.startUtc).toISOString(),
    endTime: new Date(ev.endUtc).toISOString(),
    title: ev.title,
    description: `${ev.description}\n\n[sgo-meeting-${ev.meetingId}]`,
    appointmentStatus: "confirmed",
    toNotify: false, // HighLevel automations would email the real prospect; the app sends the invite
    ignoreFreeSlotValidation: true, // this app already enforces the slot rules and re-checks busy time
    ignoreDateRange: true,
  };
  if (user) body.assignedUserId = user;
  // A retry after a timeout must not book the call twice: reuse the appointment if it landed.
  const existing = await findAppointment(ev.meetingId, ev.startUtc, ev.endUtc, user).catch(() => null);
  if (existing) return existing;
  const d = await hl("POST", "/calendars/events/appointments", { body });
  const id = d?.id || d?.event?.id || d?.appointment?.id;
  if (!id) throw new HighLevelError(`HighLevel appointment create returned no id: ${JSON.stringify(d).slice(0, 200)}`, null, false);
  return String(id);
}

/** An appointment this app already made for the meeting at that time (matched by the tag in its description, else by title). */
async function findAppointment(meetingId: number, startUtc: string, endUtc: string, user: string | null): Promise<string | null> {
  const who: Record<string, string> = user ? { userId: user } : { calendarId: env.highlevel.calendarId };
  const d = await hl("GET", "/calendars/events", { query: { locationId: loc(), ...who, startTime: String(Date.parse(startUtc)), endTime: String(Date.parse(endUtc)) } });
  const tag = `[sgo-meeting-${meetingId}]`;
  const hit = (d?.events || []).find((e: any) => e && !e.deleted && Date.parse(e.startTime) === Date.parse(startUtc) && (String(e.description || "").includes(tag) || /^Sprinto intro call:/.test(String(e.title || ""))));
  return hit?.id ? String(hit.id) : null;
}

/** Cancel an appointment this app booked (used when the prospect's address turns out not to work). */
export async function cancelHighLevelAppointment(id: string): Promise<void> {
  await hl("PUT", `/calendars/events/appointments/${encodeURIComponent(id)}`, { body: { appointmentStatus: "cancelled", toNotify: false } });
}

/** Free reads for the Settings check: the location's calendars and whether Contacts can be read. */
export async function highlevelCheck() {
  const out: any = {};
  try {
    const d = await hl("GET", "/calendars/", { query: { locationId: loc() } });
    out.calendars = (d?.calendars || []).map((c: any) => ({ id: c.id, name: c.name, type: c.calendarType, active: c.isActive !== false }));
  } catch (e: any) {
    out.calendarError = e.message;
  }
  try {
    await hl("GET", "/contacts/", { query: { locationId: loc(), limit: "1" } });
    out.crmOk = true;
  } catch (e: any) {
    out.crmError = e.message;
  }
  return out;
}
