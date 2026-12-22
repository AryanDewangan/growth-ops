// The Live page: one screen with the 8 things the judges look at (ICP-fit companies, review & send,
// counters, conversations, the agent's reading of each reply, the action log including silences,
// meetings, and the disagreement score). One read, polled by the page every few seconds.
import { all, get, parseJSON } from "./db.ts";
import { ALL_MAIL_TO, deliveryTarget, sendableWithoutContact } from "./guardrails.ts";
import { formatIst } from "./scheduling-rules.ts";
import { editRatio } from "./util/text.ts";

const NOT_TEST = "c.origin IS NOT 'loop_test'";
const pct = (r: number | null | undefined) => (r == null ? null : Math.round(Math.min(1, Number(r) || 0) * 100));
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const ts = (v: string) => Date.parse(v.includes("T") ? v : v.replace(" ", "T") + "Z");

function icpCompanies() {
  const rows = all<any>(`SELECT c.* FROM companies c WHERE ${NOT_TEST} AND (c.icp_decision IN ('icp_fit','needs_review') OR c.status IN ('icp_qualified','contact_identified','outreach_pending_approval','email_sent','follow_up_due','replied','interested','meeting_scheduling','meeting_booked'))
    ORDER BY CASE c.icp_decision WHEN 'icp_fit' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END, c.icp_score DESC LIMIT 8`);
  return rows.map((c) => {
    const evidence = all<any>(`SELECT signal, quote, source_type, url, title, verification, strength FROM evidence WHERE company_id=?
      ORDER BY CASE strength WHEN 'strong' THEN 0 WHEN 'moderate' THEN 1 ELSE 2 END, CASE verification WHEN 'verified' THEN 0 ELSE 1 END, id LIMIT 3`, [c.id]);
    const ct = get<any>("SELECT full_name, title, email, verification_status, linkedin FROM contacts WHERE company_id=? ORDER BY is_primary DESC, CASE WHEN email IS NULL THEN 1 ELSE 0 END, COALESCE(role_rank, 99), id DESC LIMIT 1", [c.id]);
    return {
      id: c.id, name: c.name, domain: c.domain, website: c.website, score: c.icp_score, decision: c.icp_decision, status: c.status,
      funding: [c.funding_stage, c.funding_amount].filter(Boolean).join(" · "),
      summary: c.icp_summary,
      reasons: evidence,
      contact: ct ? { ...ct, demoOnly: true, deliveredTo: ALL_MAIL_TO } : null,
    };
  });
}

function reviewQueue() {
  return all<any>(`SELECT d.id, d.kind, d.subject, d.body, d.body_original, d.subject_original, d.lint, d.meta, d.created_at, d.contact_id,
      c.id company_id, c.name company_name, c.status company_status, ct.full_name contact_name, ct.email contact_email, ct.title contact_title
    FROM drafts d JOIN companies c ON c.id=d.company_id LEFT JOIN contacts ct ON ct.id=d.contact_id
    WHERE d.status='pending_approval' AND ${NOT_TEST} ORDER BY d.id DESC LIMIT 20`).map((d) => {
    const meta = parseJSON<any>(d.meta, {});
    return {
      ...d, meta: undefined, lint: parseJSON<any[]>(d.lint, []),
      early: Boolean(meta.early && !d.contact_id), needsQualifying: !d.contact_email && !sendableWithoutContact(d.company_status), followupNumber: meta.followupNumber ?? null,
      changedPct: pct(editRatio(d.body_original || d.body, d.body)), deliverTo: ALL_MAIL_TO,
    };
  });
}

