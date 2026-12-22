// Agent 6 — Outreach. Drafts personalised emails from stored research and the Growth Lead's
// learned preferences, lints them against her known pet peeves, and queues them for approval.
import { retrieveCorrections, correctionsForPrompt, situationFor } from "./corrections.ts";
import { withBookingLink, threadInterest, bookingLink } from "../booking.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { all, get, insert, run, update, parseJSON, ROOT } from "../db.ts";
import { getSettings } from "../config.ts";
import { registerAgent, Permanent, type TaskCtx } from "../orchestrator.ts";
import { setStatus, onStatusChange } from "../status.ts";
import { llmEnabled, structured } from "../llm.ts";
import { wordCount } from "../util/text.ts";
import { companyContext } from "./memory.ts";
import { activePreferences, prefNumber, emailParts, ctaOf, sprintoIndex, GENERIC_OPENING, type Pref } from "./learning.ts";

export function knowledgeBase(): string {
  try {
    return readFileSync(path.join(ROOT, "knowledge", "sprinto-product.md"), "utf8");
  } catch {
    return "- Sprinto is compliance automation software.";
  }
}
export function kbFacts(): string[] {
  return knowledgeBase().split("\n").filter((l) => /^\s*-\s+/.test(l)).map((l) => l.replace(/^\s*-\s+/, "").trim());
}

export type LintIssue = { code: string; severity: "warn" | "error"; message: string };

const GREETING = /^\s*(hi|hello|hey|dear|good (morning|afternoon|evening))\b[^\n]*\n/i;
// Source tags the model copies from the research notes: "(G2)", "(Indeed)", "[82]", "(evidence #82)", "(source: …)".
const SOURCE_TAG = /\s*(\((?:g2|indeed|wellfound|linkedin|glassdoor|greenhouse|lever|ashby|crunchbase|techcrunch|google news|website|job board|source[^)]*|via [^)]*|evidence[^)]*|#?\d{1,4})\)|\[(?:#?\d{1,4}|evidence[^\]]*|source[^\]]*)\])/i;

/** Deterministic clean-up of a model-written email: drop research source tags, make sure it opens with a greeting. */
export function tidyEmail(body: string, firstName: string | null | undefined): string {
  let b = body.replace(new RegExp(SOURCE_TAG.source, "gi"), "").replace(/[ \t]+([.,;:!?])/g, "$1").replace(/[ \t]{2,}/g, " ");
  if (!GREETING.test(b)) b = `Hi ${firstName || "there"},\n\n${b.replace(/^\s+/, "")}`;
  return b;
}

