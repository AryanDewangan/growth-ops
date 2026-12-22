// ICP Scanner. Checks whether companies fit Sprinto's ICP before they enter the pipeline.
// Companies come from Hunter.io Discover (a company database search, free) or from pasted
// websites. For each one it reads Hunter's firmographics (Company Enrichment, 0.2 credit),
// scrapes the website, job boards and G2 with the research agent's gatherer, and scores it:
//   Stage 1  funding stage (Series A–C) and B2B software/SaaS
//   Firmographics  headcount range and company type (from Hunter)
//   Stage 2  security / compliance / enterprise / hiring signals (same rubric as qualification)
// Nothing is guessed: every check says where its value came from, or that it is unknown.
import { existingCustomer, customerReason } from "../guardrails.ts";
import { all, get, insert, run, update, parseJSON } from "../db.ts";
import { getSettings, type Settings } from "../config.ts";
import { registerAgent, startRun, enqueue, log, Permanent, type TaskCtx } from "../orchestrator.ts";
import { hunterEnabled, discover, companyEnrichment, type DiscoverFilters, type Firmographics } from "../integrations/hunter.ts";
import { newsAbout, type FeedItem } from "../integrations/sources.ts";
import { normalizeName, domainOf, truncate } from "../util/text.ts";
import { setStatus } from "../status.ts";
import { gatherEvidence, websiteDetail, type Ev } from "./research.ts";
import { categoryCheck, parseStage, parseAmount } from "./discovery.ts";
import { scoreSignals, decide, explain, type Facts } from "./qualification.ts";
import { upsertCompany, saveEvidence, saveSourceCheck, findExistingCompany } from "./memory.ts";

export type Check = {
  key: "funding_stage" | "b2b_software" | "headcount" | "company_type";
  label: string;
  status: "pass" | "fail" | "unknown";
  value: string | null;
  detail: string;
  source: string | null;     // where the value came from: hunter | news | website | …
  url?: string | null;
};
export type Verdict = "icp_fit" | "needs_review" | "not_fit";

const SOFTWARE_INDUSTRY = /software|internet|information technology|it services|saas|computer and network security|data infrastructure|data security|technology, information/i;

// ---------- the pure part: decide fit from what was found ----------

export function stageCheck(stages: string[], hunterStage: { stage: string; date: string | null } | null, news: { stage: string; url: string; title: string } | null): Check {
  const label = "Funding stage";
  const allowed = stages.join(", ");
  const s = hunterStage?.stage || news?.stage || null;
  if (!s) return { key: "funding_stage", label, status: "unknown", value: null, detail: `No funding round found in Hunter or recent news, so ${allowed} can't be confirmed.`, source: null };
  const source = hunterStage?.stage ? "hunter" : "news";
  const where = source === "hunter" ? `Hunter's funding data${hunterStage!.date ? ` (round dated ${hunterStage!.date})` : ""}` : `news: “${truncate(news!.title, 110)}”`;
  if (s === "Series C+") {
    const ok = stages.includes("Series C");
    return { key: "funding_stage", label, status: ok ? "pass" : "fail", value: s, detail: ok ? `Series C or later per ${where}. Hunter groups C with later rounds, so confirm it is not Series D+.` : `Series C or later per ${where}, outside ${allowed}.`, source, url: news?.url ?? null };
  }
  const ok = stages.includes(s);
  return { key: "funding_stage", label, status: ok ? "pass" : "fail", value: s, detail: ok ? `${s} per ${where}: within ${allowed}.` : `${s} per ${where}: outside ${allowed}.`, source, url: source === "news" ? news!.url : null };
}

export function b2bCheck(siteText: string, coreText: string, firmo: Firmographics | null, pagesRead: number): Check {
  const label = "B2B software / SaaS";
  const hunterText = firmo ? [firmo.industry, firmo.sector, firmo.description, ...(firmo.tags || [])].filter(Boolean).join(". ") : "";
  const softwareIndustry = Boolean(firmo?.industry && SOFTWARE_INDUSTRY.test(`${firmo.industry} ${firmo.sector || ""}`));
  if (!pagesRead && !hunterText) return { key: "b2b_software", label, status: "unknown", value: null, detail: "The website could not be read and Hunter has no company profile.", source: null };
  const cat = categoryCheck(`${siteText}\n${hunterText}`, undefined, `${coreText}\n${firmo?.description || ""}`);
  const pass = cat.pass || (softwareIndustry && cat.negatives.length === 0);
  const ind = firmo?.industry ? `Hunter industry: ${firmo.industry}. ` : "";
  return {
    key: "b2b_software", label, status: pass ? "pass" : "fail", value: firmo?.industry || (pass ? "B2B software" : null),
    detail: pass
      ? `${ind}Indicators: ${cat.positives.join(", ") || "software industry"}.`
      : `${ind}Not clearly B2B software${cat.positives.length ? ` (indicators: ${cat.positives.join(", ")})` : ""}${cat.negatives.length ? `; counter-indicators: ${cat.negatives.join(", ")}` : ""}.`,
    source: pagesRead ? (firmo ? "website + hunter" : "website") : "hunter",
  };
}

