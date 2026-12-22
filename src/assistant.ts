// The dashboard assistant: answers the Growth Lead's questions about any prospect from the app's
// own database. It finds the companies a question is about, gathers everything stored on them
// (stage and history, ICP score and evidence, contact, drafts, emails, meetings, CRM sync), and
// Groq answers from that data only. Nothing is written; no outside source is consulted.
import { z } from "zod";
import { all, get, parseJSON } from "./db.ts";
import { STATUSES, type Status } from "./status.ts";
import { llmEnabled, structured } from "./llm.ts";
import { getSettings } from "./config.ts";

export type ChatTurn = { role: "user" | "assistant"; content: string };

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const stageName = (s: string) => STATUSES[s as Status] ?? s;
const ist = (sqlOrIso: string | null | undefined) => {
  if (!sqlOrIso) return null;
  const d = new Date(sqlOrIso.includes("T") ? sqlOrIso : sqlOrIso.replace(" ", "T") + "Z");
  return Number.isNaN(+d) ? sqlOrIso : d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " IST";
};

/** Companies a piece of text names, by company name or domain (whole words only). */
export function companiesIn(text: string): { id: number; name: string }[] {
  const t = ` ${norm(text)} `;
  const rows = all<any>("SELECT id, name, domain FROM companies WHERE origin IS NOT 'loop_test'");
  const hits = rows.filter((r) => {
    const name = norm(r.name || "");
    const dom = norm((r.domain || "").replace(/\.[a-z.]+$/i, ""));
    return (name.length >= 3 && t.includes(` ${name} `)) || (dom.length >= 4 && t.includes(` ${dom} `)) || (r.domain && text.toLowerCase().includes(r.domain.toLowerCase()));
  });
  return hits.map((r) => ({ id: r.id, name: r.name }));
}

/** What the Growth Lead (or the app) does next for a company at this stage, worked out in code. */
export function nextStep(status: string, earlyDraft: boolean): { needs_you: boolean; next: string } {
  const early = earlyDraft ? " Its intro email is already drafted (early draft, no recipient yet) in Outreach to read and edit." : "";
  const t: Record<string, [boolean, string]> = {
    discovered: [false, "The app will research it."],
    researching: [false, "The app is researching it; a score follows."],
    needs_human_review: [true, `Your call: open the company page, read the score and evidence, then click Qualify or Not a fit.${early}`],
    icp_qualified: [false, "The app is looking for the right contact and their email."],
    contact_unavailable: [true, `No contact with a verified email was found. Add one on the company page (name and email) or mark it Not a fit.${early}`],
    contact_identified: [false, "The app is writing the intro email."],
    outreach_pending_approval: [true, "Approve (or edit) the intro email in Outreach."],
    email_sent: [false, "Waiting for a reply; follow-ups are drafted for your approval after 3 and 5 business days."],
    follow_up_due: [true, "A follow-up is drafted; approve it in Outreach."],
    replied: [false, "The reply agent is reading their reply."],
    interested: [true, "They're interested: approve the meeting times email in Outreach."],
    meeting_scheduling: [false, "Times have been offered; waiting for them to pick one."],
    meeting_booked: [false, "The call is booked; see Meetings."],
    no_response: [false, "No reply after the follow-ups; closed."],
    rejected: [false, "They declined; closed."],
    not_a_fit: [false, "Not a fit; nothing to do."],
  };
  const [needs, next] = t[status] || [false, "No next step recorded."];
  return { needs_you: needs, next };
}

