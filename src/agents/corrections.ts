// The feedback loop's Capture → Store → Retrieve → Apply (MU-AIAS Session 3).
// A correction is never a bare diff: it is what the system wrote, what the Growth Lead sent,
// and the situation (company, stage, segment, contact role, the evidence the email opened on),
// kept together in one record. When drafting, the most relevant past corrections for this
// situation are retrieved (segment-aware, keyword-matched, recency-weighted, top 5, with a score
// floor below which nothing is passed) and handed to the drafting prompt as examples.
import { all, get } from "../db.ts";
import { getSettings } from "../config.ts";
import { editRatio } from "../util/text.ts";
import { emailParts, ctaOf } from "./learning.ts";

export type Situation = { company: string; domain: string; stage: string | null; segment: string | null; role: string | null; trigger: string | null; triggerQuote: string | null; kind: string; text: string };
export type Parts = { hook: boolean; body: boolean; cta: boolean; subject: boolean };

/** Which parts of the email the human changed: the hook (first sentence), the CTA, or the body between. */
export function changedParts(before: { subject: string | null; body: string }, after: { subject: string | null; body: string }): Parts {
  const b = emailParts(before.body);
  const a = emailParts(after.body);
  const changed = (x: string, y: string) => editRatio(x || "", y || "") > 0.15;
  const bodyOf = (p: ReturnType<typeof emailParts>) => p.sentences.slice(1).filter((s) => s !== ctaOf(p.sentences)).join(" ");
  return {
    hook: changed(b.sentences[0] || "", a.sentences[0] || ""),
    cta: changed(ctaOf(b.sentences), ctaOf(a.sentences)),
    body: changed(bodyOf(b), bodyOf(a)),
    subject: (before.subject || "").trim() !== (after.subject || "").trim(),
  };
}