export function headcountCheck(firmo: Firmographics | null, min: number, max: number): Check {
  const label = "Headcount";
  if (!firmo || (firmo.employees == null && !firmo.employeesRange)) return { key: "headcount", label, status: "unknown", value: null, detail: firmo ? "Hunter has no employee count for this company." : "No Hunter profile (enrichment off or not found).", source: null };
  const shown = firmo.employeesRange || String(firmo.employees);
  if (firmo.employees == null) return { key: "headcount", label, status: "unknown", value: shown, detail: `Hunter lists "${shown}", which can't be compared with ${min}–${max}.`, source: "hunter" };
  const ok = firmo.employees >= min && firmo.employees <= max;
  return { key: "headcount", label, status: ok ? "pass" : "fail", value: shown, detail: `${shown} employees per Hunter; target ${min}–${max}.`, source: "hunter" };
}

export function companyTypeCheck(firmo: Firmographics | null, excluded: string[]): Check {
  const label = "Company type";
  if (!firmo?.companyType) return { key: "company_type", label, status: "unknown", value: null, detail: "Not known.", source: null };
  const t = firmo.companyType.toLowerCase();
  const bad = excluded.some((x) => x.toLowerCase() === t || (x === "public company" && t === "public"));
  return { key: "company_type", label, status: bad ? "fail" : "pass", value: firmo.companyType, detail: bad ? `${firmo.companyType} is excluded from the ICP.` : `${firmo.companyType} per Hunter.`, source: "hunter" };
}

export function assessFit(input: { name: string; checks: Check[]; evidence: Ev[]; coverage: { websiteOk: boolean; jobSourcesOk: number; websiteParked?: string | null }; fundingDate?: string | null; openRoles?: number }) {
  const stageValue = input.checks.find((c) => c.key === "funding_stage" && c.status === "pass")?.value ?? null;
  const facts: Facts = { ...input.coverage, fundingStage: stageValue, fundingDate: input.fundingDate ?? null, openRoles: input.openRoles ?? 0 };
  const r = scoreSignals(input.evidence as any[], facts);
  const d = decide(r, facts);
  const reasons: string[] = [];
  let verdict: Verdict = d.decision;
  const failed = input.checks.filter((c) => c.status === "fail");
  const unknown = input.checks.filter((c) => c.status === "unknown");
  if (failed.length) {
    verdict = "not_fit";
    reasons.push(...failed.map((c) => `${c.label}: ${c.detail}`));
  } else if (verdict === "icp_fit" && unknown.some((c) => c.key === "funding_stage" || c.key === "b2b_software")) {
    verdict = "needs_review";
    reasons.push(`Signals qualify, but ${unknown.filter((c) => c.key === "funding_stage" || c.key === "b2b_software").map((c) => c.label.toLowerCase()).join(" and ")} could not be confirmed.`);
  }
  reasons.push(...d.reasons);
  const stage = input.checks.find((c) => c.key === "funding_stage")?.value;
  const b2b = input.checks.find((c) => c.key === "b2b_software");
  const category = b2b?.status === "pass" ? "B2B software" : b2b?.value || "software";
  const summary = explain({ name: input.name, funding_stage: stage, category }, r, { ...d, decision: verdict as any, reasons });
  return { verdict, score: d.total, stage2: { model: "course-100", scores: r.scores, total: d.total, decision: d.decision, reasons: d.reasons, flags: d.flags, certified: r.certified ? { cert: r.certified.cert, quote: r.certified.item.quote, url: r.certified.item.url } : null, coverage: facts }, reasons, summary };
}