function counters() {
  // Counts everything shown in Conversations, test conversations included (and says how many were tests).
  const msgs = all<any>(`SELECT m.thread_id, m.direction, m.at, c.origin FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id ORDER BY m.id`);
  const isTest = (m: any) => m.origin === "loop_test";
  const out = msgs.filter((m) => m.direction === "out");
  const inn = msgs.filter((m) => m.direction === "in");
  const booked = all<any>(`SELECT c.origin FROM meetings m JOIN companies c ON c.id=m.company_id WHERE m.status IN ('booked','completed')`);
  // Reply time: per conversation, from our first email to their first reply after it.
  const first = new Map<number, string>();
  const hours: number[] = [];
  const timed = new Set<number>();
  for (const m of msgs) {
    if (m.direction === "out" && !first.has(m.thread_id)) first.set(m.thread_id, m.at);
    else if (m.direction === "in" && first.has(m.thread_id) && !timed.has(m.thread_id) && ts(m.at) >= ts(first.get(m.thread_id)!)) {
      timed.add(m.thread_id);
      hours.push((ts(m.at) - ts(first.get(m.thread_id)!)) / 3600000);
    }
  }
  const awaiting = get<{ n: number }>("SELECT count(*) n FROM drafts d JOIN companies c ON c.id=d.company_id WHERE d.status='pending_approval' AND " + NOT_TEST)!.n;
  return {
    emailsSent: out.length, replies: inn.length, replyRate: out.length ? Math.round((inn.length / out.length) * 100) : null,
    meetingsBooked: booked.length, medianReplyHours: median(hours), repliesTimed: hours.length, awaitingReview: awaiting,
    fromTests: { emailsSent: out.filter(isTest).length, replies: inn.filter(isTest).length, meetingsBooked: booked.filter(isTest).length },
  };
}

/** The inbox on the Live page: every conversation, newest activity first, with its whole thread. */
function conversations() {
  const threads = all<any>(`SELECT t.id, t.subject, t.state, t.followups_sent, c.id company_id, c.name company_name, c.status company_status, c.origin company_origin,
      ct.full_name contact_name, ct.email contact_email, (SELECT MAX(m.id) FROM messages m WHERE m.thread_id=t.id) last_id
    FROM threads t JOIN companies c ON c.id=t.company_id LEFT JOIN contacts ct ON ct.id=t.contact_id
    WHERE EXISTS (SELECT 1 FROM messages m WHERE m.thread_id=t.id) ORDER BY last_id DESC`); // every conversation, newest first
  // All messages in one query (one round trip to the database, however many conversations).
  const byThread = new Map<number, any[]>();
  for (const m of all<any>(`SELECT m.thread_id, m.id, m.direction, m.from_addr, m.to_addr, m.subject, substr(m.body,1,2000) body, m.at, m.delivery, m.intent, m.needs_human, m.handled, m.handled_note, m.analysis
      FROM messages m ORDER BY m.id`)) (byThread.get(m.thread_id) || byThread.set(m.thread_id, []).get(m.thread_id)!).push(m);
  return threads.map((t) => ({
    ...t,
    messages: (byThread.get(t.id) || []).map((m) => {
      const a = parseJSON<any>(m.analysis, null);
      return { ...m, analysis: undefined, verdict: a ? a.human_verdict || a.verdict || verdictOf(m.intent || a.intent, Boolean(m.needs_human)) : null, byYou: Boolean(a?.human_verdict), read: Boolean(a) };
    }),
  }));
}

/** Same mapping as the reply agent (src/agents/replies.ts verdictOf), for readings stored before verdicts existed. */
function verdictOf(intent: string | null, needsHuman: boolean): string | null {
  if (!intent) return null;
  if (intent === "out_of_office") return "no_reply";
  if (needsHuman) return "needs_human";
  if (intent === "not_interested" || intent === "unsubscribe") return "not_interested";
  if (["interested", "scheduling_answer", "product_question"].includes(intent)) return "interested";
  return "needs_human";
}

function readings() {
  return all<any>(`SELECT m.id, m.analysis, m.intent, m.needs_human, m.handled, m.handled_note, m.at, m.from_addr, substr(m.body,1,400) body, c.id company_id, c.name company_name, c.origin company_origin
    FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id
    WHERE m.direction='in' AND m.analysis IS NOT NULL ORDER BY m.id DESC LIMIT 60`).map((m) => {
    const a = parseJSON<any>(m.analysis, {});
    return {
      id: m.id, company_id: m.company_id, company_name: m.company_name, from: m.from_addr, at: m.at,
      label: m.intent || a.intent, reason: a.why || a.summary, summary: a.summary, quote: a.quote || null, body: m.body,
      confidence: a.confidence, by: a.by, needsHuman: Boolean(m.needs_human), action: m.handled_note || a.recommended_action,
      verdict: a.human_verdict || a.verdict || verdictOf(m.intent || a.intent, Boolean(m.needs_human)), byYou: Boolean(a.human_verdict), handled: Boolean(m.handled), isTest: m.company_origin === "loop_test",
    };
  });
}