/** One line per company: the pipeline at a glance. */
export function pipelineOverview() {
  return all<any>(
    `SELECT c.id, c.name, c.domain, c.status, c.icp_score, c.icp_decision, c.funding_stage, c.funding_amount, c.updated_at,
      (SELECT full_name || COALESCE(' <' || email || '>', ' (no email)') FROM contacts WHERE company_id=c.id AND is_primary=1) contact,
      (SELECT COUNT(*) FROM drafts WHERE company_id=c.id AND status='pending_approval') drafts_waiting,
      (SELECT COUNT(*) FROM drafts WHERE company_id=c.id AND status='pending_approval' AND contact_id IS NULL AND json_extract(meta,'$.early')) early_drafts,
      (SELECT COUNT(*) FROM messages m JOIN threads t ON t.id=m.thread_id WHERE t.company_id=c.id AND m.direction='out') emails_sent,
      (SELECT COUNT(*) FROM messages m JOIN threads t ON t.id=m.thread_id WHERE t.company_id=c.id AND m.direction='in') replies,
      (SELECT status || COALESCE(' ' || start_utc, '') FROM meetings WHERE company_id=c.id ORDER BY id DESC LIMIT 1) meeting
     FROM companies c WHERE c.origin IS NOT 'loop_test' ORDER BY c.updated_at DESC`,
  ).map((c) => ({
    name: c.name, website: c.domain, stage: stageName(c.status), ...nextStep(c.status, c.early_drafts > 0), icp: c.icp_score != null ? `${c.icp_score}/100 (${c.icp_decision})` : "not scored",
    funding: [c.funding_stage, c.funding_amount].filter(Boolean).join(" ") || null, contact: c.contact || null,
    drafts_waiting: c.drafts_waiting, emails_sent: c.emails_sent, replies: c.replies, meeting: c.meeting, last_update: ist(c.updated_at),
  }));
}

/** Everything stored about one company, in plain fields. */
export function dossier(id: number) {
  const c = get<any>("SELECT * FROM companies WHERE id=?", [id]);
  if (!c) return null;
  const stage2 = parseJSON<any>(c.stage2, null);
  const history = all<any>("SELECT from_status, to_status, actor, reason, at FROM status_history WHERE company_id=? ORDER BY id DESC LIMIT 10", [id])
    .map((h) => ({ when: ist(h.at), from: h.from_status ? stageName(h.from_status) : null, to: stageName(h.to_status), by: h.actor, why: String(h.reason || "").slice(0, 300) }));
  const evidence = all<any>("SELECT signal, source_type, url, quote, reason, strength, verification FROM evidence WHERE company_id=? ORDER BY CASE strength WHEN 'strong' THEN 0 WHEN 'moderate' THEN 1 ELSE 2 END LIMIT 12", [id])
    .map((e) => ({ signal: e.signal, source: e.source_type, strength: e.strength, quote: String(e.quote).slice(0, 240), why: e.reason, url: e.url }));
  const contacts = all<any>("SELECT full_name, title, email, verification_status, is_primary, email_source FROM contacts WHERE company_id=? ORDER BY is_primary DESC LIMIT 5", [id])
    .map((p) => ({ name: p.full_name, title: p.title, email: p.email, email_status: p.verification_status, primary: Boolean(p.is_primary), found_by: p.email_source }));
  const drafts = all<any>("SELECT id, kind, status, subject, body, contact_id, meta, created_at, sent_at, error FROM drafts WHERE company_id=? ORDER BY id DESC LIMIT 6", [id])
    .map((d) => ({ id: d.id, kind: d.kind, status: d.status, early_no_recipient: Boolean(parseJSON<any>(d.meta, {})?.early) && !d.contact_id, subject: d.subject, preview: String(d.body).slice(0, 400), created: ist(d.created_at), sent: ist(d.sent_at), error: d.error }));
  const messages = all<any>("SELECT m.direction, m.from_addr, m.to_addr, m.subject, m.body, m.intent, m.at FROM messages m JOIN threads t ON t.id=m.thread_id WHERE t.company_id=? ORDER BY m.id DESC LIMIT 8", [id])
    .map((m) => ({ direction: m.direction === "out" ? "sent" : "received", when: ist(m.at), subject: m.subject, intent: m.intent, excerpt: String(m.body).slice(0, 300) }));
  const threads = all<any>("SELECT state, followups_sent, next_followup_at, last_outbound_at, last_inbound_at FROM threads WHERE company_id=? ORDER BY id DESC LIMIT 2", [id])
    .map((t) => ({ state: t.state, followups_sent: t.followups_sent, next_followup: t.next_followup_at ? ist(t.next_followup_at) : null, last_sent: ist(t.last_outbound_at), last_reply: ist(t.last_inbound_at) }));
  const meetings = all<any>("SELECT status, proposed_slots, start_utc, offer_round, notes, invite_sent FROM meetings WHERE company_id=? ORDER BY id DESC LIMIT 3", [id])
    .map((m) => ({ status: m.status, time: m.start_utc ? ist(m.start_utc) : null, offered: parseJSON<string[]>(m.proposed_slots, []).map(ist), round: m.offer_round, invite_sent: Boolean(m.invite_sent), notes: m.notes }));
  const crm = get<any>("SELECT provider, stage, external_company_id, synced_at, last_error FROM crm_records WHERE company_id=?", [id]);
  const crmActivities = all<any>("SELECT type, summary, synced, created_at FROM crm_activities WHERE company_id=? ORDER BY id DESC LIMIT 5", [id])
    .map((a) => ({ type: a.type, summary: String(a.summary).slice(0, 200), in_crm: a.synced === 1, when: ist(a.created_at) }));
  return {
    name: c.name, website: c.domain, description: c.description, stage: stageName(c.status), stage_key: c.status,
    ...nextStep(c.status, drafts.some((d) => d.early_no_recipient && d.status === "pending_approval")),
    funding: { stage: c.funding_stage, amount: c.funding_amount }, category: c.category, found: ist(c.created_at), last_researched: ist(c.last_researched_at),
    icp: { score: c.icp_score, decision: c.icp_decision, summary: c.icp_summary, signals: (stage2?.scores || []).map((s: any) => ({ signal: s.label || s.signal, points: `${s.points}/${s.weight}`, basis: s.basis })), reasons: stage2?.reasons, flags: stage2?.flags },
    history, evidence, contacts, drafts, conversation: threads, messages, meetings,
    crm: crm ? { provider: crm.provider, crm_stage: crm.stage ? stageName(crm.stage) : null, in_crm: Boolean(crm.external_company_id), last_synced: ist(crm.synced_at), problem: crm.last_error } : null,
    crm_activity: crmActivities, link: `#/company/${id}`,
  };
}