/** "API engineering for your agents | Postman" → "Postman": prefer the title part that matches the domain. */
export function nameFromTitle(title: string, domain: string): string {
  const label = domain.split(".")[0];
  const fallback = label.replace(/^\w/, (x) => x.toUpperCase());
  const parts = title.split(/\s+[|\-–—·:]\s+|\s*[|·]\s*|:\s+/).map((p) => p.trim()).filter(Boolean);
  const key = normalizeName(label);
  const hit = parts.find((p) => { const n = normalizeName(p); return n && (n === key || n.startsWith(key) || key.startsWith(n)) && p.split(/\s+/).length <= 4; });
  if (hit) return hit;
  const short = parts.find((p) => p.split(/\s+/).length <= 3 && p.length <= 30);
  return short && parts.length === 1 ? short : fallback;
}

export function discoverFilters(sc: Settings["scanner"], query?: string, limit?: number): DiscoverFilters {
  const h = sc.hunter;
  const f: DiscoverFilters = { limit: Math.min(100, Math.max(10, (limit || sc.maxCompaniesPerSearch) * 3)) };
  if (query?.trim()) f.query = query.trim();
  if (h.industries.length) f.industry = { include: h.industries };
  if (h.headcount.length) f.headcount = h.headcount;
  if (h.keywords.length) f.keywords = { include: h.keywords, match: h.keywordsMatch };
  if (h.countries.length) f.headquarters_location = { include: h.countries.map((c) => ({ country: c.toUpperCase() })) };
  if (sc.excludeCompanyTypes.length) f.company_type = { exclude: sc.excludeCompanyTypes };
  if (h.fundingSeries.length) {
    f.funding = { series: h.fundingSeries };
    if (h.fundedWithinDays > 0) f.funding.date = { from: new Date(Date.now() - h.fundedWithinDays * 86400000).toISOString().slice(0, 10) };
  }
  return f;
}

// ---------- runs ----------

export function startScan(domains: string[]): number {
  const runId = startRun("icp_scan", "manual", { source: "manual", domains });
  const seen = new Set<string>();
  let queued = 0;
  for (const raw of domains) {
    const domain = domainOf(raw);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    const sid = insert("icp_scans", { run_id: runId, domain, origin: "manual" });
    enqueue({ agent: "icp_scan_agent", runId, input: { scanId: sid }, key: `icpscan:${sid}`, maxAttempts: 2 });
    queued++;
  }
  update("runs", runId, { summary: { source: "manual", submitted: domains.length, queued } });
  if (!queued) update("runs", runId, { status: "failed", finished_at: new Date().toISOString().replace("T", " ").slice(0, 19), summary: { source: "manual", error: "No valid websites" } });
  return runId;
}

export function startHunterSearch(opts: { query?: string; limit?: number }): number {
  if (!hunterEnabled()) throw new Error("Hunter.io isn't configured. Set HUNTER_API_KEY in .env and restart.");
  const sc = getSettings().scanner;
  const limit = Math.min(50, Math.max(1, opts.limit || sc.maxCompaniesPerSearch));
  const filters = discoverFilters(sc, opts.query, limit);
  const runId = startRun("icp_scan", "manual", { source: "hunter", filters, limit });
  enqueue({ agent: "icp_discover_agent", runId, input: { filters, limit }, key: `icpdiscover:${runId}`, maxAttempts: 2 });
  return runId;
}

async function hunterSearch(ctx: TaskCtx) {
  const { filters, limit } = ctx.input as { filters: DiscoverFilters; limit: number };
  const sc = getSettings().scanner;
  let res;
  try {
    res = await discover(filters);
  } catch (e: any) {
    if (e.status === 403 || e.status === 400 || e.status === 401) throw new Permanent(e.message);
    throw e;
  }
  const tracked = new Set(all<{ domain: string }>("SELECT domain FROM companies").map((c) => c.domain));
  let skippedTracked = 0;
  const picked = [];
  for (const c of res.companies) {
    if (picked.length >= limit) break;
    if (sc.hunter.excludeTracked && tracked.has(c.domain)) { skippedTracked++; continue; }
    picked.push(c);
  }
  for (const c of picked) {
    const sid = insert("icp_scans", { run_id: ctx.runId, domain: c.domain, name: c.organization, origin: "hunter", hunter: c });
    ctx.enqueue({ agent: "icp_scan_agent", input: { scanId: sid }, key: `icpscan:${sid}`, maxAttempts: 2 });
  }
  const paidIgnored = ["funding", "technology", "year_founded"].filter((k) => (filters as any)[k] && res.applied && !(k in res.applied));
  const summary = { source: "hunter", found: res.results, returned: res.companies.length, queued: picked.length, skippedTracked, applied: res.applied, paidFiltersIgnored: paidIgnored };
  update("runs", ctx.runId!, { summary });
  ctx.log(`Hunter Discover returned ${res.companies.length} companies (${res.results} match); scanning ${picked.length}${skippedTracked ? `, ${skippedTracked} already tracked` : ""}${paidIgnored.length ? `. Not applied on this Hunter plan: ${paidIgnored.join(", ")}` : ""}`);
  return summary;
}