/** The situation a draft was written for, captured at the moment of the edit. */
export function situationFor(draft: { company_id: number; contact_id?: number | null; kind: string; rationale?: string | null }): Situation {
  const c = get<any>("SELECT name, domain, funding_stage, category, description, icp_summary FROM companies WHERE id=?", [draft.company_id]) || {};
  const contact = draft.contact_id ? get<any>("SELECT role_label, title FROM contacts WHERE id=?", [draft.contact_id]) : null;
  const evId = Number(/evidence #(\d+)/.exec(draft.rationale || "")?.[1]) || null;
  const ev = evId ? get<any>("SELECT signal, quote FROM evidence WHERE id=?", [evId]) : get<any>("SELECT signal, quote FROM evidence WHERE company_id=? ORDER BY CASE strength WHEN 'strong' THEN 0 WHEN 'moderate' THEN 1 ELSE 2 END LIMIT 1", [draft.company_id]);
  const role = contact?.role_label || contact?.title || null;
  return {
    company: c.name || "", domain: c.domain || "", stage: c.funding_stage || null, segment: segmentOf(c.category, c.description), role,
    trigger: ev?.signal || null, triggerQuote: ev?.quote || null, kind: draft.kind,
    text: [c.funding_stage, c.category, c.description, role, ev?.signal, ev?.quote].filter(Boolean).join(" "),
  };
}

/** A coarse segment for filtering: what the company sells into. */
export function segmentOf(category: string | null | undefined, description: string | null | undefined): string {
  const t = `${category || ""} ${description || ""}`.toLowerCase();
  if (/fintech|payment|bank|lending|insur|financ/.test(t)) return "fintech";
  if (/health|clinic|patient|medical|pharma|hipaa/.test(t)) return "healthtech";
  if (/hr|payroll|recruit|talent|people ops/.test(t)) return "hrtech";
  if (/devtool|developer|api|infrastructure|observability|database|data platform/.test(t)) return "devtools";
  if (/security|identity|cyber/.test(t)) return "security";
  if (/market|sales|crm|customer success|support/.test(t)) return "gtm";
  return "saas";
}

// ---------- retrieval ----------
const STOP = new Set("the a an and or of to for in on at with by from is are was be we our your their it its this that as company companies platform software saas b2b".split(" "));
const tokens = (s: string) => (s.toLowerCase().match(/[a-z0-9][a-z0-9+.-]{1,}/g) || []).filter((w) => !STOP.has(w));

/** Keyword overlap, normalised to 0–1 so it can be combined with the structured match. */
export function keywordScore(query: string, doc: string): number {
  const q = new Set(tokens(query));
  const d = new Set(tokens(doc));
  if (!q.size || !d.size) return 0;
  let hit = 0;
  for (const w of q) if (d.has(w)) hit++;
  return hit / Math.sqrt(q.size * d.size); // cosine on binary vectors
}

/** Same stage / segment / role / trigger, 0–1. Series B ≠ Series C here, unlike a fuzzy embedding. */
export function structuredScore(a: Situation, b: Situation): number {
  const eq = (x: string | null, y: string | null) => (x && y && x.toLowerCase() === y.toLowerCase() ? 1 : 0);
  return 0.35 * eq(a.segment, b.segment) + 0.25 * eq(a.stage, b.stage) + 0.25 * eq(a.role, b.role) + 0.15 * eq(a.trigger, b.trigger);
}

export type Retrieved = { edit_id: number; score: number; situation: Situation; parts: Parts | null; before: string; after: string; why: string[]; at: string };

export function retrieveCorrections(now: Situation, opts: { k?: number; floor?: number; excludeCompanyId?: number } = {}): Retrieved[] {
  const cfg = getSettings().learning;
  const k = opts.k ?? cfg.retrieveTopK;
  const floor = opts.floor ?? cfg.retrievalFloor;
  const halfLife = cfg.recencyHalfLifeDays;
  const rows = all<any>("SELECT id, company_id, before_body, after_body, context, parts, observations, created_at FROM edits WHERE context IS NOT NULL ORDER BY id DESC LIMIT 500");
  const out: Retrieved[] = [];
  for (const r of rows) {
    if (opts.excludeCompanyId && r.company_id === opts.excludeCompanyId) continue;
    let sit: Situation;
    try { sit = JSON.parse(r.context); } catch { continue; }
    if (sit.kind !== now.kind) continue;
    const relevance = 0.6 * structuredScore(now, sit) + 0.4 * keywordScore(now.text, sit.text);
    const ageDays = Math.max(0, (Date.now() - Date.parse(String(r.created_at).replace(" ", "T") + (String(r.created_at).includes("Z") ? "" : "Z"))) / 86400000);
    const recency = Number.isFinite(ageDays) ? Math.pow(0.5, ageDays / halfLife) : 0.5;
    // Recent corrections count more, but an old, highly relevant one still beats a new irrelevant one.
    const score = Math.round(relevance * (0.75 + 0.25 * recency) * 1000) / 1000;
    if (score < floor) continue;
    const obs = (() => { try { return JSON.parse(r.observations || "[]"); } catch { return []; } })();
    out.push({ edit_id: r.id, score, situation: sit, parts: r.parts ? JSON.parse(r.parts) : null, before: r.before_body, after: r.after_body, why: obs.filter((o: any) => o.scope !== "one_off").map((o: any) => o.rule).slice(0, 3), at: r.created_at });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, k);
}

/** The block the drafting prompt receives. Empty when nothing clears the floor. */
export function correctionsForPrompt(items: Retrieved[]): string {
  if (!items.length) return "";
  return [
    "PAST CORRECTIONS FOR SIMILAR SITUATIONS (what the system wrote → what the Growth Lead sent). Learn the pattern; never copy company facts across:",
    ...items.map((r, i) => {
      const s = r.situation;
      const changed = r.parts ? Object.entries(r.parts).filter(([, v]) => v).map(([k]) => k).join(", ") || "minor wording" : "unknown";
      return `#${i + 1} [${[s.stage, s.segment, s.role, s.trigger && `opened on ${s.trigger}`].filter(Boolean).join(" · ")}; relevance ${r.score}; changed: ${changed}]${r.why.length ? `\nWhy: ${r.why.join("; ")}` : ""}\nBEFORE:\n${r.before}\nAFTER:\n${r.after}`;
    }),
  ].join("\n\n");
}
