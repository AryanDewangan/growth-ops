// Agent 2 — Company Research. Reads the official website, job boards (Greenhouse, Lever,
// Ashby, Wellfound, Indeed), G2, and gathers quoted evidence for the four Stage 2 signals.
import { z } from "zod";
import { run, update } from "../db.ts";
import { getSettings } from "../config.ts";
import { registerAgent, Permanent, type TaskCtx } from "../orchestrator.ts";
import { fetchPage, fetchText, FetchError, robotsAllows, type Page } from "../util/http.ts";
import { scrape as firecrawl, FirecrawlUnavailable } from "../integrations/firecrawl.ts";
import { env } from "../config.ts";
import { splitSentences, normalizeName, truncate, parkedDomainReason } from "../util/text.ts";
import { greenhouse, lever, ashby, wellfound, indeed, detectBoards, type Job, type BoardResult } from "../integrations/jobboards.ts";
import { llmEnabled, structured, webResearch, type Citation } from "../llm.ts";
import { setStatus } from "../status.ts";
import { companyContext, researchIsFresh, saveEvidence, saveSourceCheck } from "./memory.ts";
import { RULES, SECURITY_JOB, ENTERPRISE_JOB, NOT_RELEVANT_JOB, FRAMEWORK_IN_JD, CLOUD_IN_JD, PREFILTER, matchSentence, normWs, type Signal, type Strength } from "./signals.ts";

const KEY_PATHS = ["/security", "/trust", "/pricing", "/enterprise", "/careers", "/jobs", "/about", "/customers", "/compliance", "/legal/security", "/privacy"];
const LINK_HINT = /security|trust|complian|pricing|plans|enterprise|careers|jobs|join|about|company|customers|soc-?2|gdpr|privacy/i;
const SKIP_PATH = /\/(blog|news|press|resources|posts|articles|insights|events|webinars?|podcasts?|changelog|docs?)\//i;

// A page with this little text after HTML stripping is usually a JavaScript shell.
const THIN = 400;
const canFallBack = (e: any) => e instanceof FetchError && (e.kind === "blocked" || e.kind === "network" || e.kind === "http");

