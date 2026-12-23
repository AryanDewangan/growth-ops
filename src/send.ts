// Approval and delivery of drafts. The only path by which email leaves the system.
// First-touch emails can only be sent by the Growth Lead; nothing automated may send them.
import { existingCustomer, customerReason, deliveryTarget, suppressed, ALL_MAIL_TO, sendableWithoutContact } from "./guardrails.ts";
import { get, insert, run, update, once, parseJSON } from "./db.ts";
import { getSettings, env } from "./config.ts";
import { sendEmail, newMessageId } from "./integrations/mail.ts";
import { setStatus } from "./status.ts";
import { log } from "./orchestrator.ts";
import { captureEdit } from "./agents/learning.ts";
import { recordActivity } from "./agents/crmOps.ts";
import { lintEmail } from "./agents/outreach.ts";
import { activePreferences } from "./agents/learning.ts";
import { companyContext } from "./agents/memory.ts";
import { bookMeeting, assertBookable } from "./agents/scheduling.ts";
import { underTable, ToolFailure, abortProspect, describe, notYetDelivered } from "./failures.ts";

export type Actor = "growth_lead" | "system";

export async function approveAndSend(draftId: number, final: { subject?: string; body?: string }, actor: Actor) {
  const draft = get<any>("SELECT * FROM drafts WHERE id=?", [draftId]);
  if (!draft) throw new Error("draft not found");
  if (draft.status === "sent") return { alreadySent: true };
  if (draft.status !== "pending_approval" && draft.status !== "approved" && draft.status !== "failed") throw new Error(`draft is ${draft.status}`);
  if (draft.kind === "initial" && actor !== "growth_lead") throw new Error("First outreach emails require the Growth Lead's explicit approval.");
  const s = getSettings();
  if (actor === "system" && ((draft.kind === "followup" && s.followups.requireApproval) || ((draft.kind === "scheduling" || draft.kind === "reply") && s.scheduling.requireApproval))) {
    throw new Error(`${draft.kind} emails need approval under current settings`);
  }
  let contact = draft.contact_id ? get<any>("SELECT * FROM contacts WHERE id=?", [draft.contact_id]) : null;
  // No contact email: a qualified company's email goes to the fixed address, like every prospect email.
  const fixed = !contact?.email;
  if (fixed) {
    const co = get<any>("SELECT status FROM companies WHERE id=?", [draft.company_id]);
    if (!sendableWithoutContact(co?.status)) throw new Error(`Qualify this company first (it is ${co?.status?.replace(/_/g, " ")}). Once qualified, the email is sent to ${ALL_MAIL_TO}.`);
    const named = contact || get<any>("SELECT * FROM contacts WHERE company_id=? ORDER BY is_primary DESC, id DESC LIMIT 1", [draft.company_id]);
    contact = { id: named?.id ?? null, full_name: named?.full_name ?? null, email: ALL_MAIL_TO };
  }
  const blocked = fixed ? null : suppressed(contact.email);
  if (blocked) {
    const why = `${contact.email} ${blocked} and is on the suppression list: no more emails to this address.`;
    update("drafts", draftId, { status: "rejected", error: why });
    throw new Error(why);
  }
  const companyDomain = get<{ domain: string }>("SELECT domain FROM companies WHERE id=?", [draft.company_id])?.domain;
  const customer = existingCustomer(companyDomain) || (fixed ? null : existingCustomer(contact.email));
  if (customer) {
    update("drafts", draftId, { status: "rejected", error: customerReason(customer) });
    throw new Error(customerReason(customer));
  }
  const subject = (final.subject ?? draft.subject ?? "").trim();
  const body = (final.body ?? draft.body).replace(/\r/g, "").trim();
  const cc = companyContext(draft.company_id)!;
  const hardIssues = lintEmail(subject, body, { companyName: cc.company.name, evidenceText: cc.evidence.map((e: any) => e.quote).join("\n") + "\n" + (parseJSON(draft.meta, {} as any).allowedText || ""), prefs: activePreferences(draft.company_id), kind: draft.kind }).filter((i) => i.code === "unsupported_claim" || i.code === "no_subject");
  if (hardIssues.length && actor === "system") throw new Error(hardIssues.map((i) => i.message).join("; "));

  // Learning: capture the human edit before anything else.
  if (actor === "growth_lead" && draft.status === "pending_approval") {
    await captureEdit({ id: draft.id, company_id: draft.company_id, contact_id: draft.contact_id, rationale: draft.rationale, subject: draft.subject, body: draft.body, kind: draft.kind }, subject, body, cc.company.name).catch((e) => log("learning_agent", `edit capture failed: ${e.message}`, { level: "warn" }));
  }
  update("drafts", draftId, { subject, body, status: "approved", approved_by: actor, approved_at: new Date().toISOString() });

  // Thread
  let threadId = draft.thread_id as number | null;
  if (!threadId) {
    threadId = insert("threads", { company_id: draft.company_id, contact_id: contact.id ?? draft.contact_id, subject, state: "draft" });
    update("drafts", draftId, { thread_id: threadId });
  }
  const lastIn = get<any>("SELECT message_id FROM messages WHERE thread_id=? ORDER BY id DESC LIMIT 1", [threadId]);
  const refs = (get<{ r: string }>("SELECT group_concat(message_id, ' ') r FROM messages WHERE thread_id=?", [threadId])?.r || "").split(" ").filter(Boolean);
  const meta = parseJSON<any>(draft.meta, {});
  let ics: any;
  if (meta.icsInvite) ics = meta.icsInvite;

  // Never confirm a time that has stopped being bookable since the draft was written.
  if (meta.bookOnSend && draft.meeting_id) await assertBookable(draft.meeting_id, meta.bookOnSend);

  let sent: { messageId: string; delivery: "smtp" | "local"; to: string };
  try {
    // send_email, under the failure table: transient → 3 tries then skip; refused → skip; address rejected → abort.
    const messageId = newMessageId();
    ({ result: sent } = await once(`send:draft:${draftId}`, "email", () => underTable("send_email", () => sendEmail({ to: contact.email, subject, body, inReplyTo: lastIn?.message_id, references: refs, ics, threadId }, messageId), { canRetry: notYetDelivered })));
  } catch (e: any) {
    if (e instanceof ToolFailure && e.action === "abort") {
      const reason = await abortProspect(draft.company_id, contact.email, `${contact.email} was rejected by the mail server (${e.message.slice(0, 120)})`);
      update("drafts", draftId, { status: "failed", error: reason });
      throw new Error(reason);
    }
    const msg = e instanceof ToolFailure ? `${describe(e)}. Skipped; resend it when the mail service is reachable.` : e.message;
    update("drafts", draftId, { status: "failed", error: msg });
    throw new Error(msg);
  }
  // A replayed send (same draft) may predate `to`; work it out the same way.
  sent.to ??= deliveryTarget(contact.email).to;
  run("INSERT OR IGNORE INTO messages (thread_id, direction, from_addr, to_addr, subject, body, message_id, in_reply_to, draft_id, delivery) VALUES (?,?,?,?,?,?,?,?,?,?)", [
    threadId, "out", env.fromEmail, sent.to, subject, body, sent.messageId, lastIn?.message_id ?? null, draftId, sent.delivery,
  ]);
  update("drafts", draftId, { status: "sent", sent_at: new Date().toISOString(), error: null });
  run("UPDATE threads SET last_outbound_at=datetime('now'), state=CASE WHEN state IN ('draft','replied') THEN 'awaiting_reply' ELSE state END WHERE id=?", [threadId]);
  if (draft.kind === "followup") run("UPDATE threads SET followups_sent=followups_sent+1 WHERE id=?", [threadId]);

  const company = get<any>("SELECT status FROM companies WHERE id=?", [draft.company_id]);
  const who = actor === "growth_lead" ? "growth_lead" : "outreach_agent";
  const forWho = sent.to !== contact.email ? ` (written for ${contact.email})` : "";
  if (draft.kind === "initial") setStatus(draft.company_id, "email_sent", who, `Intro email sent to ${sent.to}${forWho}${sent.delivery === "local" ? " (local outbox — not delivered)" : ""}`);
  if (draft.kind === "followup" && company.status === "follow_up_due") setStatus(draft.company_id, "email_sent", who, `Follow-up ${meta.followupNumber ?? ""} sent`);
  if (draft.kind === "scheduling" && ["interested", "replied"].includes(company.status)) setStatus(draft.company_id, "meeting_scheduling", who, "Scheduling email sent");
  if (draft.kind === "scheduling" && draft.meeting_id && meta.slots) run("UPDATE meetings SET updated_at=datetime('now') WHERE id=? AND status='awaiting_prospect'", [draft.meeting_id]);
  recordActivity(draft.company_id, "email_sent", `${draft.kind} email “${subject}” to ${sent.to}${forWho} (${sent.delivery})`, `email:${draftId}`, { draftId, messageId: sent.messageId });
  log("outreach_agent", `Sent ${draft.kind} draft #${draftId} to ${sent.to}${forWho} via ${sent.delivery}`, { companyId: draft.company_id });

  // A confirmation email is the moment a mutually agreed time becomes a booking.
  if (meta.bookOnSend && draft.meeting_id) await bookMeeting(draft.meeting_id, meta.bookOnSend);
  return { sent: true, delivery: sent.delivery, threadId };
}

export function rejectDraft(draftId: number, reason: string) {
  const d = get<any>("SELECT * FROM drafts WHERE id=?", [draftId]);
  if (!d || d.status !== "pending_approval") throw new Error("only pending drafts can be rejected");
  update("drafts", draftId, { status: "rejected", error: reason || null });
  if (d.kind === "initial") {
    const c = get<any>("SELECT status FROM companies WHERE id=?", [d.company_id]);
    if (c.status === "outreach_pending_approval") setStatus(d.company_id, "contact_identified", "growth_lead", `Draft rejected${reason ? `: ${reason}` : ""}`);
  }
  log("outreach_agent", `Draft #${draftId} rejected by Growth Lead${reason ? `: ${reason}` : ""}`, { companyId: d.company_id });
}