/** Checks every draft against the Growth Lead's known corrections and the no-fabrication rule. */
export function lintEmail(subject: string, body: string, ctx: { companyName: string; evidenceText: string; prefs: Pref[]; kind: string }): LintIssue[] {
  const cfg = getSettings().outreach;
  const issues: LintIssue[] = [];
  const { sentences, core } = emailParts(body);
  const first = sentences[0] || "";
  if (ctx.kind === "initial") {
    const companyTok = ctx.companyName.toLowerCase().split(/\s+/)[0];
    const anchors = (ctx.evidenceText.toLowerCase().match(/\b[a-z][a-z0-9-]{5,}\b/g) || []).filter((w) => !["security", "compliance", "enterprise", "company", "software", "platform"].includes(w));
    if (GENERIC_OPENING.test(first)) issues.push({ code: "generic_opening", severity: "error", message: `Generic opening: “${first}”` });
    else if (!first.toLowerCase().includes(companyTok) && !anchors.some((a) => first.toLowerCase().includes(a))) issues.push({ code: "generic_opening", severity: "warn", message: "Opening doesn't reference anything specific to the company." });
    const pitchAt = prefNumber(ctx.prefs, "pitch:later") ?? cfg.pitchNotBeforeSentence;
    const si = sprintoIndex(sentences);
    if (si >= 0 && si + 1 < pitchAt) issues.push({ code: "early_pitch", severity: "error", message: `Sprinto is pitched in sentence ${si + 1}; keep it to sentence ${pitchAt} or later.` });
  }
  const cta = ctaOf(sentences);
  const maxCta = Math.min(cfg.maxCtaWords, prefNumber(ctx.prefs, "cta:max_words") ?? 99);
  if (cta && wordCount(cta) > maxCta) issues.push({ code: "long_cta", severity: "error", message: `Call to action is ${wordCount(cta)} words (limit ${maxCta}): “${cta}”` });
  const maxWords = Math.min(cfg.maxWords, prefNumber(ctx.prefs, "length:max_words") ?? 999);
  if (wordCount(core) > maxWords) issues.push({ code: "too_long", severity: "warn", message: `Body is ${wordCount(core)} words (target ≤ ${maxWords}).` });
  for (const p of ctx.prefs.filter((p) => p.key.startsWith("avoid:"))) {
    const phrase = (p.value?.text || p.key.slice(6)).toLowerCase();
    if (phrase && body.toLowerCase().includes(phrase)) issues.push({ code: "avoided_phrase", severity: "error", message: `Uses “${phrase}”, which you've removed before.` });
  }
  // Figures and percentages must come from evidence or the knowledge base.
  const allowed = (ctx.evidenceText + "\n" + knowledgeBase()).toLowerCase();
  for (const m of body.match(/\b\d[\d,.]*\s?(%|x\b|percent|hours?|days?|weeks?|months?|customers?|companies)/gi) || []) {
    if (!allowed.includes(m.toLowerCase().trim())) issues.push({ code: "unsupported_claim", severity: "error", message: `“${m}” isn't backed by research or the Sprinto knowledge base.` });
  }
  if (["initial", "followup"].includes(ctx.kind) && !GREETING.test(body)) issues.push({ code: "no_greeting", severity: "error", message: "No greeting: start with “Hi <first name>,”." });
  const tag = body.match(SOURCE_TAG);
  if (tag) issues.push({ code: "source_tag", severity: "error", message: `Research source tag left in the email: “${tag[0].trim()}”.` });
  if (!subject.trim() && ctx.kind === "initial") issues.push({ code: "no_subject", severity: "error", message: "Subject is empty." });
  return issues;
}

function evidenceForPrompt(cc: NonNullable<ReturnType<typeof companyContext>>) {
  return cc.evidence
    .filter((e: any) => e.verification === "verified" && e.strength !== "weak")
    .slice(0, 10)
    .map((e: any) => ({ id: e.id, signal: e.signal, source: e.source_type, quote: e.quote, why: e.reason, url: e.url }));
}

function signature() {
  return `Best,\n${getSettings().growthLeadName}\nSprinto`;
}