export async function crawlSite(domain: string, maxPages: number, fc = { enabled: true, maxPages: 4 }): Promise<{ pages: Page[]; failures: string[]; firecrawl: { used: number; skipped: string | null }; parked?: string }> {
  const pages: Page[] = [];
  const failures: string[] = [];
  const seen = new Set<string>();
  const fcState = { used: 0, skipped: null as string | null };
  const keyOf = (url: string) => { try { const u = new URL(url); return u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/$/, ""); } catch { return url; } };

  /** Firecrawl fallback for one URL; null when not allowed, over budget or not readable. */
  const viaFirecrawl = async (url: string): Promise<Page | null> => {
    if (!fc.enabled || !env.firecrawlKey || fcState.skipped || fcState.used >= fc.maxPages) return null;
    try {
      if (!(await robotsAllows(new URL(url)))) return null;
    } catch {
      return null;
    }
    try {
      fcState.used++;
      const r = await firecrawl(url);
      if (!r.page) {
        if (r.status !== 404 && r.status !== 410) failures.push(`${url}: Firecrawl: ${r.error}`);
        return null;
      }
      return r.page;
    } catch (e: any) {
      fcState.used--;
      if (e instanceof FirecrawlUnavailable) fcState.skipped = e.message;
      else failures.push(`${url}: Firecrawl: ${e.message}`);
      return null;
    }
  };

  let home: Page | null = null;
  let homeErr: any = null;
  for (const u of [`https://${domain}/`, `https://www.${domain}/`]) {
    try {
      home = await fetchPage(u);
      break;
    } catch (e: any) {
      homeErr = homeErr || e;
    }
  }
  // A parked or for-sale domain is not the company: stop before spending anything on it.
  const parkedOf = (p: Page | null) => (p ? parkedDomainReason(p) : null);
  let parked = parkedOf(home);
  if (parked) return { pages, failures: [`homepage: parked domain, ${parked}`], firecrawl: fcState, parked };
  // Blocked, unreachable or a JavaScript shell: try Firecrawl for the homepage.
  const jsSite = Boolean(home && home.text.length < THIN);
  if (!home ? canFallBack(homeErr) : jsSite) {
    const fcHome = await viaFirecrawl(`https://${domain}/`);
    if (fcHome && (!home || fcHome.text.length > home.text.length)) home = fcHome;
    parked = parkedOf(home);
    if (parked) return { pages: [], failures: [`homepage: parked domain, ${parked}`], firecrawl: fcState, parked };
  }
  if (!home) {
    failures.push(`homepage: ${homeErr?.message || "unreadable"}`);
    return { pages, failures, firecrawl: fcState };
  }
  pages.push(home);
  seen.add(keyOf(home.url));
  const homeViaFc = home.via === "firecrawl";

  const origin = new URL(home.url).origin;
  const discovered = home.links
    .map((l) => l.href)
    .filter((h) => {
      try {
        const u = new URL(h);
        if (SKIP_PATH.test(u.pathname + "/")) return false;
        return (u.hostname.endsWith(domain) && LINK_HINT.test(u.pathname)) || /^trust\.|^security\./.test(u.hostname);
      } catch {
        return false;
      }
    })
    .map((h) => h.split("#")[0]);
  const candidates = [...new Set([...discovered, ...KEY_PATHS.map((p) => origin + p), `https://trust.${domain}/`])];
  const linked = new Set(discovered.map(keyOf));
  for (const url of candidates) {
    if (pages.length >= maxPages) break;
    const key = keyOf(url);
    if (seen.has(key)) continue;
    seen.add(key);
    let p: Page | null = null;
    let err: any = null;
    try {
      p = await fetchPage(url, { timeoutMs: 12000 });
    } catch (e: any) {
      err = e;
    }
    // Firecrawl only for pages the site itself links to (so they exist) that came back blocked,
    // or thin on a JavaScript-built site. Guessed paths that 404 never cost a credit.
    const thinOnJsSite = p && p.text.length <= 200 && (jsSite || homeViaFc);
    if ((err ? canFallBack(err) : thinOnJsSite) && linked.has(key)) {
      const fp = await viaFirecrawl(url);
      if (fp) { p = fp; err = null; }
    }
    if (err) {
      if (!(err instanceof FetchError && err.kind === "not_found")) failures.push(`${url}: ${err.message}`);
      continue;
    }
    if (!p) continue;
    const finalKey = keyOf(p.url);
    if (finalKey !== key && seen.has(finalKey)) continue; // redirected to a page we already have
    seen.add(finalKey);
    if (p.text.length > 200) pages.push(p);
  }
  return { pages, failures, firecrawl: fcState };
}

function slugGuesses(name: string, domain: string): string[] {
  const label = domain.split(".")[0];
  const n = normalizeName(name);
  return [...new Set([label, n, name.toLowerCase().replace(/\s+/g, "-")])].filter((s) => s.length >= 2);
}

export type Ev = { signal: Signal; source_type: string; url: string; title: string; quote: string; reason: string; strength: Strength; verification: "verified" | "inferred"; extracted_by: "rules" | "llm" };

function rulesFromPages(pages: Page[]): Ev[] {
  const out: Ev[] = [];
  for (const p of pages) {
    const perSignal: Record<string, number> = {};
    const isPrivacy = /privacy|cookie|terms/i.test(p.url);
    for (const line of p.text.split("\n")) {
      for (const sentence of splitSentences(line)) {
        if (sentence.length < 12 || sentence.length > 400) continue;
        for (const signal of ["compliance", "security", "enterprise", "cloud"] as const) {
          const rule = matchSentence(signal, sentence);
          if (!rule) continue;
          if ((perSignal[signal] = (perSignal[signal] || 0) + 1) > 3) continue;
          // Privacy-policy boilerplate is weak evidence whatever it says.
          const strength: Strength = isPrivacy ? "weak" : rule.strength;
          out.push({ signal, source_type: "website", url: p.url, title: p.title, quote: sentence, reason: isPrivacy ? `${rule.reason} Found in a legal/privacy page, so weighted low.` : rule.reason, strength, verification: "verified", extracted_by: "rules" });
        }
      }
    }
  }
  return out;
}

