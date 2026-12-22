// Builds the Live page's 8 panels from rows read out of the Supabase copy.
// Mirrors src/live.ts in the app (which reads the local database); keep the two in step.
// Files starting with "_" in api/ are not exposed by Vercel as endpoints.

export const DELIVER_TO = "blacklistgamers05@gmail.com";

const QUALIFIED = new Set(["icp_qualified", "contact_identified", "outreach_pending_approval", "email_sent", "follow_up_due", "replied", "interested", "meeting_scheduling", "meeting_booked"]);
const STRENGTH = { strong: 0, moderate: 1 };
const DECISION = { icp_fit: 0, needs_review: 1 };

export function editRatio(a, b) {
  const x = String(a || "").split(/\s+/).filter(Boolean), y = String(b || "").split(/\s+/).filter(Boolean);
  if (!x.length && !y.length) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = cur;
  }
  return Math.round((prev[y.length] / Math.max(x.length, y.length)) * 1000) / 1000;
}
const pct = (r) => (r == null ? null : Math.round(Math.min(1, Number(r) || 0) * 100));
const ts = (v) => Date.parse(String(v).includes("T") ? v : String(v).replace(" ", "T") + "Z");
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** "Mon 5 Jan, 10:00–10:30 IST" */
export function formatIst(iso, minutes = 30) {
  const s = new Date(iso), e = new Date(s.getTime() + minutes * 60000);
  const day = s.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
  const t = (d) => d.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
  return `${day}, ${t(s)}–${t(e)} IST`;
}
const byIdDesc = (a, b) => b.id - a.id;

