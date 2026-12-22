// The Live page: one screen with the 8 things the judges look at (ICP-fit companies, review & send,
// counters, conversations, the agent's reading of each reply, the action log including silences,
// meetings, and the disagreement score). One read, polled by the page every few seconds.
import { all, get, parseJSON } from "./db.ts";
import { ALL_MAIL_TO } from "./guardrails.ts";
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
    const ct = get<any>("SELECT full_name, title, email, verification_status, linkedin FROM contacts WHERE company_id=? ORDER BY is_primary DESC, role_rank DESC LIMIT 1", [c.id]);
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
      c.id company_id, c.name company_name, ct.full_name contact_name, ct.email contact_email, ct.title contact_title
    FROM drafts d JOIN companies c ON c.id=d.company_id LEFT JOIN contacts ct ON ct.id=d.contact_id
    WHERE d.status='pending_approval' AND ${NOT_TEST} ORDER BY d.id DESC LIMIT 20`).map((d) => {
    const meta = parseJSON<any>(d.meta, {});
    return {
      ...d, meta: undefined, lint: parseJSON<any[]>(d.lint, []),
      early: Boolean(meta.early && !d.contact_id), followupNumber: meta.followupNumber ?? null,
      changedPct: pct(editRatio(d.body_original || d.body, d.body)), deliverTo: ALL_MAIL_TO,
    };
  });
}

function counters() {
  const out = get<{ n: number }>(`SELECT count(*) n FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id WHERE m.direction='out' AND ${NOT_TEST}`)!.n;
  const inn = get<{ n: number }>(`SELECT count(*) n FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id WHERE m.direction='in' AND ${NOT_TEST}`)!.n;
  const booked = get<{ n: number }>(`SELECT count(*) n FROM meetings m JOIN companies c ON c.id=m.company_id WHERE m.status IN ('booked','completed') AND ${NOT_TEST}`)!.n;
  // Reply time: per thread, from our first email to their first reply after it.
  const hours: number[] = [];
  for (const t of all<any>(`SELECT t.id FROM threads t JOIN companies c ON c.id=t.company_id WHERE ${NOT_TEST}`)) {
    const first = get<any>("SELECT at FROM messages WHERE thread_id=? AND direction='out' ORDER BY id LIMIT 1", [t.id]);
    if (!first) continue;
    const reply = get<any>("SELECT at FROM messages WHERE thread_id=? AND direction='in' AND at>=? ORDER BY at LIMIT 1", [t.id, first.at]);
    if (reply) hours.push((ts(reply.at) - ts(first.at)) / 3600000);
  }
  const awaiting = get<{ n: number }>("SELECT count(*) n FROM drafts d JOIN companies c ON c.id=d.company_id WHERE d.status='pending_approval' AND " + NOT_TEST)!.n;
  return { emailsSent: out, replies: inn, replyRate: out ? Math.round((inn / out) * 100) : null, meetingsBooked: booked, medianReplyHours: median(hours), repliesTimed: hours.length, awaitingReview: awaiting };
}

function conversations() {
  return all<any>(`SELECT m.id, m.thread_id, m.direction, m.from_addr, m.to_addr, m.subject, substr(m.body,1,600) body, m.at, m.delivery, m.intent, m.needs_human, m.handled,
      c.id company_id, c.name company_name, t.state thread_state, t.followups_sent
    FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id WHERE ${NOT_TEST} ORDER BY m.id DESC LIMIT 30`);
}

function readings() {
  return all<any>(`SELECT m.id, m.analysis, m.intent, m.needs_human, m.handled, m.handled_note, m.at, m.from_addr, substr(m.body,1,400) body, c.id company_id, c.name company_name
    FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id
    WHERE m.direction='in' AND m.analysis IS NOT NULL AND ${NOT_TEST} ORDER BY m.id DESC LIMIT 15`).map((m) => {
    const a = parseJSON<any>(m.analysis, {});
    return {
      id: m.id, company_id: m.company_id, company_name: m.company_name, from: m.from_addr, at: m.at,
      label: m.intent || a.intent, reason: a.why || a.summary, summary: a.summary, quote: a.quote || null, body: m.body,
      confidence: a.confidence, by: a.by, needsHuman: Boolean(m.needs_human), action: m.handled_note || a.recommended_action,
      verdict: a.verdict || null,
    };
  });
}

function actionLog() {
  return all<any>(`SELECT l.id, l.agent, l.level, l.message, l.data, l.at, l.company_id, c.name company_name
    FROM agent_log l LEFT JOIN companies c ON c.id=l.company_id
    WHERE (l.company_id IS NULL OR c.origin IS NOT 'loop_test') AND l.level != 'debug' ORDER BY l.id DESC LIMIT 40`).map((l) => {
    const data = parseJSON<any>(l.data, null);
    return { ...l, data: undefined, silent: Boolean(data?.silent) || /^Stayed silent/.test(l.message) };
  });
}

function meetings() {
  return all<any>(`SELECT m.id, m.status, m.start_utc, m.end_utc, m.invite_sent, m.proposed_slots, m.updated_at, c.id company_id, c.name company_name, ct.full_name contact_name, ct.email contact_email
    FROM meetings m JOIN companies c ON c.id=m.company_id LEFT JOIN contacts ct ON ct.id=m.contact_id WHERE ${NOT_TEST} ORDER BY COALESCE(m.start_utc, m.updated_at) DESC LIMIT 15`).map((m) => ({
    ...m, proposed_slots: undefined,
    whenIst: m.start_utc ? formatIst(m.start_utc) : null,
    offeredIst: m.start_utc ? [] : parseJSON<string[]>(m.proposed_slots, []).map((s) => formatIst(s)),
    inviteSent: Boolean(m.invite_sent), deliveredTo: ALL_MAIL_TO,
  }));
}

/** Per reviewed draft: 0 = sent as written, % of words changed if edited, 100 = rejected. Score = the average. */
function disagreement() {
  const rows = all<any>(`SELECT d.id, d.kind, d.status, d.subject, d.approved_at, d.created_at, c.name company_name, e.edit_ratio
    FROM drafts d JOIN companies c ON c.id=d.company_id LEFT JOIN edits e ON e.draft_id=d.id
    WHERE d.status IN ('approved','sent','rejected') AND ${NOT_TEST} ORDER BY COALESCE(d.approved_at, d.created_at) DESC`);
  const items = rows.map((r) => ({ ...r, score: r.status === "rejected" ? 100 : pct(r.edit_ratio) ?? 0 }));
  const avg = items.length ? Math.round(items.reduce((s, r) => s + r.score, 0) / items.length) : null;
  return {
    score: avg, n: items.length,
    sentAsWritten: items.filter((r) => r.status !== "rejected" && r.score === 0).length,
    edited: items.filter((r) => r.status !== "rejected" && r.score > 0).length,
    rejected: items.filter((r) => r.status === "rejected").length,
    recent: items.slice(0, 10),
  };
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
    actions: actionLog(),
    meetings: meetings(),
    disagreement: disagreement(),
  };
}