export function evidenceFromJobs(jobs: Job[]): Ev[] {
  const out: Ev[] = [];
  for (const j of jobs) {
    if (NOT_RELEVANT_JOB.test(j.title)) continue;
    if (SECURITY_JOB.test(j.title)) {
      out.push({ signal: "hiring", source_type: j.board, url: j.url, title: j.title, quote: j.title + (j.location ? ` (${j.location})` : ""), reason: "Open role in security/compliance/IT: they are investing in exactly the work Sprinto automates.", strength: "strong", verification: "verified", extracted_by: "rules" });
      if (/compliance|GRC|governance|privacy/i.test(j.title)) out.push({ signal: "compliance", source_type: j.board, url: j.url, title: j.title, quote: j.title, reason: "Hiring for a compliance/GRC role.", strength: "strong", verification: "verified", extracted_by: "rules" });
      else out.push({ signal: "security", source_type: j.board, url: j.url, title: j.title, quote: j.title, reason: "Building a security function.", strength: "moderate", verification: "verified", extracted_by: "rules" });
    } else if (ENTERPRISE_JOB.test(j.title)) {
      out.push({ signal: "hiring", source_type: j.board, url: j.url, title: j.title, quote: j.title + (j.location ? ` (${j.location})` : ""), reason: "Enterprise sales hiring: bigger deals bring security reviews.", strength: "moderate", verification: "verified", extracted_by: "rules" });
      out.push({ signal: "enterprise", source_type: j.board, url: j.url, title: j.title, quote: j.title, reason: "Building an enterprise sales team.", strength: "moderate", verification: "verified", extracted_by: "rules" });
    }
    const fw = splitSentences(j.description).find((s) => FRAMEWORK_IN_JD.test(s) && s.length < 350);
    const cloud = splitSentences(j.description).find((s) => CLOUD_IN_JD.test(s) && s.length < 350);
    if (cloud) out.push({ signal: "cloud", source_type: j.board, url: j.url, title: j.title, quote: cloud, reason: `The "${j.title}" job description names their cloud stack.`, strength: "moderate", verification: "verified", extracted_by: "rules" });
    if (fw) out.push({ signal: "compliance", source_type: j.board, url: j.url, title: j.title, quote: fw, reason: `The "${j.title}" job description names compliance frameworks or security reviews.`, strength: "moderate", verification: "verified", extracted_by: "rules" });
  }
  return out;
}

/** The model reads the pre-filtered sentences and judges relevance; quotes are checked verbatim afterwards. */
/** Groq requests from the research agent stay just under this many tokens (free tier refuses over 8,000). */
export const RESEARCH_TOKEN_CAP = 7400;
const SCHEMA_TOKENS = 450; // the JSON output schema Groq adds to the request
/** Conservative token estimate (Groq's tokenizer averages ~4 characters a token on English; 3.2 leaves headroom). */
export const estimateTokens = (t: string) => Math.ceil(t.length / 3.2);
/** Trim sources (longest first, dropping tiny leftovers) until they fit in `tokens`, counting each source's header too. */
export function fitSources(sources: { idx: number; url: string; title: string; type: string; text: string }[], tokens: number) {
  const size = () => sources.reduce((n, x) => n + estimateTokens(`### [${x.idx}] ${x.type} — ${x.title}\n${x.url}\n${x.text}\n\n`), 0);
  while (sources.length && size() > tokens) {
    const longest = sources.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    const over = Math.ceil((size() - tokens) * 3.2);
    if (longest.text.length - over < 300) {
      sources.splice(sources.indexOf(longest), 1);
      sources.forEach((x, i) => (x.idx = i));
    } else longest.text = longest.text.slice(0, longest.text.length - over);
  }
}

