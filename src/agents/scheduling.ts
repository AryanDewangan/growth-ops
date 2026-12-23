// Agent 8 — Scheduling. Offers valid slots, interprets answers, and books only a time both
// sides agreed to. All constraints are checked in code (scheduling-rules.ts) at offer time
// and again inside the booking transaction.
import { all, get, insert, run, update, once, parseJSON, tx } from "../db.ts";
import { deliveryTarget } from "../guardrails.ts";
import { getSettings, env } from "../config.ts";
import { log, NeedsHuman } from "../orchestrator.ts";
import { setStatus } from "../status.ts";
import { busyBetween, externalCalendar, buildIcs, type Busy } from "../integrations/calendar.ts";
import { sendEmail, newMessageId } from "../integrations/mail.ts";
import { validateSlot, findSlots, formatIst, type SchedCfg } from "../scheduling-rules.ts";
import { recordActivity } from "./crmOps.ts";
import { activePreferences } from "./learning.ts";
import { createDraft } from "./outreach.ts";
import { withBookingLink, bookingLink } from "../booking.ts";
import { companyContext } from "./memory.ts";
import { underTable, escalate, ToolFailure, abortProspect, notYetDelivered } from "../failures.ts";

export function schedCfg(): SchedCfg {
  return getSettings().scheduling;
}

/** Calendar busy time plus slots currently offered to, or being confirmed with, other prospects. */
export async function busyFor(excludeMeetingId: number | null, companyId: number | null = null): Promise<Busy[]> {
  const now = new Date();
  // check_calendar, under the failure table: transient → 3 tries then escalate; refused → escalate.
  let busy: Busy[];
  try {
    busy = await underTable("check_calendar", () => busyBetween(new Date(now.getTime() - 86400000).toISOString(), new Date(now.getTime() + 35 * 86400000).toISOString()));
  } catch (e) {
    if (e instanceof ToolFailure) escalate(companyId, e, "No times were offered or confirmed. Check HighLevel, then offer times from the company page.");
    throw e;
  }
  const holdDays = getSettings().scheduling.holdDays;
  const dur = schedCfg().durationMinutes * 60000;
  // Times offered in an inbox test don't hold anything back from real prospects.
  const holds = all<any>("SELECT m.id, m.status, m.proposed_slots, m.start_utc, m.updated_at FROM meetings m JOIN companies c ON c.id=m.company_id WHERE m.status IN ('awaiting_prospect','confirming') AND m.id IS NOT ? AND c.origin IS NOT 'loop_test'", [excludeMeetingId]);
  for (const m of holds) {
    if (m.status === "confirming" && m.start_utc) busy.push({ start: m.start_utc, end: new Date(Date.parse(m.start_utc) + dur).toISOString(), kind: "intro_call", title: "pending confirmation" });
    if (m.status === "awaiting_prospect" && Date.now() - Date.parse(m.updated_at + "Z") < holdDays * 86400000) {
      for (const s of parseJSON<string[]>(m.proposed_slots, [])) busy.push({ start: s, end: new Date(Date.parse(s) + dur).toISOString(), kind: "intro_call", title: "offered to another prospect" });
    }
  }
  return busy;
}

function signature() {
  return `Best,\n${getSettings().growthLeadName}\nSprinto`;
}

function openMeeting(companyId: number, threadId: number | null, contactId: number | null): number {
  const m = get<{ id: number }>("SELECT id FROM meetings WHERE company_id=? AND status IN ('proposing','awaiting_prospect','confirming') ORDER BY id DESC LIMIT 1", [companyId]);
  if (m) return m.id;
  return insert("meetings", { company_id: companyId, thread_id: threadId, contact_id: contactId, status: "proposing" });
}

