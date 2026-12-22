// The failure table (Session 4, "The Table, Not the Instinct"): what each tool does when it fails,
// decided once, before anything fails. Two questions place every failure in a cell:
//   1. Would trying again plausibly help?          → transient vs permanent
//   2. Does anything after this step depend on it? → whether skipping is safe, and who can stand in
// Code never improvises: it classifies the error, looks up the cell, and does what the cell says.
import { all, get, run, update } from "./db.ts";
import { NeedsHuman } from "./orchestrator.ts";
import { setStatus } from "./status.ts";

export type Tool = "send_email" | "check_calendar" | "book_meeting" | "update_crm";
export type Action = "retry_then_skip" | "retry_then_escalate" | "skip" | "escalate" | "abort";
export type Kind = "transient" | "permanent" | "bounced";

type Row = {
  tool: Tool;
  label: string;
  downstream: string;
  maxTries: number;
  cases: { kind: Kind; when: string; action: Action; does: string }[];
};

export const FAILURE_TABLE: Row[] = [
  {
    tool: "send_email",
    label: "Send email",
    downstream: "Nothing waits on one email: a later follow-up or a resend covers it.",
    maxTries: 3,
    cases: [
      { kind: "transient", when: "The mail service (Resend) times out or drops the connection", action: "retry_then_skip", does: "Tries 3 times, then skips: the draft is marked failed so you can resend it." },
      { kind: "permanent", when: "The mail service refuses to send (e.g. bad key or sending limit)", action: "skip", does: "No retry. The draft is marked failed with the reason." },
      { kind: "bounced", when: "The address is rejected or the email bounces", action: "abort", does: "Stops this prospect: no more emails, follow-ups or bookings. Sent to your review queue." },
    ],
  },
  {
    tool: "check_calendar",
    label: "Check calendar",
    downstream: "Proposing times depends on it, and nobody can stand in mid-run.",
    maxTries: 3,
    cases: [
      { kind: "transient", when: "HighLevel times out or is down", action: "retry_then_escalate", does: "Tries 3 times, then sends the prospect to your review queue." },
      { kind: "permanent", when: "HighLevel refuses (token or scope problem)", action: "escalate", does: "No retry. Straight to your review queue." },
    ],
  },
  {
    tool: "book_meeting",
    label: "Book meeting",
    downstream: "The CRM update depends on it; you can book it by hand.",
    maxTries: 3,
    cases: [
      { kind: "transient", when: "HighLevel times out while booking", action: "retry_then_escalate", does: "Tries 3 times (never creating a duplicate), then sends it to your review queue to book by hand." },
      { kind: "permanent", when: "HighLevel refuses the booking", action: "escalate", does: "No retry. Straight to your review queue to book by hand." },
      { kind: "bounced", when: "The calendar invite bounces", action: "abort", does: "Cancels the meeting, frees the slot and stops this prospect. Sent to your review queue." },
    ],
  },
  {
    tool: "update_crm",
    label: "Update CRM",
    downstream: "Nothing waits on it, and you can log it by hand.",
    maxTries: 3,
    cases: [
      { kind: "transient", when: "HighLevel times out or is down", action: "retry_then_escalate", does: "Tries 3 times, then flags it on the CRM page to log by hand. The prospect's stage is not touched." },
      { kind: "permanent", when: "HighLevel refuses the update", action: "escalate", does: "No retry. Flagged on the CRM page to log by hand." },
    ],
  },
];

export function rule(tool: Tool, kind: Kind) {
  const row = FAILURE_TABLE.find((r) => r.tool === tool)!;
  const c = row.cases.find((x) => x.kind === kind) || row.cases.find((x) => x.kind === "permanent")!;
  return { ...c, maxTries: row.maxTries };
}

/** An address the mail server refused, or an email that came back undelivered. */
export class Bounced extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Bounced";
  }
}

/** A tool failed and its cell in the table has been applied. `action` says what was done. */
export class ToolFailure extends Error {
  tool: Tool;
  kind: Kind;
  action: Action;
  tries: number;
  constructor(tool: Tool, kind: Kind, action: Action, tries: number, cause: string) {
    super(cause);
    this.name = "ToolFailure";
    this.tool = tool;
    this.kind = kind;
    this.action = action;
    this.tries = tries;
  }
}

/** Question 1: would trying again plausibly help? */
export function classify(e: any): Kind {
  if (e instanceof Bounced) return "bounced";
  // SMTP: the server refused the recipient (550 user unknown, 553 bad address, …).
  const code = Number(e?.responseCode || 0);
  if (e?.code === "EENVELOPE" || (code >= 550 && code <= 553 && /RCPT/i.test(String(e?.command || "")))) return "bounced";
  if (code >= 400 && code < 500) return "transient"; // 421/450/451/452: try again later
  if (code >= 500) return "permanent";
  if (["EAUTH", "ENOAUTH"].includes(e?.code)) return "permanent";
  // HTTP APIs (HighLevel and the like).
  const status = typeof e?.status === "number" ? e.status : null;
  if (status != null) return status === 408 || status === 429 || status >= 500 ? "transient" : "permanent";
  if (e?.retryable === true) return "transient";
  const msg = String(e?.message || e);
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNECTION|ESOCKET|EAI_AGAIN|ENOTFOUND|socket|network|fetch failed|request failed|aborted|disconnected/i.test(msg) || ["ETIMEDOUT", "ECONNECTION", "ESOCKET", "EDNS"].includes(e?.code)) return "transient";
  return "permanent";
}

/**
 * Email is retried only when the server certainly did not take the message (it failed before the
 * message body, or the server answered "try later"), so a retry can never send it twice.
 */