export async function llmEvidence(name: string, pages: Page[], jobs: Job[], citations: Citation[]): Promise<Ev[]> {
  // paraphrase: the source text is the search model's own quote of the page, not text taken from it.
  type Src = { idx: number; url: string; title: string; type: string; text: string; paraphrase?: boolean };
  const sources: Src[] = [];
  for (const p of pages) {
    const lines = p.text.split("\n").filter((l) => PREFILTER.test(l) && l.length < 600).slice(0, 60);
    if (lines.length) sources.push({ idx: sources.length, url: p.url, title: p.title, type: "website", text: lines.join("\n") });
  }
  for (const j of jobs.filter((j) => SECURITY_JOB.test(j.title) || ENTERPRISE_JOB.test(j.title) || FRAMEWORK_IN_JD.test(j.description)).slice(0, 15)) {
    sources.push({ idx: sources.length, url: j.url, title: j.title, type: j.board, text: `JOB TITLE: ${j.title}\n${truncate(j.description, 2500)}` });
  }
  for (const c of citations) {
    const host = (() => { try { return new URL(c.url).hostname.replace(/^www\./, "").split(".")[0]; } catch { return "web"; } })();
    sources.push({ idx: sources.length, url: c.url, title: c.title, type: ["g2", "indeed", "wellfound"].includes(host) ? host : "web_search", text: c.cited_text, paraphrase: c.verbatim === false });
  }
  if (!sources.length) return [];
  const Schema = z.object({
    evidence: z.array(z.object({
      source_index: z.number().int(),
      signal: z.enum(["security", "compliance", "enterprise", "hiring", "cloud"]),
      quote: z.string().describe("Exact substring copied from that source"),
      strength: z.enum(["weak", "moderate", "strong"]),
      reason: z.string().describe("One sentence: why this matters to a compliance-automation vendor like Sprinto"),
    })),
  });
  const system =
      "You are a B2B sales researcher for Sprinto, which automates SOC 2, ISO 27001, GDPR and similar compliance programs. From the numbered sources, pick evidence for five signals: security (a growing security function or controls, or security-sensitive customers such as healthcare, finance or government), compliance (certifications held or in progress, audits being prepared, regulatory duties, trust centers, compliance hiring; quote certification claims exactly, since an already-certified company is scored differently from one working towards it), enterprise (selling to or moving toward enterprise customers, security questionnaires), hiring (open roles in security, compliance, IT or enterprise sales), cloud (runs on AWS, GCP or Azure, or cloud-native tooling such as Kubernetes or Terraform). Quotes must be copied exactly from the source text. Do not treat every job as positive: only roles relevant to those areas count. Privacy-policy boilerplate is weak. Return at most 4 items per signal, best first. Return an empty list when nothing qualifies.";
  // Keep the whole request under RESEARCH_TOKEN_CAP (Groq's free tier refuses anything over 8,000): trim the longest sources first.
  fitSources(sources, RESEARCH_TOKEN_CAP - estimateTokens(system) - estimateTokens(`Company: ${name}`) - SCHEMA_TOKENS);
  const r = await structured({
    agent: "research_agent",
    effort: "medium",
    system,
    prompt: `Company: ${name}\n\n` + sources.map((s) => `### [${s.idx}] ${s.type} — ${s.title}\n${s.url}\n${s.text}`).join("\n\n"),
    schema: Schema,
  });
  const out: Ev[] = [];
  for (const e of r.evidence) {
    const src = sources[e.source_index];
    if (!src) continue;
    const verbatim = normWs(src.text).includes(normWs(e.quote));
    out.push({
      signal: e.signal, source_type: src.type, url: src.url, title: src.title, quote: e.quote,
      reason: e.reason + (!verbatim ? " (Quote not found verbatim in the source — treat as inferred.)" : src.paraphrase ? " (From the search model's own quote of this page, not text taken from the page — treat as inferred.)" : ""),
      strength: verbatim ? e.strength : e.strength === "strong" ? "moderate" : "weak",
      verification: verbatim && !src.paraphrase ? "verified" : "inferred", extracted_by: "llm",
    });
  }
  return out;
}

/** "6 pages read (2 via Firecrawl): /, /security, …" plus why Firecrawl wasn't used, if relevant. */
export function websiteDetail(site: { pages: Page[]; failures: string[]; firecrawl?: { used: number; skipped: string | null }; parked?: string }): string {
  if (site.parked) return `Parked domain: ${site.parked}. This is not the company's site; confirm the real website and research again.`;
  const fc = site.pages.filter((p) => p.via === "firecrawl").length;
  const base = site.pages.length
    ? `${site.pages.length} pages read${fc ? ` (${fc} via Firecrawl)` : ""}: ${site.pages.map((p) => { try { return new URL(p.url).pathname; } catch { return p.url; } }).join(", ")}`
    : site.failures[0] || "unreachable";
  return base + (site.firecrawl?.skipped && (site.failures.length || !site.pages.length) ? `. Firecrawl not used: ${site.firecrawl.skipped}` : "");
}

export type Gathered = {
  site: { pages: Page[]; failures: string[]; firecrawl: { used: number; skipped: string | null }; parked?: string }; boardResults: BoardResult[]; jobs: Job[];
  citations: { url: string; title: string; cited_text: string }[]; g2Status: { status: string; detail: string; url: string }; evidence: Ev[];
  /** Groq calls that failed because the connection did; set when this machine's network was down. */
  networkErrors: string[];
};