/** Offer slots to an interested prospect (creates a scheduling draft for approval). */
export async function proposeSlots(companyId: number, threadId: number | null, opts: { notBefore?: Date; intro?: string; manual?: boolean } = {}): Promise<{ draftId: number; slots: string[] }> {
  const cc = companyContext(companyId)!;
  const meetingId = openMeeting(companyId, threadId, cc.primary?.id ?? null);
  const cfg = schedCfg();
  const m = get<any>("SELECT proposed_slots, rejected_slots, offer_round FROM meetings WHERE id=?", [meetingId]);
  // A new offer means the last one didn't work: those times count as turned down.
  const rejected = [...new Set([...parseJSON<string[]>(m?.rejected_slots, []), ...parseJSON<string[]>(m?.proposed_slots, [])])];
  const round = (m?.offer_round ?? 0) + 1;
  const cap = getSettings().scheduling.maxProposalRounds;
  if (!opts.manual && round > cap) {
    update("meetings", meetingId, { rejected_slots: rejected, notes: `Stopped after ${cap} rounds of times; handed to the Growth Lead.` });
    setStatus(companyId, "needs_human_review", "scheduling_agent", `${cap} rounds of proposed times without agreement. Handing the scheduling to the Growth Lead.`);
    throw new NeedsHuman(`Scheduling hit the ${cap}-round cap without agreement; the Growth Lead takes over.`);
  }
  const dur = cfg.durationMinutes * 60000;
  const busy = [...(await busyFor(meetingId, companyId)), ...rejected.map((s) => ({ start: s, end: new Date(Date.parse(s) + dur).toISOString(), kind: "busy", title: "already offered to this prospect" }) as Busy)];
  const slots = findSlots(busy, cfg, getSettings().scheduling.slotsToOffer, { notBefore: opts.notBefore });
  if (!slots.length) throw new Error("No valid slots in the next three weeks; free up calendar time.");
  update("meetings", meetingId, { proposed_slots: slots, rejected_slots: rejected, offer_round: round, status: "awaiting_prospect", updated_at: new Date().toISOString().replace("T", " ").slice(0, 19) });
  const first = cc.primary?.first_name || "there";
  const t = get<any>("SELECT subject FROM threads WHERE id=?", [threadId]);
  const body = `Hi ${first},\n\n${opts.intro || "Thanks for getting back to me."} Here are a few times for a 30-minute intro call (all IST):\n\n${slots.map((s, i) => `${i + 1}. ${formatIst(s, cfg.durationMinutes)}`).join("\n")}\n\nDo any of these work? If not, suggest a time and I'll do my best to fit it in.\n\n${signature()}`;
  // Times are only offered once the prospect is interested (or you marked them so), so the link goes in.
  const bodyWithLink = withBookingLink(body, "interested");
  const draftId = createDraft({ company_id: companyId, contact_id: cc.primary?.id ?? null, thread_id: threadId, kind: "scheduling", subject: t?.subject ? `Re: ${t.subject.replace(/^Re:\s*/i, "")}` : "Intro call", body: bodyWithLink, rationale: `Offered ${slots.length} slots that pass every constraint (weekday, ${cfg.dayStart}–${cfg.dayEnd} IST, ${cfg.durationMinutes} min, ≥${cfg.minGapMinutes} min from other intro calls, free on the calendar).`, generated_by: "scheduling_agent", prefs: activePreferences(companyId), meeting_id: meetingId, meta: { slots, allowedText: `30 minutes\n${bookingLink() || ""}` } });
  const st = get<any>("SELECT status FROM companies WHERE id=?", [companyId]).status;
  if (["interested", "replied", "meeting_booked"].includes(st)) setStatus(companyId, "meeting_scheduling", "scheduling_agent", `Offering ${slots.length} slots: ${slots.map((s) => formatIst(s)).join("; ")}`);
  log("scheduling_agent", `Proposed slots for meeting #${meetingId}`, { companyId, data: { slots } });
  return { draftId, slots };
}