export function notYetDelivered(e: any): boolean {
  const code = Number(e?.responseCode || 0);
  if (code >= 400 && code < 500) return true;
  const cmd = String(e?.command || "").toUpperCase();
  return Boolean(cmd) && !/^DATA|^\.$|^BDAT/.test(cmd);
}

let retryDelayMs = 2000;
/** For tests. */
export function setRetryDelay(ms: number) {
  retryDelayMs = ms;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run one tool call under its row of the table. Transient failures are tried again up to the row's
 * limit (counting retries the integration already made itself); anything else, or the last
 * transient failure, comes back as a ToolFailure carrying the cell's action for the caller to apply.
 */
export async function underTable<T>(tool: Tool, fn: () => Promise<T>, opts: { canRetry?: (e: any) => boolean } = {}): Promise<T> {
  let tries = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e: any) {
      if (e instanceof ToolFailure || e instanceof NeedsHuman) throw e;
      tries += Math.max(1, Number(e?.attempts) || 1);
      const kind = classify(e);
      const r = rule(tool, kind);
      const retryable = kind === "transient" && r.action.startsWith("retry_") && (opts.canRetry ? opts.canRetry(e) : true);
      if (retryable && tries < r.maxTries) {
        await sleep(retryDelayMs * tries);
        continue;
      }
      const action: Action = kind === "transient" ? (r.action === "retry_then_skip" ? "skip" : r.action === "retry_then_escalate" ? "escalate" : r.action) : r.action;
      throw new ToolFailure(tool, kind, action, tries, String(e?.message || e));
    }
  }
}

const TOOL_NAMES: Record<Tool, string> = { send_email: "Sending the email", check_calendar: "Checking the calendar", book_meeting: "Booking the meeting", update_crm: "Updating HighLevel" };

export function describe(f: ToolFailure): string {
  const tried = f.kind === "transient" ? ` after ${f.tries} ${f.tries === 1 ? "try" : "tries"}` : "";
  return `${TOOL_NAMES[f.tool]} failed${tried} (${f.kind === "bounced" ? "address rejected" : f.kind}): ${f.message.slice(0, 220)}`;
}

/** Escalate: the prospect goes to the Growth Lead's review queue with the reason; the run stops here. */
export function escalate(companyId: number | null, f: ToolFailure, nextStep: string): never {
  const reason = `${describe(f)}. ${nextStep}`;
  if (companyId != null) {
    setStatus(companyId, "needs_human_review", "failure_table", reason);
  }
  throw companyId != null ? new NeedsHuman(reason) : new Error(reason);
}

/**
 * Abort: this prospect's address does not work, so everything that would contact them stops.
 * Threads close, waiting drafts are withdrawn, open or booked meetings are cancelled (and the
 * HighLevel appointment with them), and the prospect goes to the review queue for a new address.
 */
export async function abortProspect(companyId: number, address: string | null, why: string): Promise<string> {
  const contact = address ? get<any>("SELECT id FROM contacts WHERE company_id=? AND lower(email)=lower(?)", [companyId, address]) : null;
  if (contact) update("contacts", contact.id, { verification_status: "invalid" });
  run("UPDATE threads SET state='closed', next_followup_at=NULL WHERE company_id=? AND state!='closed'", [companyId]);
  run("UPDATE drafts SET status='superseded', error=? WHERE company_id=? AND status IN ('pending_approval','approved')", [`Withdrawn: ${why}`, companyId]);
  const meetings = all<any>("SELECT * FROM meetings WHERE company_id=? AND status IN ('proposing','awaiting_prospect','confirming','booked')", [companyId]);
  let calendarNote = "";
  for (const m of meetings) {
    update("meetings", m.id, { status: "cancelled", notes: `Cancelled: ${why}`, updated_at: new Date().toISOString().replace("T", " ").slice(0, 19) });
    run("DELETE FROM calendar_events WHERE meeting_id=?", [m.id]);
    if (m.external_event_id) {
      try {
        const { cancelExternalEvent } = await import("./integrations/calendar.ts");
        await cancelExternalEvent(m.external_event_id);
        calendarNote = " The calendar appointment was cancelled.";
      } catch (e: any) {
        calendarNote = ` Cancel the calendar appointment by hand (${String(e?.message || e).slice(0, 80)}).`;
      }
    }
  }
  const reason = `Stopped this prospect: ${why}.${calendarNote} Find a working address or close it.`;
  setStatus(companyId, "needs_human_review", "failure_table", reason);
  const { recordActivity } = await import("./agents/crmOps.ts");
  recordActivity(companyId, "escalated", reason, `abort:${companyId}:${address || "none"}:${why.slice(0, 40)}`);
  return reason;
}

// ---------- bounces that arrive later, as email ----------

export function isBounceSender(from: string): boolean {
  return /^(mailer-daemon|postmaster|mail-daemon)@/i.test(from.trim());
}

/** The address that failed, from a delivery-status notification. */
export function failedRecipient(text: string): string | null {
  const m =
    text.match(/^X-Failed-Recipients:\s*([^\s,;]+@[^\s,;]+)/im) ||
    text.match(/^Final-Recipient:\s*rfc822;\s*<?([^\s>]+@[^\s>]+)>?/im) ||
    text.match(/^Original-Recipient:\s*rfc822;\s*<?([^\s>]+@[^\s>]+)>?/im) ||
    text.match(/(?:wasn't delivered to|couldn't be delivered to|delivery to the following recipients? failed[^:]*:)\s*<?([\w.+'-]+@[\w-]+(?:\.[\w-]+)+)/i);
  return m ? m[1].toLowerCase().replace(/[.,;]+$/, "") : null;
}

/** Message ids quoted inside a bounce (the original's headers are attached to it). */
export function quotedMessageIds(text: string): string[] {
  return [...new Set(text.match(/<[^<>\s@]+@[^<>\s]+>/g) || [])];
}