/** Read the website, job boards and G2 (plus cited web search when Groq is on) and extract
 *  quoted evidence for the four signals. Writes nothing: callers decide what to store. */
export async function gatherEvidence(name: string, domain: string, settings: { maxPagesPerSite: number; useWebSearch: boolean; firecrawl?: { enabled: boolean; maxPagesPerSite: number }; log?: (m: string) => void }): Promise<Gathered> {
  const log = settings.log || (() => {});
  const networkErrors: string[] = [];
  // 1. Website
  const site = await crawlSite(domain, settings.maxPagesPerSite, { enabled: settings.firecrawl?.enabled ?? false, maxPages: settings.firecrawl?.maxPagesPerSite ?? 0 });
  if (!site.pages.length) log(`Website unreachable: ${site.failures.join("; ")}`);

  // 2. Job boards
  const allLinks = site.pages.flatMap((p) => p.links.map((l) => l.href));
  const found = detectBoards(allLinks);
  const guesses = slugGuesses(name, domain);
  const boardResults: BoardResult[] = await Promise.all([
    greenhouse([...found.greenhouse, ...guesses]),
    lever([...found.lever, ...guesses]),
    ashby([...found.ashby, ...guesses]),
    wellfound([...found.wellfound, ...guesses]),
    indeed(name),
  ]);
  const jobs: Job[] = [];
  for (const b of boardResults) jobs.push(...b.jobs);

  // 3. G2 direct
  let g2Status: { status: string; detail: string; url: string } = { status: "skipped", detail: "", url: "" };
  const g2Url = `https://www.g2.com/products/${guesses[0]}/reviews`;
  try {
    await fetchText(g2Url);
    g2Status = { status: "error", detail: "page loaded but G2 content is rendered client-side", url: g2Url };
  } catch (e: any) {
    g2Status = { status: e.kind === "blocked" ? "blocked" : e.kind === "not_found" ? "not_found" : "error", detail: e.message, url: g2Url };
  }

  // 4. Cited web research for sources that block automated access
  let citations: Citation[] = [];
  if (llmEnabled() && settings.useWebSearch) {
    try {
      const wr = await webResearch({
        agent: "research_agent",
        allowedDomains: ["g2.com", "indeed.com", "wellfound.com"],
        maxUses: 4,
        question: `Research the software company ${name} (${domain}). Using G2, Indeed and Wellfound only: (1) its G2 category, the customer segments reviewers come from (e.g. enterprise vs small business) and any mention of security or compliance features; (2) current job openings related to security, compliance, GRC, IT or enterprise sales. Report only what the pages say, cite every claim, and say plainly when nothing is found. Ignore other companies with similar names.`,
      });
      citations = wr.citations.filter((c) => !/similar|alternative/i.test(c.title));
      const g2c = citations.filter((c) => c.url.includes("g2.com"));
      g2Status = g2c.length ? { status: "ok", detail: `${g2c.length} cited passages via Groq browser search (direct fetch: ${g2Status.status})`, url: g2c[0].url } : { ...g2Status, detail: `${g2Status.detail}; web search found no G2 page` };
    } catch (e: any) {
      log(`Web research failed: ${e.message}`);
      if (isNetworkError(e.message)) networkErrors.push(`web research: ${e.message}`);
    }
  } else if (!llmEnabled()) {
    g2Status.detail += ` — web research needs GROQ_API_KEY configured`;
  }

  // 5. Evidence
  let evidence: Ev[] = [...evidenceFromJobs(jobs)];
  if (llmEnabled()) {
    try {
      evidence.push(...(await llmEvidence(name, site.pages, jobs, citations)));
    } catch (e: any) {
      log(`Groq evidence extraction failed, using rules: ${e.message}`);
      if (isNetworkError(e.message)) networkErrors.push(`evidence extraction: ${e.message}`);
      evidence.push(...rulesFromPages(site.pages));
    }
  } else {
    evidence.push(...rulesFromPages(site.pages));
  }
  const openRoles = jobs.length;
  if (openRoles >= 15) {
    const src = boardResults.find((b) => b.jobs.length)!;
    evidence.push({ signal: "hiring", source_type: src.source, url: src.url || "", title: "Open roles", quote: `${openRoles} open roles listed`, reason: "Broad hiring suggests growth, but this alone says nothing about security or compliance.", strength: "weak", verification: "verified", extracted_by: "rules" });
  }

  // One item per (signal, quote): nav/footer text repeats on every page. Keep the strongest, cap per signal.
  const rank = { strong: 3, moderate: 2, weak: 1 } as const;
  const best = new Map<string, Ev>();
  for (const e of evidence) {
    const k = e.signal + "|" + normWs(e.quote);
    const prev = best.get(k);
    if (!prev || rank[e.strength] > rank[prev.strength] || (prev.verification === "inferred" && e.verification === "verified")) best.set(k, e);
  }
  const perSignal: Record<string, number> = {};
  evidence = [...best.values()]
    .sort((a, b) => rank[b.strength] - rank[a.strength] || (a.verification === "verified" ? -1 : 1))
    .filter((e) => (perSignal[e.signal] = (perSignal[e.signal] || 0) + 1) <= 8);
  return { site, boardResults, jobs, citations, g2Status, evidence, networkErrors };
}