/** The prospect answered a slot offer. `choice` comes from the reply agent's analysis. */
export async function handleTimeAnswer(companyId: number, threadId: number, choice: { acceptedOption: number | null; proposedTimes: string[]; tzNote?: string | null; notBefore?: Date }) {
  const m = get<any>("SELECT * FROM meetings WHERE company_id=? AND status IN ('awaiting_prospect','confirming','proposing') ORDER BY id DESC LIMIT 1", [companyId]);
  const cfg = schedCfg();
  const cc = companyContext(companyId)!;
  const first = cc.primary?.first_name || "there";
  if (m && choice.acceptedOption) {
    const slot = parseJSON<string[]>(m.proposed_slots, [])[choice.acceptedOption - 1];
    if (slot) {
      const check = validateSlot(slot, await busyFor(m.id, companyId), cfg, { minLeadHours: 1 });
      if (check.ok) {
        // They picked a time we offered: that is mutual agreement, so book it now.
        await bookMeeting(m.id, slot);
        const draftId = createDraft({ company_id: companyId, contact_id: cc.primary?.id ?? null, thread_id: threadId, kind: "scheduling", subject: "Re: intro call", body: `Hi ${first},\n\nGreat, ${formatIst(slot, cfg.durationMinutes)} it is. The calendar invite is on its way.\n\nTalk then,\n${getSettings().growthLeadName}`, rationale: "Prospect accepted an offered slot; meeting already booked, this is a courtesy confirmation.", generated_by: "scheduling_agent", prefs: activePreferences(companyId), meeting_id: m.id, meta: { allowedText: "30 minutes" } });
        return { outcome: "booked", slot, draftId };
      }
      return { outcome: "alternatives", ...(await proposeSlots(companyId, threadId, { intro: `Sorry, ${formatIst(slot)} was just taken.` })) };
    }
  }
  for (const t of choice.proposedTimes) {
    const check = validateSlot(t, await busyFor(m?.id ?? null, companyId), cfg, { minLeadHours: 2 });
    if (check.ok) {
      const meetingId = m?.id ?? openMeeting(companyId, threadId, cc.primary?.id ?? null);
      update("meetings", meetingId, { status: "confirming", start_utc: t, end_utc: new Date(Date.parse(t) + cfg.durationMinutes * 60000).toISOString(), updated_at: new Date().toISOString().replace("T", " ").slice(0, 19) });
      // Their suggestion is not a booking yet: it becomes one when this confirmation is sent.
      const draftId = createDraft({ company_id: companyId, contact_id: cc.primary?.id ?? null, thread_id: threadId, kind: "scheduling", subject: "Re: intro call", body: `Hi ${first},\n\n${formatIst(t, cfg.durationMinutes)} works for me. I'll send a calendar invite for a 30-minute intro call.\n\nTalk then,\n${getSettings().growthLeadName}`, rationale: `Prospect suggested ${formatIst(t)}; it passes every constraint${choice.tzNote ? ` (${choice.tzNote})` : ""}. Sending this confirmation books the meeting.`, generated_by: "scheduling_agent", prefs: activePreferences(companyId), meeting_id: meetingId, meta: { bookOnSend: t, allowedText: "30 minutes" } });
      return { outcome: "confirm_pending", slot: t, draftId };
    }
  }
  if (choice.proposedTimes.length) {
    const t = choice.proposedTimes[0];
    const problems = validateSlot(t, await busyFor(m?.id ?? null, companyId), cfg, { minLeadHours: 2 }).problems;
    const why = problems.some((p) => p.includes("outside") || p.includes("weekend")) ? `I take intro calls on weekdays between ${cfg.dayStart} and ${cfg.dayEnd} IST, so ${formatIst(t)} doesn't quite work.` : `${formatIst(t)} is already taken on my side.`;
    const p = await proposeSlots(companyId, threadId, { notBefore: new Date(Date.parse(t) - 12 * 3600000), intro: why });
    return { outcome: "alternatives", problems, ...p };
  }
  // They asked for a different period ("can we do next week instead?"): offer times from then.
  if (choice.notBefore) return { outcome: "alternatives", ...(await proposeSlots(companyId, threadId, { notBefore: choice.notBefore, intro: "No problem." })) };
  return { outcome: "unclear" };
}

/** The prospect's HighLevel Contact id from the CRM sync, if any. */
function crmContactId(companyId: number): string | null {
  const r = get<any>("SELECT external_contact_id, external_company_id, provider FROM crm_records WHERE company_id=?", [companyId]);
  return r?.provider === "highlevel" ? r.external_contact_id || r.external_company_id || null : null;
}

/** Throws if the slot can no longer be booked (used before sending a confirmation). */
export async function assertBookable(meetingId: number, startIso: string) {
  const companyId = get<any>("SELECT company_id FROM meetings WHERE id=?", [meetingId])?.company_id ?? null;
  const check = validateSlot(startIso, await busyFor(meetingId, companyId), schedCfg(), { minLeadHours: 1 });
  if (!check.ok) throw new Error(`Cannot book ${formatIst(startIso)}: ${check.problems.join("; ")}`);
}

