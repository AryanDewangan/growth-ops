// Prospect lifecycle: the statuses from the brief and the transitions agents may make.
import { get, run, tx } from "./db.ts";

export const STATUSES = {
  discovered: "Discovered",
  researching: "Researching",
  icp_qualified: "ICP Qualified",
  contact_identified: "Contact Identified",
  outreach_pending_approval: "Outreach Pending Approval",
  email_sent: "Email Sent",
  replied: "Replied",
  interested: "Interested",
  meeting_scheduling: "Meeting Scheduling",
  meeting_booked: "Meeting Booked",
  not_a_fit: "Not a Fit",
  rejected: "Rejected",
  no_response: "No Response",
  follow_up_due: "Follow-up Due",
  contact_unavailable: "Contact Unavailable",
  needs_human_review: "Needs Human Review",
} as const;
export type Status = keyof typeof STATUSES;

const EDGES: Record<Status, Status[]> = {
  discovered: ["researching", "not_a_fit"],
  researching: ["icp_qualified", "not_a_fit", "researching"],
  // A rescore may still drop a company that hasn't been emailed yet.
  icp_qualified: ["contact_identified", "contact_unavailable", "researching", "not_a_fit", "email_sent"],
  contact_unavailable: ["contact_identified", "researching", "not_a_fit", "email_sent"],
  contact_identified: ["outreach_pending_approval", "contact_unavailable", "researching", "not_a_fit"],
  outreach_pending_approval: ["email_sent", "contact_identified", "contact_unavailable"],
  email_sent: ["replied", "follow_up_due", "no_response", "interested", "rejected"],
  follow_up_due: ["email_sent", "replied", "no_response", "interested", "rejected"],
  replied: ["interested", "rejected", "email_sent", "follow_up_due", "meeting_scheduling"],
  interested: ["meeting_scheduling", "rejected", "replied"],
  meeting_scheduling: ["meeting_booked", "interested", "rejected", "replied", "meeting_scheduling"],
  meeting_booked: ["meeting_scheduling", "rejected", "replied"],
  no_response: ["replied", "interested", "rejected", "email_sent"],
  rejected: ["replied", "interested"],
  not_a_fit: ["researching", "icp_qualified"],
  needs_human_review: [], // leaving review is always allowed (see canMove)
};

export function canMove(from: Status, to: Status): boolean {
  if (from === to) return true;
  if (to === "needs_human_review" || from === "needs_human_review") return true;
  return EDGES[from]?.includes(to) ?? false;
}

type Listener = (companyId: number, from: Status, to: Status, actor: string, reason: string) => void;
const listeners: Listener[] = [];
/** Called after every status change. Several modules listen (CRM sync, outreach drafts). */
export function onStatusChange(fn: Listener) {
  listeners.push(fn);
}

/**
 * Move a company to a new status and record why. Agents must follow the edge list;
 * a human ("growth_lead") may force any move, which is recorded as an override.
 */
export function setStatus(companyId: number, to: Status, actor: string, reason: string, opts: { force?: boolean } = {}) {
  const changed = tx(() => {
    const row = get<{ status: Status }>("SELECT status FROM companies WHERE id=?", [companyId]);
    if (!row) throw new Error(`company ${companyId} not found`);
    const from = row.status;
    if (from === to) return null;
    if (!canMove(from, to) && !(opts.force && actor === "growth_lead")) {
      throw new Error(`Illegal status change ${from} → ${to} by ${actor}`);
    }
    run("UPDATE companies SET status=?, updated_at=datetime('now') WHERE id=?", [to, companyId]);
    run("INSERT INTO status_history (company_id, from_status, to_status, actor, reason) VALUES (?,?,?,?,?)", [
      companyId, from, to, actor, (opts.force && !canMove(from, to) ? "[override] " : "") + reason,
    ]);
    return { from };
  });
  if (changed) for (const fn of listeners) fn(companyId, changed.from, to, actor, reason);
}

/** The status a company had before it was parked in needs_human_review. */
export function statusBeforeReview(companyId: number): Status | null {
  const r = get<{ from_status: Status }>(
    "SELECT from_status FROM status_history WHERE company_id=? AND to_status='needs_human_review' ORDER BY id DESC LIMIT 1",
    [companyId],
  );
  return r?.from_status ?? null;
}
