// Agent 3 — ICP Qualification. Scores a company on the course rubric (MU-AIAS Session 2):
// six signals worth 100 points, 70+ qualifies, 40–69 goes to the Growth Lead, under 40 drops
// before any contact discovery. Evidence Map short-circuit: a company that already holds a
// certification Sprinto would sell it is disqualified. Every point traces to quoted evidence.
import { update } from "../db.ts";
import { getSettings } from "../config.ts";
import { registerAgent, Permanent, type TaskCtx } from "../orchestrator.ts";
import { setStatus, statusBeforeReview } from "../status.ts";
import { companyContext } from "./memory.ts";
import { existingCustomer, customerReason } from "../guardrails.ts";
import { STRENGTH_POINTS, ENTERPRISE_JOB, type Strength } from "./signals.ts";

export const COURSE_SIGNALS = [
  { key: "enterprise_pressure", label: "Enterprise buyer pressure" },
  { key: "compliance_intent", label: "Active compliance intent" },
  { key: "growth_momentum", label: "Growth momentum" },
  { key: "certification_gap", label: "Certification gap" },
  { key: "security_buyers", label: "Security-sensitive buyers" },
  { key: "cloud_native", label: "Cloud-native stack" },
] as const;
export type CourseSignal = (typeof COURSE_SIGNALS)[number]["key"];
const LEVEL = ["none", "weak", "moderate", "strong"] as const;

// A finished certification on the company's own site ("We are SOC 2 Type II certified").
// "Working towards SOC 2" is the opposite: active intent, the best moment to call.
export const IN_PROGRESS = /\b(working towards?|in the process of|pursuing|preparing for|currently undergoing|in progress|on track (for|to)|plan(ning)? to (get|achieve|obtain)|road ?map)\b/i;
export function certificationClaim(quote: string, certs: string[]): string | null {
  if (IN_PROGRESS.test(quote)) return null;
  for (const c of certs) {
    const name = /^ISO\s*\d/i.test(c) ? c.replace(/^ISO\s*/i, "ISO(?:\\/IEC)? ?") : c.replace(/\s+/g, " ?");
    const n = `\\b${name}\\b(?: Type (?:I{1,2}|1|2)\\b)?`;
    const re = new RegExp(
      `(?:${n}.{0,40}\\b(certified|certification|compliant|attested|attestation|report available|audited)\\b)|(?:\\b(certified|achieved|completed|obtained|maintain(s|ed)?|holds?|passed)\\b.{0,40}${n})|(?:\\b(we are|we're|is)\\s+${n})`,
      "i",
    );
    if (re.test(quote)) return c;
    // A badge: the certification name on its own ("SOC 2 Type II", "ISO 27001"), or with its type.
    // The Evidence Map counts any named certification string on the company's own site.
    const badge = new RegExp(`^\\W*${n}\\W*$`, "i");
    if (badge.test(quote.trim()) || new RegExp(`\\b${name}\\b Type (I{1,2}|1|2)\\b`, "i").test(quote)) return c;
  }
  return null;
}

/** Which course signal a stored evidence item supports (the stored signal is the research category). */
export function courseSignalOf(e: { signal: string; quote: string; title?: string | null; reason?: string | null; url?: string | null }): CourseSignal | null {
  const q = `${e.title || ""} ${e.quote}`;
  // Privacy, cookie and terms pages are legal boilerplate: never evidence of intent or pressure.
  if (e.signal === "compliance" && /privacy|cookie|terms|legal\/(?!security)/i.test(e.url || "")) return null;
  switch (e.signal) {
    case "enterprise":
      return "enterprise_pressure";
    case "cloud":
      return "cloud_native";
    case "security":
      return "security_buyers";
    case "hiring":
      if (ENTERPRISE_JOB.test(q)) return "enterprise_pressure";
      if (/\b(compliance|GRC|governance|privacy|audit|risk)\b/i.test(q)) return "compliance_intent";
      return "security_buyers";
    case "compliance":
      if (/\b(security questionnaires?|vendor (security )?reviews?|due diligence)\b/i.test(q)) return "enterprise_pressure";
      if (/\b(HIPAA|PCI[- ]?DSS|FedRAMP|DORA|NIS ?2)\b/i.test(q) && !IN_PROGRESS.test(q)) return "security_buyers";
      return "compliance_intent";
    default:
      return null;
  }
}

