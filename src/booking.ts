// The calendar booking link goes only to prospects who showed interest: their latest reply was
// read as interested, or the Growth Lead marked it so. No-reply follow-ups and replies tagged
// not interested or needs human review never carry it.
import { get, parseJSON } from "./db.ts";
import { env } from "./config.ts";

/** BOOKING_URL if set, else the HighLevel calendar's public booking page. */
export function bookingLink(): string | null {
  const own = (process.env.BOOKING_URL || "").trim();
  if (own) return own;
  const id = env.highlevel.calendarId;
  return id ? `https://api.leadconnectorhq.com/widget/booking/${id}` : null;
}

/** The tag on the prospect's latest reply in this thread (the Growth Lead's call wins), or null if they never replied. */
export function threadInterest(threadId: number | null | undefined): string | null {
  if (!threadId) return null;
  const m = get<any>("SELECT intent, needs_human, analysis FROM messages WHERE thread_id=? AND direction='in' AND analysis IS NOT NULL ORDER BY id DESC LIMIT 1", [threadId]);
  if (!m) return null;
  const a = parseJSON<any>(m.analysis, {});
  if (a.human_verdict) return a.human_verdict;
  if (a.verdict) return a.verdict;
  const intent = m.intent || a.intent;
  if (m.needs_human || a.needs_human) return "needs_human";
  if (intent === "out_of_office") return "no_reply";
  if (intent === "not_interested" || intent === "unsubscribe") return "not_interested";
  if (["interested", "scheduling_answer", "product_question"].includes(intent)) return "interested";
  return "needs_human";
}

/** Adds the booking link above the sign-off, only when the prospect is interested. */
export function withBookingLink(body: string, interest: string | null): string {
  const link = bookingLink();
  if (interest !== "interested" || !link || body.includes(link)) return body;
  const parts = body.trimEnd().split("\n\n");
  const line = `If it's easier, you can also pick any open time here: ${link}`;
  if (parts.length < 2) return `${body.trimEnd()}\n\n${line}`;
  parts.splice(parts.length - 1, 0, line);
  return parts.join("\n\n");
}