/** Rule-based draft used when Groq isn't configured: still specific, never invents facts. */
function templateDraft(cc: NonNullable<ReturnType<typeof companyContext>>, prefs: Pref[]) {
  const c = cc.company;
  const first = cc.primary?.first_name || "there";
  const ev = evidenceForPrompt(cc);
  const job = ev.find((e) => e.signal === "hiring" && e.source !== "website");
  const inProgress = ev.find((e) => e.signal === "compliance" && /working towards|in progress|preparing|pursuing|undergoing/i.test(e.quote));
  const certified = ev.find((e) => e.signal === "compliance" && /SOC ?2|ISO ?27001/i.test(e.quote));
  const ent = ev.find((e) => e.signal === "enterprise");
  // A job description that asks for SOC 2 / ISO work is the most specific hook we can have.
  const reqJob = ev.find((e) => e.signal === "compliance" && e.source !== "website" && /"([^"]+)" job/.test(e.why || ""));
  const reqTitle = reqJob?.why.match(/"([^"]+)" job/)?.[1];
  const reqFramework = reqJob?.quote.match(/SOC ?2|ISO ?27001|HIPAA|GDPR|PCI/i)?.[0];
  let opening: string;
  let bridge: string;
  let subject: string;
  if (reqJob && reqTitle) {
    opening = `Saw that ${c.name}'s ${reqTitle} opening asks for ${reqFramework ? `ownership of ${reqFramework.replace(/SOC ?2/i, "SOC 2")} requirements` : "compliance work"}.`;
    bridge = "Once that's part of an engineering role, evidence collection and audit prep usually start eating into roadmap time.";
    subject = `${c.name}'s ${reqFramework ? reqFramework.replace(/SOC ?2/i, "SOC 2") : "compliance"} work`;
  } else if (job) {
    opening = `Saw that ${c.name} is hiring for a ${job.quote.replace(/\s*\(.*\)$/, "")} role.`;
    bridge = "That's usually the point where security reviews from larger customers start landing on someone's desk.";
    subject = `${c.name}'s ${/compliance|GRC/i.test(job.quote) ? "compliance" : "security"} hire`;
  } else if (inProgress) {
    opening = `Noticed ${c.name} mentions: “${inProgress.quote.slice(0, 110)}”.`;
    bridge = "Getting through an audit while shipping product tends to pull engineers away from the roadmap.";
    subject = `${c.name} and the audit`;
  } else if (certified) {
    opening = `Saw ${c.name} references ${certified.quote.match(/SOC ?2[^,.;]*|ISO ?27001/i)?.[0] || "its certifications"} publicly.`;
    bridge = "Keeping that current between audits, and adding new frameworks as customers ask, is where the hours go.";
    subject = `${c.name}'s compliance program`;
  } else if (ent) {
    opening = `Noticed ${c.name} is leaning into enterprise (“${ent.quote.slice(0, 80)}”).`;
    bridge = "Enterprise buyers tend to follow that with security questionnaires and certification requests.";
    subject = `${c.name} and enterprise deals`;
  } else {
    opening = `Congrats on ${c.name}'s ${c.funding_stage || "recent round"}.`;
    bridge = "Growth at this stage usually brings bigger customers, and with them security and compliance asks.";
    subject = `${c.name}'s next stage`;
  }
  const pitch = "Sprinto is compliance automation software that helps SaaS teams get certified for SOC 2 and ISO 27001 and stay GDPR compliant.";
  const maxCta = prefNumber(prefs, "cta:max_words") ?? 10;
  const cta = maxCta >= 7 ? "Open to a 30-minute call next week?" : "Worth a quick call?";
  const signoff = prefs.find((p) => p.key === "signoff")?.value?.text || signature();
  return { subject, body: `Hi ${first},\n\n${opening} ${bridge}\n\n${pitch}\n\n${cta}\n\n${signoff}`, rationale: `Template draft (Groq not configured). Opening built from ${reqJob && reqTitle ? `the ${reqTitle} job description (${reqJob.url})` : job ? "a hiring signal" : inProgress ? "an in-progress certification" : certified ? "a stated certification" : ent ? "enterprise positioning" : "the funding round"}.` };
}

const DraftSchema = z.object({
  subject: z.string(),
  body: z.string().describe("Full email: greeting line, body, sign-off"),
  opening_evidence_id: z.number().int().nullable(),
  why_this_angle: z.string(),
});