export type SignalScore = {
  signal: CourseSignal; label: string; weight: number; points: number; level: (typeof LEVEL)[number];
  evidence_ids: number[]; evidence: { quote: string; url: string | null; source_type: string; strength: string; verification: string }[];
  verified: number; inferred: number; basis: string;
};
export type Facts = {
  fundingStage?: string | null; fundingDate?: string | null; openRoles?: number | null; websiteOk: boolean; jobSourcesOk: number; websiteParked?: string | null; evidenceCount?: number;
};

function levelFromEvidence(items: any[]): { level: number; best: any } {
  let best = 0;
  let bestItem: any = null;
  for (const e of items) {
    const p = STRENGTH_POINTS[e.strength as Strength] * (e.verification === "verified" ? 1 : 0.5);
    if (p > best) { best = p; bestItem = e; }
  }
  // A second, independent strong/moderate source corroborates and lifts the level by half a step.
  const others = new Set(items.filter((e) => e !== bestItem && e.verification === "verified" && e.strength !== "weak").map((e) => e.source_type));
  if (bestItem) others.delete(bestItem.source_type);
  return { level: Math.min(3, best + (others.size && best >= 2 ? 0.5 : 0)), best: bestItem };
}

const monthsSince = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? (Date.now() - t) / (30.44 * 86400000) : null;
};

export function scoreSignals(evidence: any[], facts: Facts): { scores: SignalScore[]; certified: { cert: string; item: any } | null } {
  const cfg = getSettings().icp;
  const certs: string[] = cfg.disqualifyCertifications || [];
  let certified: { cert: string; item: any } | null = null;
  const pool: Record<string, any[]> = {};
  for (const e of evidence) {
    // Only the company's own verified words count as a certification claim.
    if (e.signal === "compliance" && e.verification === "verified" && ["website", "web_search"].includes(e.source_type) && !/privacy|terms/i.test(e.url || "")) {
      const c = certificationClaim(e.quote, certs);
      if (c) { certified ||= { cert: c, item: e }; continue; }
    }
    const k = courseSignalOf(e);
    if (k) (pool[k] ||= []).push(e);
  }
  const scores = COURSE_SIGNALS.map(({ key, label }) => {
    const weight = Number(cfg.weights?.[key] ?? 0);
    const items = pool[key] || [];
    let { level, best } = levelFromEvidence(items);
    let basis = best ? `“${best.quote.length > 110 ? best.quote.slice(0, 107) + "…" : best.quote}” (${best.source_type})` : "no evidence found";
    if (key === "growth_momentum") {
      const m = monthsSince(facts.fundingDate);
      const parts: string[] = [];
      let l = 0;
      if (m != null && m <= 18) { l = 3; parts.push(`funded ${Math.max(0, Math.round(m))} month(s) ago`); }
      else if (facts.fundingStage && /series [abc]/i.test(facts.fundingStage)) { l = 2; parts.push(`${facts.fundingStage}${m != null ? `, ${Math.round(m)} months ago` : ""}`); }
      const roles = facts.openRoles ?? 0;
      if (roles >= 5) { l = 3; parts.push(`${roles} open roles`); }
      else if (roles >= 2) { l = Math.max(l, 2); parts.push(`${roles} open roles`); }
      else if (roles === 1) { l = Math.max(l, 1); parts.push("1 open role"); }
      level = Math.max(level, l);
      basis = parts.join("; ") || (best ? basis : "no funding date or open roles found");
    }
    if (key === "certification_gap") {
      if (certified) { level = 0; basis = `already ${certified.cert} certified`; }
      else if (facts.websiteOk) { level = 3; basis = `no ${certs.join(" / ")} certification claimed on the pages read`; }
      else { level = 3; basis = "website unreadable: treated as not certified, flagged"; }
    }
    const points = Math.round((weight * Math.min(3, level)) / 3 * 10) / 10;
    return {
      signal: key, label, weight, points, level: LEVEL[Math.min(3, Math.floor(level))],
      evidence_ids: items.map((e) => e.id).filter((x) => x != null),
      evidence: [...items].sort((a, b) => STRENGTH_POINTS[b.strength as Strength] - STRENGTH_POINTS[a.strength as Strength]).slice(0, 3).map((e) => ({ quote: e.quote, url: e.url ?? null, source_type: e.source_type, strength: e.strength, verification: e.verification })),
      verified: items.filter((e) => e.verification === "verified").length, inferred: items.filter((e) => e.verification === "inferred").length, basis,
    } as SignalScore;
  });
  return { scores, certified };
}