function bestNewsStage(name: string, items: FeedItem[]) {
  const norm = normalizeName(name);
  for (const n of items) {
    if (!normalizeName(n.title).includes(norm)) continue;
    const stage = parseStage(`${n.title} ${n.snippet}`);
    if (stage) return { stage, url: n.url, title: n.title, amount: parseAmount(n.title) };
  }
  return null;
}

async function scanOne(ctx: TaskCtx) {
  const row = get<any>("SELECT * FROM icp_scans WHERE id=?", [ctx.input?.scanId]);
  if (!row) throw new Permanent("scan row missing");
  update("icp_scans", row.id, { status: "scanning", error: null, updated_at: new Date().toISOString().replace("T", " ").slice(0, 19) });
  const customer = existingCustomer(row.domain);
  if (customer) {
    // Hard rule: no research, no Hunter credits, no outreach for existing customers.
    update("icp_scans", row.id, { status: "done", verdict: "not_fit", score: null, checks: [], evidence: [], sources: [], summary: customerReason(customer), updated_at: new Date().toISOString().replace("T", " ").slice(0, 19) });
    return { verdict: "not_fit", existingCustomer: customer };
  }
  try {
    const settings = getSettings();
    const sc = settings.scanner;
    const notes: string[] = [];

    // 1. Hunter firmographics
    let firmo: Firmographics | null = null;
    if (hunterEnabled() && sc.useHunterEnrichment) {
      try {
        firmo = await companyEnrichment(row.domain);
        if (!firmo) notes.push("Hunter has no company profile for this domain.");
      } catch (e: any) {
        if (e.retryable) throw e;
        notes.push(`Hunter enrichment failed: ${e.message}`);
      }
    } else notes.push(hunterEnabled() ? "Hunter enrichment is off in settings." : "Hunter isn't configured, so headcount and company type are unknown.");

    // 2. Website, job boards, G2
    // Hunter's organisation name is reliable; a name saved by an earlier scan of a pasted site may not be.
    const knownName = firmo?.name || (row.origin === "hunter" ? row.name : null);
    const g = await gatherEvidence(knownName || row.domain.split(".")[0], row.domain, { ...settings.research, log: (m) => ctx.log(m, null, "warn") });
    if (g.networkErrors.length) throw new Error(`Network unavailable during the scan, will retry: ${g.networkErrors[0]}`);
    const home = g.site.pages[0];
    const name = knownName || nameFromTitle(home?.title || "", row.domain);

    // 3. Funding stage: Hunter first, then funding news
    const hunterRound = firmo?.funding.find((f) => f.stage) || null;
    let news = null;
    if (!hunterRound) news = bestNewsStage(name, await newsAbout(name).catch(() => [] as FeedItem[]));

    const siteText = g.site.pages.map((p) => `${p.title}\n${p.text.slice(0, 6000)}`).join("\n");
    const coreText = home ? `${home.title}\n${home.text.slice(0, 1200)}` : "";
    const checks: Check[] = [
      stageCheck(settings.discovery.stages, hunterRound ? { stage: hunterRound.stage!, date: hunterRound.date } : null, news),
      b2bCheck(siteText, coreText, firmo, g.site.pages.length),
      headcountCheck(firmo, sc.headcountMin, sc.headcountMax),
      companyTypeCheck(firmo, sc.excludeCompanyTypes),
    ];
    const coverage = { websiteOk: g.site.pages.length > 0, websiteParked: g.site.parked ?? null, jobSourcesOk: g.boardResults.filter((b) => b.status === "ok").length };
    // Hunter's technology list is a second source for the cloud-native signal.
    const cloudTech = (firmo?.tech || []).filter((t) => /amazon|aws|google[- ]cloud|gcp|azure|kubernetes|terraform/i.test(t));
    if (cloudTech.length) g.evidence.push({ signal: "cloud", source_type: "hunter", url: `https://${row.domain}`, title: "Hunter technology profile", quote: `Uses ${cloudTech.slice(0, 4).join(", ")}`, reason: "Hunter detects a public-cloud stack.", strength: "moderate", verification: "verified", extracted_by: "rules" });
    const a = assessFit({ name, checks, evidence: g.evidence, coverage, fundingDate: hunterRound?.date ?? null, openRoles: g.jobs.length });
    const sources = [
      { source: "hunter", status: firmo ? "ok" : hunterEnabled() && sc.useHunterEnrichment ? "not_found" : "skipped", detail: firmo ? `Company profile: ${[firmo.industry, firmo.employeesRange || firmo.employees, firmo.country].filter(Boolean).join(" · ")}` : notes[0] || "", url: null },
      { source: "website", status: g.site.pages.length ? "ok" : "error", detail: websiteDetail(g.site), url: `https://${row.domain}`, items: g.site.pages.length },
      ...g.boardResults.map((b) => ({ source: b.source, status: b.status, detail: b.detail, url: b.url ?? null, items: b.jobs.length })),
      { source: "g2", status: g.g2Status.status, detail: g.g2Status.detail, url: g.g2Status.url },
      ...(news ? [{ source: "news", status: "ok", detail: news.title, url: news.url }] : []),
    ];
    const existing = findExistingCompany(row.domain, name);
    update("icp_scans", row.id, {
      name, status: "done", verdict: a.verdict, score: a.score, firmographics: firmo, checks, stage2: a.stage2,
      evidence: g.evidence, sources, summary: a.summary + (notes.length ? ` Notes: ${notes.join(" ")}` : ""),
      company_id: existing?.id ?? null, updated_at: new Date().toISOString().replace("T", " ").slice(0, 19),
    });
    ctx.log(`${name} (${row.domain}): ${a.verdict} (${a.score}/100)`, { checks: checks.map((c) => `${c.key}:${c.status}`) });
    return { verdict: a.verdict, score: a.score };
  } catch (e: any) {
    update("icp_scans", row.id, { status: "error", error: e.message });
    throw e;
  }
}