/** The same data in plain words, so the model has no flags or keys to repeat back. */
function forModel(x: any): any {
  const { needs_you, stage_key, link, ...rest } = x;
  const out: any = { ...rest, waiting_on: needs_you ? "the Growth Lead (this needs you)" : "the app (nothing for you to do)" };
  if (Array.isArray(x.drafts)) out.drafts = x.drafts.map(({ early_no_recipient, status, ...d }: any) => ({ ...d, state: early_no_recipient ? "early draft, no recipient yet, can't be approved or sent" : status === "pending_approval" ? "waiting for your approval" : status }));
  return out;
}

const AnswerSchema = z.object({
  answer: z.string().describe("The reply to the Growth Lead, in short plain sentences or bullet lines starting with '- '."),
  companies: z.array(z.string()).describe("Exact names of the companies the answer is about (from the data)."),
});

/** Answer one question, with the conversation so far for follow-ups ("and its contact?"). */
export async function ask(messages: ChatTurn[], opts: { companyId?: number | null } = {}): Promise<{ answer: string; companies: { id: number; name: string }[]; by: "groq" | "rules" }> {
  const turns = messages.filter((m) => m && typeof m.content === "string" && m.content.trim()).slice(-8);
  const question = turns.filter((m) => m.role === "user").slice(-1)[0]?.content?.trim();
  if (!question) throw new Error("Ask a question first.");

  // Which companies: those named in the question, else in the recent conversation, else the page being viewed.
  let focus = companiesIn(question);
  if (!focus.length) for (const m of [...turns].reverse()) { focus = companiesIn(m.content); if (focus.length) break; }
  if (!focus.length && opts.companyId) {
    const c = get<any>("SELECT id, name FROM companies WHERE id=?", [opts.companyId]);
    if (c) focus = [{ id: c.id, name: c.name }];
  }
  focus = focus.slice(0, 4);
  const overview = pipelineOverview();
  const details = focus.map((f) => dossier(f.id)).filter(Boolean);

  const plain = (note: string) => {
    const lines = details.length
      ? details.flatMap((d: any) => {
          const p = d.contacts.find((x: any) => x.primary);
          const waiting = d.drafts.filter((x: any) => x.status === "pending_approval");
          return [
            `${d.name} (${d.website}) is at “${d.stage}”. Next: ${d.next}`,
            `- ICP score: ${d.icp.score ?? "not scored"}/100 (${d.icp.decision ?? "no verdict"})`,
            `- Contact: ${p ? `${p.name}${p.title ? `, ${p.title}` : ""}${p.email ? ` <${p.email}>` : " (no email)"}` : "none found yet"}`,
            `- Drafts waiting: ${waiting.length ? waiting.map((x: any) => `“${x.subject}”${x.early_no_recipient ? " (early, no recipient)" : ""}`).join("; ") : "none"}`,
            `- Emails sent: ${d.messages.filter((m: any) => m.direction === "sent").length}, replies: ${d.messages.filter((m: any) => m.direction === "received").length}`,
            `- Meeting: ${d.meetings[0] ? `${d.meetings[0].status}${d.meetings[0].time ? ` at ${d.meetings[0].time}` : ""}` : "none"}`,
            `- HighLevel: ${d.crm?.in_crm ? `synced${d.crm.last_synced ? ` ${d.crm.last_synced}` : ""}` : "not synced"}${d.crm?.problem ? ` (problem: ${d.crm.problem.slice(0, 120)})` : ""}`,
          ];
        })
      : /need|review|waiting on me|my (turn|action)/i.test(question)
        ? overview.filter((c) => c.needs_you).map((c) => `- ${c.name} (${c.stage}): ${c.next}`)
        : Object.entries(overview.reduce((m: Record<string, string[]>, c) => ((m[c.stage] ||= []).push(c.name), m), {})).map(([stage, names]) => `- ${stage}: ${names.join(", ")}`);
    return { answer: [note, ...lines].filter(Boolean).join("\n"), companies: focus, by: "rules" as const };
  };
  if (!llmEnabled()) return plain("");

  const s = getSettings();
  let r: z.infer<typeof AnswerSchema>;
  try {
    r = await structured({
    agent: "assistant",
    // A smaller model with its own daily allowance, so chat never uses up the agents' budget.
    model: process.env.ASSISTANT_MODEL || "openai/gpt-oss-20b",
    fast: true,
    effort: "low",
    maxTokens: 1500,
    system: [
      `You are the assistant inside Sprinto Growth Ops, talking to ${s.growthLeadName || "the Growth Lead"}. The app finds funded B2B SaaS companies, scores them for Sprinto's ICP (6 signals, 100 points: 70+ qualifies, 40–69 goes to review, under 40 drops), finds a contact, drafts intro emails for approval, reads replies, books calls and syncs HighLevel.`,
      "Answer ONLY from the DATA below. If something isn't in the data, say the app has no record of it. Never invent names, emails, numbers or dates.",
      "Be brief and plain: one direct sentence, then at most 5 short '- ' bullet lines. No markdown headings, no tables, no bold.",
      "Each company has a 'stage', 'waiting_on' and 'next'. Report the stage exactly as written. The next step is exactly 'next': don't add steps of your own. HighLevel (the CRM) syncs by itself; never tell the Growth Lead to sync it. 'Companies that need me' = those waiting on the Growth Lead; give each one's stage and next step.",
      "Write for a person: never show field names, keys or true/false values (say 'this needs you' instead of 'needs_you: true'; 'needs review' instead of 'needs_review').",
      "Times are IST.",
    ].join("\n"),
    prompt: [
      `PIPELINE (all ${overview.length} companies, newest first):\n${JSON.stringify(overview.map(forModel))}`,
      details.length ? `\nFULL RECORDS for the companies this question is about:\n${JSON.stringify(details.map(forModel))}` : "\n(No specific company named; use the pipeline list.)",
      `\nCONVERSATION:\n${turns.map((m) => `${m.role === "user" ? "Growth Lead" : "Assistant"}: ${m.content.slice(0, 1500)}`).join("\n")}`,
    ].join("\n"),
    schema: AnswerSchema,
  });
  } catch (e: any) {
    const why = /429|rate limit/i.test(e.message) ? "Groq's free daily limit is used up for now" : "Groq didn't answer";
    return plain(`(${why}, so here are the facts straight from the records.)`);
  }
  // Link every company the answer is about (named by the model or found in the question).
  const named = [...focus];
  for (const n of r.companies || []) {
    const hit = get<any>("SELECT id, name FROM companies WHERE lower(name)=lower(?) AND origin IS NOT 'loop_test'", [n]);
    if (hit && !named.some((x) => x.id === hit.id)) named.push({ id: hit.id, name: hit.name });
  }
  return { answer: r.answer.trim(), companies: named.slice(0, 8), by: "groq" };
}