function actionLog() {
  return all<any>(`SELECT l.id, l.agent, l.level, l.message, l.data, l.at, l.company_id, c.name company_name, c.origin company_origin
    FROM agent_log l LEFT JOIN companies c ON c.id=l.company_id
    WHERE l.level != 'debug' AND l.message NOT LIKE 'API %' AND l.message <> 'groq usage' ORDER BY l.id DESC LIMIT 40`).map((l) => {
    const data = parseJSON<any>(l.data, null);
    return { ...l, data: undefined, silent: Boolean(data?.silent) || /^Stayed silent/.test(l.message), isTest: l.company_origin === "loop_test" || /^Inbox (loop )?test/.test(l.message), company_origin: undefined };
  });
}

function meetings() {
  return all<any>(`SELECT m.id, m.status, m.start_utc, m.end_utc, m.invite_sent, m.proposed_slots, m.updated_at, m.notes, c.id company_id, c.name company_name, c.origin company_origin, ct.full_name contact_name, ct.email contact_email
    FROM meetings m JOIN companies c ON c.id=m.company_id LEFT JOIN contacts ct ON ct.id=m.contact_id ORDER BY CASE m.status WHEN 'booked' THEN 0 ELSE 1 END, COALESCE(m.start_utc, m.updated_at) DESC LIMIT 15`).map((m) => ({
    ...m, proposed_slots: undefined,
    whenIst: m.start_utc ? formatIst(m.start_utc) : null,
    offeredIst: m.start_utc ? [] : parseJSON<string[]>(m.proposed_slots, []).map((s) => formatIst(s)),
    inviteSent: Boolean(m.invite_sent), deliveredTo: m.contact_email ? deliveryTarget(m.contact_email).to : ALL_MAIL_TO, isTest: m.company_origin === "loop_test",
  }));
}

/** Per reviewed draft: 0 = sent as written, % of words changed if edited, 100 = rejected. Score = the average. */
function disagreement() {
  // Only drafts you reviewed: emails sent automatically (follow-ups, scheduling answers) were never yours to judge.
  const rows = all<any>(`SELECT d.id, d.kind, d.status, d.subject, d.body, d.body_original, d.approved_at, d.created_at, c.name company_name, c.origin company_origin, e.edit_ratio
    FROM drafts d JOIN companies c ON c.id=d.company_id LEFT JOIN edits e ON e.draft_id=d.id
    WHERE (d.status='rejected' OR (d.status IN ('approved','sent','failed') AND (d.approved_by='growth_lead' OR d.kind='initial'))) ORDER BY COALESCE(d.approved_at, d.created_at) DESC`);
  const items = rows.map(({ body, body_original, company_origin, ...r }) => ({
    ...r, isTest: company_origin === "loop_test",
    score: r.status === "rejected" ? 100 : (pct(r.edit_ratio ?? (body_original ? editRatio(body_original, body) : 0)) ?? 0),
  }));
  const avg = items.length ? Math.round(items.reduce((s, r) => s + r.score, 0) / items.length) : null;
  return {
    score: avg, n: items.length,
    sentAsWritten: items.filter((r) => r.status !== "rejected" && r.score === 0).length,
    edited: items.filter((r) => r.status !== "rejected" && r.score > 0).length,
    rejected: items.filter((r) => r.status === "rejected").length,
    fromTests: items.filter((r) => r.isTest).length,
    recent: items.slice(0, 10),
  };
}

/** How many replies carry each tag (all of them, not just the ones listed). */
function readingCounts() {
  const counts: Record<string, number> = { interested: 0, not_interested: 0, needs_human: 0, no_reply: 0, unread: 0 };
  for (const m of all<any>(`SELECT m.intent, m.needs_human, m.analysis FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id WHERE m.direction='in'`)) {
    const a = parseJSON<any>(m.analysis, null);
    const v = a ? a.human_verdict || a.verdict || verdictOf(m.intent || a.intent, Boolean(m.needs_human)) : "unread";
    counts[v] = (counts[v] || 0) + 1;
  }
  return counts;
}

export function liveView() {
  return {
    at: new Date().toISOString(),
    deliverTo: ALL_MAIL_TO,
    icp: icpCompanies(),
    review: reviewQueue(),
    counters: counters(),
    conversations: conversations(),
    readings: readings(),
    readingCounts: readingCounts(),
    actions: actionLog(),
    meetings: meetings(),
    disagreement: disagreement(),
  };
}