/** Growth Lead's "Add to pipeline": create the company with the scan's evidence and qualify it. */
export function promoteScan(scanId: number): number {
  const s = get<any>("SELECT * FROM icp_scans WHERE id=?", [scanId]);
  if (!s) throw new Error("scan not found");
  if (s.status !== "done") throw new Error("This company hasn't finished scanning.");
  const checks: Check[] = parseJSON(s.checks, []);
  const firmo: Firmographics | null = parseJSON(s.firmographics, null);
  const stage = checks.find((c) => c.key === "funding_stage");
  const sources = parseJSON<any[]>(s.sources, []);
  const r = upsertCompany({
    name: s.name || s.domain, domain: s.domain, website: `https://${s.domain}`, description: firmo?.description || null, category: "B2B software/SaaS",
    funding_stage: stage?.value || null, funding_amount: null, runId: s.run_id, origin: "scanner",
    stage1: { pass: checks.every((c) => c.status !== "fail"), from: "icp_scanner", scan_id: s.id, checks, reasons: checks.map((c) => `${c.label}: ${c.detail}`) },
    sources: [{ source: s.origin === "hunter" ? "hunter_discover" : "manual", url: `https://${s.domain}`, title: s.origin === "hunter" ? "Found with Hunter.io Discover" : "Scanned from the Growth Lead's list" },
      ...sources.filter((x) => x.source === "news" && x.url).map((x) => ({ source: "news", url: x.url, title: x.detail }))],
  });
  if (r.created) {
    for (const e of parseJSON<Ev[]>(s.evidence, [])) saveEvidence(r.id, e);
    for (const c of sources.filter((x) => x.source !== "news")) saveSourceCheck(r.id, { source: c.source, status: c.status, detail: c.detail, url: c.url, items: c.items });
    run("UPDATE companies SET last_researched_at=datetime('now') WHERE id=?", [r.id]);
    setStatus(r.id, "researching", "icp_scanner", `Evidence from ICP scan #${s.run_id}`);
    enqueue({ agent: "qualification_agent", companyId: r.id, runId: null, key: `qualify:${r.id}:scan${s.id}` });
  }
  update("icp_scans", s.id, { company_id: r.id });
  log("icp_scanner", `${s.name} added to the pipeline from scan #${s.run_id}${r.created ? "" : " (already tracked)"}`, { companyId: r.id });
  return r.id;
}

registerAgent("icp_discover_agent", hunterSearch);
registerAgent("icp_scan_agent", scanOne);