/** Connection-level failures (no network, DNS, timeouts), as opposed to a site or API refusing us. */
export function isNetworkError(msg: string): boolean {
  return /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|aborted due to timeout|network error/i.test(msg);
}

async function research(ctx: TaskCtx) {
  const id = ctx.companyId!;
  const cc = companyContext(id);
  if (!cc) throw new Permanent("company missing");
  const { company } = cc;
  if (!ctx.input?.force && researchIsFresh(id) && cc.evidence.length) {
    ctx.log(`Research is fresh (within ${getSettings().research.freshnessDays} days); reusing stored evidence.`);
    ctx.enqueue({ agent: "qualification_agent", companyId: id, key: `qualify:${id}:${company.last_researched_at}` });
    return { reused: true };
  }
  if (company.status === "discovered" || company.status === "not_a_fit" || company.status === "needs_human_review") setStatus(id, "researching", "research_agent", "Started company research");

  const { site, boardResults, jobs, citations, g2Status, evidence, networkErrors } = await gatherEvidence(company.name, company.domain, { ...getSettings().research, log: (m) => ctx.log(m, null, "warn") });
  // Groq is reachable whenever this machine is online, so a connection failure there means our network
  // was down (e.g. the Mac just woke up). Keep the old evidence and retry the task instead of scoring nothing.
  if (networkErrors.length) throw new Error(`Network unavailable during research, will retry: ${networkErrors[0]}`);
  saveSourceCheck(id, { source: "website", status: site.parked ? "parked" : site.pages.length ? "ok" : "error", detail: websiteDetail(site), url: company.website, items: site.pages.length });
  for (const b of boardResults) saveSourceCheck(id, { source: b.source, status: b.status, detail: b.detail, url: b.url ?? null, items: b.jobs.length });
  for (const src of ["indeed", "wellfound"]) {
    const n = citations.filter((c) => c.url.includes(`${src}.com`)).length;
    if (n) saveSourceCheck(id, { source: `${src}_search`, status: "ok", detail: `${n} cited passages via Groq browser search`, url: citations.find((c) => c.url.includes(`${src}.com`))!.url, items: n });
  }
  saveSourceCheck(id, { source: "g2", status: g2Status.status, detail: g2Status.detail, url: g2Status.url });
  // Replace this company's old evidence with the fresh set.
  run("DELETE FROM evidence WHERE company_id=?", [id]);
  for (const e of evidence) saveEvidence(id, e);
  const desc = site.pages[0]?.text.split("\n").find((l) => l.length > 40 && l.length < 400);
  update("companies", id, { last_researched_at: new Date().toISOString().replace("T", " ").slice(0, 19), description: company.description || desc || null });
  const bySignal = evidence.reduce((m: Record<string, number>, e) => ((m[e.signal] = (m[e.signal] || 0) + 1), m), {});
  ctx.log(`Research done: ${site.pages.length} pages, ${jobs.length} jobs, ${citations.length} cited web passages, ${evidence.length} evidence items`, bySignal);
  ctx.enqueue({ agent: "qualification_agent", companyId: id, key: `qualify:${id}:${Date.now()}` });
  return { pages: site.pages.length, jobs: jobs.length, evidence: bySignal };
}

registerAgent("research_agent", research);