export function decide(r: ReturnType<typeof scoreSignals>, facts: Facts) {
  const cfg = getSettings().icp;
  const total = Math.round(r.scores.reduce((s, x) => s + x.points, 0));
  const reasons: string[] = [];
  const flags: string[] = [];
  let decision: "icp_fit" | "needs_review" | "not_fit";
  if (r.certified && cfg.disqualifyIfCertified) {
    decision = "not_fit";
    reasons.push(`Already ${r.certified.cert} certified (“${r.certified.item.quote.slice(0, 140)}”), so the certification Sprinto sells is done. Evidence Map short-circuit: disqualified.`);
  } else if (total >= cfg.qualifyAt) {
    decision = "icp_fit";
    reasons.push(`Scores ${total}/100, at or above the ${cfg.qualifyAt}-point bar.`);
  } else if (total >= cfg.reviewAt) {
    decision = "needs_review";
    reasons.push(`Scores ${total}/100: between ${cfg.reviewAt} and ${cfg.qualifyAt}, so it goes to the Growth Lead for a spot-check or a second crawl.`);
  } else {
    decision = "not_fit";
    reasons.push(`Scores ${total}/100, under ${cfg.reviewAt}: dropped before spending anything on contact discovery.`);
  }
  if (facts.websiteParked) {
    // The stored domain is parked or for sale: nothing here describes the company, so a person must confirm the site.
    decision = "needs_review";
    reasons.unshift(`The stored website is a parked domain (${facts.websiteParked}), so this score isn't about the company. Confirm its real website and research again.`);
  } else if (!facts.websiteOk) {
    flags.push("The website could not be read, so certification status is unknown (treated as not certified).");
    if (decision === "icp_fit") { decision = "needs_review"; reasons.push("Held for review because the website could not be read."); }
    // A low score here reflects missing data, not a weak company: never drop it on that basis.
    else if (decision === "not_fit" && !r.certified) { decision = "needs_review"; reasons.unshift("The website could not be read, so this low score reflects missing data rather than the company. Research again or check it by hand."); }
  } else if (facts.evidenceCount === 0 && decision === "not_fit" && !r.certified) {
    decision = "needs_review";
    reasons.unshift("No evidence was found for any signal, so there's nothing to judge the company on. Research again or check it by hand.");
  }
  if (!facts.fundingStage) flags.push("Funding stage unknown: qualified at lower confidence.");
  if (facts.jobSourcesOk === 0) flags.push("No job board could be read, so hiring and growth may be under-counted.");
  return { decision, total, reasons: [...reasons, ...flags], flags };
}

export function explain(company: any, r: ReturnType<typeof scoreSignals>, d: ReturnType<typeof decide>): string {
  const parts: string[] = [];
  const stage = company.funding_stage ? `a ${company.funding_stage}` : "a";
  parts.push(`${company.name} is ${stage} ${company.category || "software"} company.`);
  for (const s of r.scores) parts.push(`${s.label} ${s.points}/${s.weight}: ${s.basis}.`);
  parts.push(d.decision === "icp_fit" ? "Verdict: ICP fit." : d.decision === "needs_review" ? "Verdict: needs the Growth Lead's review." : "Verdict: not a fit right now.");
  parts.push(d.reasons.join(" "));
  return parts.join(" ");
}