export async function bookMeeting(meetingId: number, startIso: string) {
  const cfg = schedCfg();
  const m0 = get<any>("SELECT * FROM meetings WHERE id=?", [meetingId]);
  const busy = await busyFor(meetingId, m0.company_id);
  const cc = companyContext(m0.company_id)!;
  const endIso = new Date(Date.parse(startIso) + cfg.durationMinutes * 60000).toISOString();
  const title = `Sprinto intro call: ${cc.company.name} × ${getSettings().growthLeadName}`;
  const description = `30-minute introductory call.\n${cc.primary?.full_name ?? ""} (${cc.primary?.title ?? ""}), ${cc.company.name}\nWhy they're a fit: ${cc.company.icp_summary ?? ""}`;
  const attendee = cc.primary?.email;
  if (!attendee) throw new Error("no attendee email");

  const eventId = tx(() => {
    const m = get<any>("SELECT * FROM meetings WHERE id=?", [meetingId]);
    if (m.status === "booked" && m.start_utc === startIso) return m.calendar_event_id as number;
    // Re-check inside the transaction against what's in the local calendar right now.
    const local = all<any>("SELECT start_utc start, end_utc end, kind FROM calendar_events WHERE meeting_id IS NOT ?", [meetingId]);
    const check = validateSlot(startIso, [...busy, ...local], cfg, { minLeadHours: 1 });
    if (!check.ok) throw new Error(`Cannot book ${formatIst(startIso)}: ${check.problems.join("; ")}`);
    run("DELETE FROM calendar_events WHERE meeting_id=?", [meetingId]); // reschedule replaces the old slot
    const id = insert("calendar_events", { title, kind: "intro_call", start_utc: startIso, end_utc: endIso, attendees: [attendee, getSettings().growthLeadEmail], description, meeting_id: meetingId, provider: externalCalendar()?.name ?? "local" });
    update("meetings", meetingId, { status: "booked", start_utc: startIso, end_utc: endIso, calendar_event_id: id, updated_at: new Date().toISOString().replace("T", " ").slice(0, 19) });
    return id;
  });

  // External effects, each at most once per meeting+time.
  const k = `${meetingId}:${startIso}`;
  const cal = externalCalendar();
  if (cal) {
    const prefix = ({ google: "gcal", zoho: "zcal", highlevel: "hlcal" } as const)[cal.name];
    let result: string;
    try {
      // book_meeting, under the failure table: transient → 3 tries (duplicate-safe) then escalate; refused → escalate.
      ({ result } = await once(`${prefix}:${k}`, "calendar_event", () => underTable("book_meeting", () => cal.create({ meetingId, title, startUtc: startIso, endUtc: endIso, attendees: [attendee], description, contactId: crmContactId(cc.company.id) }))));
    } catch (e) {
      if (e instanceof ToolFailure) escalate(m0.company_id, e, `${cc.primary?.full_name || attendee} agreed to ${formatIst(startIso, cfg.durationMinutes)}. Book it in HighLevel by hand and send them the confirmation.`);
      throw e;
    }
    update("meetings", meetingId, { external_event_id: result, ...(cal.sendsInvite ? { invite_sent: 1 } : {}) });
    update("calendar_events", eventId, { external_id: result });
  }
  // Calendars that don't email the invite themselves (local, HighLevel) get the .ics from this app.
  if (!cal || !cal.sendsInvite) {
    const ics = buildIcs({ uid: `meeting-${meetingId}-${Date.parse(startIso)}@sprinto-growth-ops`, title, startUtc: startIso, endUtc: endIso, organizer: getSettings().growthLeadEmail, organizerName: getSettings().growthLeadName, attendees: [deliveryTarget(attendee).to], description });
    let result: { messageId: string; delivery: "smtp" | "local"; to: string };
    try {
      // The invite is part of book_meeting: a rejected address aborts this prospect.
      ({ result } = await once(`invite:${k}`, "calendar_invite", () => underTable("book_meeting", () => sendEmail({ to: attendee, threadId: m0.thread_id ?? null, subject: `Invitation: ${title} — ${formatIst(startIso)}`, body: `${description}\n\nWhen: ${formatIst(startIso, cfg.durationMinutes)}`, ics: { filename: "invite.ics", content: ics, method: "REQUEST" } }, newMessageId())), { canRetry: notYetDelivered }));
    } catch (e) {
      if (e instanceof ToolFailure && e.action === "abort") throw new NeedsHuman(await abortProspect(m0.company_id, attendee, `the calendar invite to ${attendee} was rejected (${e.message.slice(0, 120)})`));
      if (e instanceof ToolFailure) escalate(m0.company_id, e, `The call is booked for ${formatIst(startIso, cfg.durationMinutes)} but the invite did not go out. Send it by hand.`);
      throw e;
    }
    update("meetings", meetingId, { invite_sent: 1 });
    if (m0.thread_id) run("INSERT OR IGNORE INTO messages (thread_id, direction, from_addr, to_addr, subject, body, message_id, delivery) VALUES (?,?,?,?,?,?,?,?)", [m0.thread_id, "out", env.fromEmail, result.to ?? deliveryTarget(attendee).to, `Invitation: ${title}`, `Calendar invite (.ics) for ${formatIst(startIso)}`, result.messageId, result.delivery]);
  }
  const st = get<any>("SELECT status FROM companies WHERE id=?", [m0.company_id]).status;
  if (st !== "meeting_booked") {
    if (!["meeting_scheduling"].includes(st)) setStatus(m0.company_id, "meeting_scheduling", "scheduling_agent", "Time agreed");
    setStatus(m0.company_id, "meeting_booked", "scheduling_agent", `Booked ${formatIst(startIso, cfg.durationMinutes)} with ${attendee}`);
  }
  recordActivity(m0.company_id, "meeting_booked", `Intro call booked ${formatIst(startIso, cfg.durationMinutes)} with ${cc.primary?.full_name} (${attendee}); invite sent via ${cal?.sendsInvite ? (cal.name === "google" ? "Google Calendar" : "Zoho Calendar") : cal ? "HighLevel appointment + .ics email" : ".ics email"}`, `meeting:${k}`, { meetingId, startIso });
  log("scheduling_agent", `Booked meeting #${meetingId} at ${formatIst(startIso)}`, { companyId: m0.company_id });
  return { eventId };
}