/** rows: { companies, evidence, contacts, drafts, edits, threads, messages, meetings, agent_log } */
export function buildLive(rows) {
  const companies = new Map(rows.companies.map((c) => [c.id, c]));
  const real = (companyId) => { const c = companies.get(companyId); return Boolean(c) && c.origin !== "loop_test"; };
  const threads = new Map(rows.threads.map((t) => [t.id, t]));
  const contacts = new Map(rows.contacts.map((c) => [c.id, c]));
  const msgCompany = (m) => threads.get(m.thread_id)?.company_id;
  const messages = rows.messages.filter((m) => real(msgCompany(m))).sort(byIdDesc);

  // 1. ICP-fit companies (fit first, then those awaiting review), with reasons, sources and contact.
  const icp = rows.companies
    .filter((c) => c.origin !== "loop_test" && (c.icp_decision in DECISION || QUALIFIED.has(c.status)))
    .sort((a, b) => (DECISION[a.icp_decision] ?? 2) - (DECISION[b.icp_decision] ?? 2) || (b.icp_score ?? 0) - (a.icp_score ?? 0))
    .slice(0, 8)
    .map((c) => {
      const reasons = rows.evidence.filter((e) => e.company_id === c.id)
        .sort((a, b) => (STRENGTH[a.strength] ?? 2) - (STRENGTH[b.strength] ?? 2) || (a.verification === "verified" ? 0 : 1) - (b.verification === "verified" ? 0 : 1) || a.id - b.id)
        .slice(0, 3).map(({ signal, quote, source_type, url, verification, strength }) => ({ signal, quote, source_type, url, verification, strength }));
      const ct = rows.contacts.filter((x) => x.company_id === c.id).sort((a, b) => (b.is_primary || 0) - (a.is_primary || 0) || (b.role_rank || 0) - (a.role_rank || 0))[0];
      return {
        id: c.id, name: c.name, domain: c.domain, score: c.icp_score, decision: c.icp_decision, status: c.status,
        funding: [c.funding_stage, c.funding_amount].filter(Boolean).join(" · "), summary: c.icp_summary, reasons,
        contact: ct ? { full_name: ct.full_name, title: ct.title, email: ct.email, verification_status: ct.verification_status, demoOnly: true, deliveredTo: DELIVER_TO } : null,
      };
    });

  // 2. Review and send: drafts waiting for the Growth Lead (read-only here).
  const review = rows.drafts.filter((d) => d.status === "pending_approval" && real(d.company_id)).sort(byIdDesc).slice(0, 20).map((d) => {
    const meta = d.meta || {}, ct = contacts.get(d.contact_id);
    return {
      id: d.id, kind: d.kind, subject: d.subject, body: d.body, created_at: d.created_at, company_id: d.company_id, company_name: companies.get(d.company_id)?.name,
      contact_name: ct?.full_name || null, contact_email: ct?.email || null, lint: d.lint || [],
      early: Boolean(meta.early && !d.contact_id), followupNumber: meta.followupNumber ?? null,
      changedPct: pct(editRatio(d.body_original || d.body, d.body)), deliverTo: DELIVER_TO,
    };
  });

  // 3. Counters.
  const out = messages.filter((m) => m.direction === "out"), inn = messages.filter((m) => m.direction === "in");
  const hours = [];
  for (const t of rows.threads.filter((t) => real(t.company_id))) {
    const tm = messages.filter((m) => m.thread_id === t.id).sort((a, b) => a.id - b.id);
    const first = tm.find((m) => m.direction === "out");
    const reply = first && tm.filter((m) => m.direction === "in" && ts(m.at) >= ts(first.at)).sort((a, b) => ts(a.at) - ts(b.at))[0];
    if (reply) hours.push((ts(reply.at) - ts(first.at)) / 3600000);
  }
  const counters = {
    emailsSent: out.length, replies: inn.length, replyRate: out.length ? Math.round((inn.length / out.length) * 100) : null,
    meetingsBooked: rows.meetings.filter((m) => ["booked", "completed"].includes(m.status) && real(m.company_id)).length,
    medianReplyHours: median(hours), repliesTimed: hours.length, awaitingReview: review.length,
  };

  // 4. Conversations: every email, newest first.
  const conversations = messages.slice(0, 30).map((m) => ({
    id: m.id, direction: m.direction, from_addr: m.from_addr, to_addr: m.to_addr, subject: m.subject, body: String(m.body || "").slice(0, 600),
    at: m.at, intent: m.intent, company_id: msgCompany(m), company_name: companies.get(msgCompany(m))?.name,
  }));

  // 5. Agent's reading of each reply: label, reason, exact words.
  const readings = inn.filter((m) => m.analysis).slice(0, 15).map((m) => {
    const a = m.analysis || {};
    return {
      id: m.id, company_id: msgCompany(m), company_name: companies.get(msgCompany(m))?.name, at: m.at,
      label: m.intent || a.intent, reason: a.why || a.summary, quote: a.quote || null, body: String(m.body || "").slice(0, 400),
      confidence: a.confidence, by: a.by, needsHuman: Boolean(m.needs_human), action: m.handled_note || a.recommended_action,
    };
  });

  // 6. Action log, including silences.
  const actions = rows.agent_log.filter((l) => l.company_id == null || real(l.company_id)).sort(byIdDesc).slice(0, 40).map((l) => ({
    id: l.id, agent: l.agent, level: l.level, message: l.message, at: l.at, company_id: l.company_id, company_name: companies.get(l.company_id)?.name || null,
    silent: Boolean(l.data?.silent) || /^Stayed silent/.test(l.message || ""),
  }));

  // 7. Meetings: who, when (IST), invite sent.
  const meetings = rows.meetings.filter((m) => real(m.company_id))
    .sort((a, b) => ts(b.start_utc || b.updated_at) - ts(a.start_utc || a.updated_at)).slice(0, 15).map((m) => {
      const ct = contacts.get(m.contact_id);
      return {
        id: m.id, status: m.status, company_id: m.company_id, company_name: companies.get(m.company_id)?.name, contact_name: ct?.full_name || null, contact_email: ct?.email || null,
        whenIst: m.start_utc ? formatIst(m.start_utc) : null, offeredIst: m.start_utc ? [] : (m.proposed_slots || []).map((s) => formatIst(s)),
        inviteSent: Boolean(m.invite_sent), deliveredTo: DELIVER_TO,
      };
    });

  // 8. Disagreement score: 0 = sent as written, % of words changed, 100 = rejected; averaged.
  const ratio = new Map(rows.edits.map((e) => [e.draft_id, e.edit_ratio]));
  const reviewed = rows.drafts.filter((d) => ["approved", "sent", "rejected"].includes(d.status) && real(d.company_id))
    .sort((a, b) => ts(b.approved_at || b.created_at) - ts(a.approved_at || a.created_at))
    .map((d) => ({ id: d.id, kind: d.kind, status: d.status, company_name: companies.get(d.company_id)?.name, score: d.status === "rejected" ? 100 : pct(ratio.get(d.id)) ?? 0 }));
  const disagreement = {
    score: reviewed.length ? Math.round(reviewed.reduce((s, r) => s + r.score, 0) / reviewed.length) : null, n: reviewed.length,
    sentAsWritten: reviewed.filter((r) => r.status !== "rejected" && r.score === 0).length,
    edited: reviewed.filter((r) => r.status !== "rejected" && r.score > 0).length,
    rejected: reviewed.filter((r) => r.status === "rejected").length,
    recent: reviewed.slice(0, 10),
  };

  return { at: new Date().toISOString(), deliverTo: DELIVER_TO, icp, review, counters, conversations, readings, actions, meetings, disagreement };
}