const JOB_SOURCES = ["greenhouse", "lever", "ashby", "wellfound", "indeed", "indeed_search", "wellfound_search"];

/** Facts the rubric needs beyond evidence: funding date, stage, open roles, coverage. */
export function factsFor(cc: NonNullable<ReturnType<typeof companyContext>>): Facts {
  const jobChecks = cc.checks.filter((c: any) => JOB_SOURCES.includes(c.source) && c.status === "ok");
  const funding = cc.sources.find((s: any) => s.published_at && /rais|fund|series|seed|round|invest/i.test(`${s.title} ${s.snippet}`));
  return {
    fundingStage: cc.company.funding_stage,
    fundingDate: funding?.published_at ?? null,
    openRoles: jobChecks.reduce((n: number, c: any) => n + (Number(c.items) || 0), 0),
    websiteOk: cc.checks.some((c: any) => c.source === "website" && c.status === "ok"),
    websiteParked: (cc.checks.find((c: any) => c.source === "website" && c.status === "parked")?.detail ?? "").replace(/^Parked domain: /, "").replace(/\. This is not the company's site.*$/, "") || null,
    jobSourcesOk: jobChecks.length,
    evidenceCount: cc.evidence.length,
  };
}

const PRE_OUTREACH = new Set(["discovered", "researching", "icp_qualified", "contact_identified", "contact_unavailable", "not_a_fit"]);

async function qualify(ctx: TaskCtx) {
  const id = ctx.companyId!;
  const cc = companyContext(id);
  if (!cc) throw new Permanent("company missing");
  const customer = existingCustomer(cc.company.domain);
  if (customer) {
    update("companies", id, { icp_decision: "not_fit", icp_summary: customerReason(customer) });
    setStatus(id, "not_a_fit", "qualification_agent", customerReason(customer));
    return { decision: "not_fit", existingCustomer: customer };
  }
  const facts = factsFor(cc);
  const r = scoreSignals(cc.evidence, facts);
  const d = decide(r, facts);
  const summary = explain(cc.company, r, d);
  const icp = getSettings().icp;
  const stage2 = { model: "course-100", scores: r.scores, total: d.total, decision: d.decision, reasons: d.reasons, flags: d.flags, certified: r.certified ? { cert: r.certified.cert, quote: r.certified.item.quote, url: r.certified.item.url } : null, coverage: facts, rubric: { qualifyAt: icp.qualifyAt, reviewAt: icp.reviewAt, weights: icp.weights }, evaluated_at: new Date().toISOString() };
  update("companies", id, { stage2, icp_score: d.total, icp_decision: d.decision, icp_summary: summary });

  const cur = cc.company.status;
  if (d.decision === "icp_fit") {
    if (cur === "researching" || cur === "not_a_fit" || cur === "needs_human_review") setStatus(id, "icp_qualified", "qualification_agent", d.reasons.join(" "));
    ctx.enqueue({ agent: "contact_agent", companyId: id, key: `contact:${id}:${stage2.evaluated_at}` });
  } else if (d.decision === "needs_review") {
    setStatus(id, "needs_human_review", "qualification_agent", d.reasons.join(" "));
    // An intro draft to read while deciding (no contact lookup, so no Hunter credit).
    ctx.enqueue({ agent: "outreach_agent", companyId: id, input: { early: true }, key: `outreach:early:${id}:${stage2.evaluated_at}` });
  } else if (PRE_OUTREACH.has(cur) || (cur === "needs_human_review" && PRE_OUTREACH.has(statusBeforeReview(id) ?? "researching"))) {
    // Dropped before any email went out (also on a rescore). Companies already in conversation keep their status.
    setStatus(id, "not_a_fit", "qualification_agent", d.reasons.join(" "));
  }
  ctx.log(`${cc.company.name}: ${d.decision} (${d.total}/100)`, { scores: r.scores.map((s) => `${s.signal}:${s.points}/${s.weight}`) });
  return { decision: d.decision, total: d.total };
}

registerAgent("qualification_agent", qualify);