async function llmDraft(cc: NonNullable<ReturnType<typeof companyContext>>, prefs: Pref[]) {
  const c = cc.company;
  // Retrieve: past corrections for situations like this one (nothing if none clears the floor).
  const corrections = retrieveCorrections(situationFor({ company_id: c.id, contact_id: cc.primary?.id ?? null, kind: "initial" }), { excludeCompanyId: c.id });
  const examples = all<any>("SELECT subject, body FROM approved_examples WHERE kind='initial' AND was_edited=0 ORDER BY id DESC LIMIT 2");
  const cfg = getSettings().outreach;
  const r = await structured({
    agent: "outreach_agent",
    effort: "high",
    system: [
      "You write first-touch cold emails for Sprinto's Growth Lead. The goal is to start a conversation, not to pitch.",
      "Structure: a specific opening built on one verified observation about the company; a natural line on the challenge that observation usually brings; a short, contextual connection to Sprinto; one concise call to action; sign-off.",
      `Hard rules: ≤ ${cfg.maxWords} words in the body. Never claim anything about Sprinto that is not in the knowledge base. Never state facts about the prospect that are not in the evidence. No figures or percentages unless quoted from evidence. Professional but natural, plain words, no buzzwords.`,
      "Format: open with “Hi <first name>,” on its own line. Never write source names, citations or evidence ids such as (G2), (Indeed) or [82] in the email: the evidence list is for you only.",
      "Follow every preference below exactly; they come from the Growth Lead's own edits.",
      `\nSPRINTO KNOWLEDGE BASE (the only product facts you may use):\n${knowledgeBase()}`,
    ].join("\n"),
    prompt: [
      `PREFERENCES:\n${prefs.map((p) => `- ${p.rule}`).join("\n") || "- (none yet)"}`,
      corrections.length ? `\n${correctionsForPrompt(corrections)}` : "",
      examples.length ? `\nEMAILS SHE APPROVED UNCHANGED (match this voice):\n${examples.map((e) => `Subject: ${e.subject}\n${e.body}`).join("\n---\n")}` : "",
      `\nCOMPANY: ${c.name} (${c.domain}) — ${c.funding_stage || "stage unknown"} ${c.funding_amount || ""}. ${c.description || ""}`,
      `WHY QUALIFIED: ${c.icp_summary || ""}`,
      `VERIFIED EVIDENCE:\n${evidenceForPrompt(cc).map((e) => `[${e.id}] (${e.signal}, ${e.source}) “${e.quote}” — ${e.why}`).join("\n")}`,
      cc.primary?.full_name
        ? `RECIPIENT: ${cc.primary?.full_name} — ${cc.primary?.title} (${cc.primary?.role_label}). Address them by first name.`
        : "RECIPIENT: not found yet (it will be the security, compliance or engineering lead). Open with “Hi there,”; the name is filled in later.",
      `SIGN OFF AS: ${prefs.find((p) => p.key === "signoff")?.value?.text || signature()}`,
    ].join("\n"),
    schema: DraftSchema,
  });
  return { subject: r.subject, body: r.body, rationale: `${r.why_this_angle}${r.opening_evidence_id ? ` (opening uses evidence #${r.opening_evidence_id})` : ""}${corrections.length ? ` Applied ${corrections.length} past correction(s) from similar situations.` : ""}`, corrections: corrections.map((x) => ({ edit_id: x.edit_id, score: x.score })) };
}

export function createDraft(d: { company_id: number; contact_id: number | null; thread_id?: number | null; kind: string; subject: string; body: string; rationale: string; generated_by: string; prefs: Pref[]; meeting_id?: number | null; meta?: any }) {
  const cc = companyContext(d.company_id)!;
  const lint = lintEmail(d.subject, d.body, { companyName: cc.company.name, evidenceText: cc.evidence.map((e: any) => e.quote).join("\n") + "\n" + (d.meta?.allowedText || ""), prefs: d.prefs, kind: d.kind });
  // A newer draft of the same kind replaces older unsent ones.
  run("UPDATE drafts SET status='superseded' WHERE company_id=? AND kind=? AND status='pending_approval' AND (thread_id IS ? OR CAST(? AS INTEGER) IS NULL)", [d.company_id, d.kind, d.thread_id ?? null, d.thread_id ?? null]);
  return insert("drafts", {
    company_id: d.company_id, contact_id: d.contact_id, thread_id: d.thread_id ?? null, kind: d.kind,
    subject_original: d.subject, body_original: d.body, subject: d.subject, body: d.body, status: "pending_approval",
    lint, rationale: d.rationale, preferences_applied: d.prefs.map((p) => ({ id: p.id, rule: p.rule })), generated_by: d.generated_by,
    meeting_id: d.meeting_id ?? null, meta: d.meta ?? null,
  });
}

/** Swap the greeting for one addressed to the person who was found. */
export function readdress(body: string, firstName: string): string {
  const re = /^(\s*)(hi|hello|hey|dear)\b[^,\n]*,/i;
  return re.test(body) ? body.replace(re, `$1Hi ${firstName},`) : `Hi ${firstName},\n\n${body.replace(/^\s+/, "")}`;
}

/**
 * Agent 6's first-touch draft. Normally written once a verified contact exists. With `early`, it is
 * written while the company waits for the Growth Lead's review, before any contact is looked up (no
 * Hunter credit spent): "Hi there," and no recipient, so it can be read and edited but not sent.
 * When the company is qualified and a contact is found, an untouched early draft is rewritten for
 * that person; an edited one keeps the Growth Lead's words and only gets their name in the greeting.
 */
async function draftInitial(ctx: TaskCtx) {
  const id = ctx.companyId!;
  const cc = companyContext(id);
  if (!cc) throw new Permanent("company missing");
  const early = !cc.primary?.email;
  if (early && !ctx.input?.early) throw new Permanent("no verified contact email");
  const already = get<any>("SELECT * FROM drafts WHERE company_id=? AND kind='initial' AND status IN ('pending_approval','approved','sent') ORDER BY id DESC LIMIT 1", [id]);
  if (already) {
    const wasEarly = Boolean(parseJSON<any>(already.meta, {})?.early);
    if (wasEarly && !early && already.status === "pending_approval") {
      const edited = already.body !== already.body_original || (already.subject || "") !== (already.subject_original || "");
      if (edited) {
        const body = readdress(already.body, cc.primary!.first_name || "there");
        const prefs = activePreferences(id);
        const lint = lintEmail(already.subject || "", body, { companyName: cc.company.name, evidenceText: cc.evidence.map((e: any) => e.quote).join("\n"), prefs, kind: "initial" });
        update("drafts", already.id, { body, contact_id: cc.primary!.id, lint, meta: { ...parseJSON<any>(already.meta, {}), early: false, readdressed: true } });
        if (cc.company.status === "contact_identified") setStatus(id, "outreach_pending_approval", "outreach_agent", `Your edited early draft #${already.id} is now addressed to ${cc.primary!.full_name}`);
        return { draftId: already.id, readdressed: true };
      }
      // Untouched: write it again for the person who was found (createDraft supersedes the early one).
    } else if (!ctx.input?.regenerate) return { skipped: "draft already exists" };
  }
  if (early && !["needs_human_review", "contact_unavailable"].includes(cc.company.status)) return { skipped: `early drafts are only for companies awaiting review or a contact (this one is ${cc.company.status})` };
  const prefs = activePreferences(id);
  let draft = null as null | { subject: string; body: string; rationale: string; corrections?: { edit_id: number; score: number }[] };
  let by = "template";
  if (llmEnabled()) {
    try {
      draft = await llmDraft(cc, prefs);
      draft.body = tidyEmail(draft.body, cc.primary?.first_name);
      by = "groq";
      // One self-correction pass if the linter catches a hard rule.
      const issues = lintEmail(draft.subject, draft.body, { companyName: cc.company.name, evidenceText: cc.evidence.map((e: any) => e.quote).join("\n"), prefs, kind: "initial" }).filter((i) => i.severity === "error");
      if (issues.length) {
        const retry = await structured({
          agent: "outreach_agent",
          effort: "medium",
          system: `Fix this cold email so it passes every listed check. Keep everything else. Product facts allowed:\n${knowledgeBase()}`,
          prompt: `Checks failed:\n${issues.map((i) => `- ${i.message}`).join("\n")}\n\nPreferences:\n${prefs.map((p) => `- ${p.rule}`).join("\n")}\n\nSubject: ${draft.subject}\n\n${draft.body}`,
          schema: DraftSchema,
        });
        draft = { ...draft, subject: retry.subject, body: tidyEmail(retry.body, cc.primary?.first_name), rationale: draft.rationale + " (revised once to pass checks)" };
      }
    } catch (e: any) {
      ctx.log(`Groq drafting failed, using template: ${e.message}`, null, "warn");
    }
  }
  if (!draft) draft = templateDraft(cc, prefs);
  const { corrections, ...d } = draft as typeof draft & { corrections?: { edit_id: number; score: number }[] };
  const meta = { ...(corrections?.length ? { corrections } : {}), ...(early ? { early: true } : {}) };
  const draftId = createDraft({ company_id: id, contact_id: early ? null : cc.primary?.id ?? null, kind: "initial", ...d, rationale: early ? `${cc.company.status === "contact_unavailable" ? "Draft with no recipient yet: add the contact's email on the company page to send it. " : "Early draft, written before qualification: the recipient is added when you click Qualify and a contact is found. "}${d.rationale}` : d.rationale, generated_by: by, prefs, meta: Object.keys(meta).length ? meta : undefined });
  if (cc.company.status === "contact_identified") setStatus(id, "outreach_pending_approval", "outreach_agent", `Draft #${draftId} ready for the Growth Lead's approval`);
  return { draftId, by };
}

/** Writes follow-up #n after the earlier emails (Groq, or a template when Groq is unavailable). */
async function writeFollowup(cc: NonNullable<ReturnType<typeof companyContext>>, prefs: Pref[], prev: { body: string }[], n: number): Promise<{ body: string; by: string }> {
  let body = "";
  let by = "template";
  if (llmEnabled()) {
    try {
      const r = await structured({
        agent: "outreach_agent",
        effort: "medium",
        system: `Write follow-up #${n} to an unanswered cold email from Sprinto's Growth Lead. 2–3 sentences, add one new angle drawn from the evidence (not a repeat), one short question. No guilt-tripping ('just bumping', 'did you see my email'). Only product facts from:\n${knowledgeBase()}\n\nPreferences:\n${prefs.map((p) => `- ${p.rule}`).join("\n")}`,
        prompt: `Earlier emails:\n${prev.map((m) => m.body).join("\n---\n")}\n\nEvidence:\n${evidenceForPrompt(cc).map((e) => `- (${e.signal}) “${e.quote}”`).join("\n")}\n\nRecipient first name: ${cc.primary?.first_name}. Sign off: ${signature()}`,
        schema: z.object({ body: z.string() }),
      });
      body = tidyEmail(r.body, cc.primary?.first_name);
      by = "groq";
    } catch {
      body = "";
    }
  }
  if (!body) {
    const ev = evidenceForPrompt(cc).find((e) => e.signal === "enterprise" || e.signal === "compliance");
    body = `Hi ${cc.primary?.first_name || "there"},\n\n${ev ? `One more thought: with ${cc.company.name} ${ev.signal === "enterprise" ? "selling to larger customers" : "working on compliance"}, the security review stage tends to slow deals down.` : `Following up on my note about compliance at ${cc.company.name}.`} Would a short call help?\n\n${signature()}`;
  }
  return { body, by };
}

const sameText = (a: string | null | undefined, b: string | null | undefined) => (a || "").replace(/\s+/g, " ").trim() === (b || "").replace(/\s+/g, " ").trim();

export type FollowupPreview = { basis: { subject: string; body: string }; at: string; items: { n: number; subject: string; body: string; by: string; after: string }[] };

/**
 * Preview of follow-ups 1..max for an intro draft, written exactly as the real ones would be, and
 * saved on the draft. When the intro goes out unchanged and gets no reply, the real follow-up uses this text.
 */
export async function previewFollowups(draftId: number, opts: { refresh?: boolean; cachedOnly?: boolean } = {}): Promise<(FollowupPreview & { stale: boolean }) | { paused: true; items: [] }> {
  const d = get<any>("SELECT * FROM drafts WHERE id=?", [draftId]);
  if (!d || d.kind !== "initial") throw new Error("Follow-up previews are only for intro emails.");
  const meta = parseJSON<any>(d.meta, {});
  const cached: FollowupPreview | undefined = meta.followupPreview;
  const stale = Boolean(cached) && !(sameText(cached!.basis.body, d.body) && sameText(cached!.basis.subject, d.subject));
  if (cached && !opts.refresh) return { ...cached, stale };
  if (opts.cachedOnly && !opts.refresh) return { paused: true, items: [] };
  const cc = companyContext(d.company_id)!;
  const prefs = activePreferences(d.company_id);
  const s = getSettings().followups;
  const prev: { body: string }[] = [{ body: d.body }];
  const items: FollowupPreview["items"] = [];
  for (let n = 1; n <= s.maxFollowups; n++) {
    const w = await writeFollowup(cc, prefs, prev, n);
    const days = s.intervalsBusinessDays[Math.min(n - 1, s.intervalsBusinessDays.length - 1)];
    items.push({ n, subject: `Re: ${d.subject}`, body: w.body, by: w.by, after: `${days} business days after ${n === 1 ? "the intro email" : `follow-up ${n - 1}`}, if there's no reply` });
    prev.push({ body: w.body });
  }
  const preview: FollowupPreview = { basis: { subject: d.subject, body: d.body }, at: new Date().toISOString(), items };
  update("drafts", draftId, { meta: { ...meta, followupPreview: preview } });
  return { ...preview, stale: false };
}

/** Short follow-up on an unanswered thread. */
export async function draftFollowup(threadId: number, n: number): Promise<number> {
  const t = get<any>("SELECT * FROM threads WHERE id=?", [threadId]);
  const cc = companyContext(t.company_id)!;
  const prefs = activePreferences(t.company_id);
  const prev = all<any>("SELECT body, subject FROM messages WHERE thread_id=? AND direction='out' ORDER BY id", [threadId]);
  const subject = `Re: ${t.subject}`;
  // Use the previewed text when every earlier email went out exactly as previewed.
  const intro = get<any>("SELECT meta FROM drafts WHERE thread_id=? AND kind='initial' AND status='sent' ORDER BY id LIMIT 1", [threadId]);
  const pv: FollowupPreview | undefined = intro ? parseJSON<any>(intro.meta, {}).followupPreview : undefined;
  const chain = pv ? [pv.basis.body, ...pv.items.map((i) => i.body)] : [];
  const item = pv?.items.find((i) => i.n === n);
  let body: string;
  let by: string;
  let fromPreview = false;
  if (item && prev.length === n && prev.every((m, i) => sameText(m.body, chain[i]))) {
    body = cc.primary?.first_name ? readdress(item.body, cc.primary.first_name) : item.body;
    by = item.by;
    fromPreview = true;
  } else ({ body, by } = await writeFollowup(cc, prefs, prev, n));
  // The booking link goes in only if the prospect's latest reply showed interest.
  const interest = threadInterest(threadId);
  const withLink = withBookingLink(body, interest);
  const linkNote = withLink !== body ? " · booking link added (prospect is interested)" : interest ? ` · no booking link (latest reply: ${interest.replace("_", " ")})` : " · no booking link (no reply yet)";
  return createDraft({ company_id: t.company_id, contact_id: t.contact_id, thread_id: threadId, kind: "followup", subject, body: withLink, rationale: (fromPreview ? `Follow-up ${n} after no reply (the text you previewed)` : `Follow-up ${n} after no reply`) + linkNote, generated_by: by, prefs, meta: { followupNumber: n, fromPreview, allowedText: bookingLink() || "" } });
}

registerAgent("outreach_agent", draftInitial);

// A company dropped before any email went out takes its unsent early draft with it.
onStatusChange((companyId, _from, to) => {
  if (to === "not_a_fit") run("UPDATE drafts SET status='superseded', error='Company marked not a fit' WHERE company_id=? AND kind='initial' AND status='pending_approval' AND contact_id IS NULL", [companyId]);
});
