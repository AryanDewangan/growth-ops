// Agent 1 — Discovery. Collects funding news, extracts companies, applies the Stage 1
// rubric (Series A–C + B2B software/SaaS), removes duplicates and shortlists up to the shortlist size (3 by default).
import { existingCustomer, customerReason } from "../guardrails.ts";
import { z } from "zod";
import { all, get, insert, update, parseJSON } from "../db.ts";
import { getSettings } from "../config.ts";
import { registerAgent, type TaskCtx } from "../orchestrator.ts";
import { techcrunch, googleNews, dealroom, newsAbout, type FeedItem } from "../integrations/sources.ts";
import { domainForCompany, hunterEnabled } from "../integrations/hunter.ts";
import { fetchPage, type Page } from "../util/http.ts";
import { normalizeName, domainOf, truncate, parkedDomainReason } from "../util/text.ts";
import { llmEnabled, structured } from "../llm.ts";
import { findExistingCompany, upsertCompany } from "./memory.ts";

// ---------- extraction from headlines ----------
const VERBS = "raises|raised|secures|secured|lands|closes|closed|bags|nabs|snags|grabs|banks|scores|pulls in|picks up|announces|completes|attracts|receives|rakes in|gets";
const STOP = new Set(["a", "an", "the", "this", "how", "why", "what", "these", "three", "two", "four", "five", "exclusive", "report", "startup", "startups"]);

export function parseStage(text: string): string | null {
  const pre = text.match(/\bpre-?series\s+([a-h])\b/i);
  if (pre) return `Pre-Series ${pre[1].toUpperCase()}`;
  const m = text.match(/\b(pre-?seed|seed|series\s+([a-h])(?=\b|\d|\+)|growth round)/i);
  if (!m) return null;
  if (m[2]) return `Series ${m[2].toUpperCase()}`;
  return /pre-?seed/i.test(m[1]) ? "Pre-seed" : /seed/i.test(m[1]) ? "Seed" : "Growth";
}
export function parseAmount(text: string): string | null {
  const m = text.match(/(?:US)?[$€£₹]\s?\d[\d.,]*\s?(?:[mbk]\b|mn\b|million|billion|crore|cr\b)?/i);
  return m ? normalizeAmount(m[0]) : null;
}

/** "$34.5Million" → "$34.5M"; a bare "$8" (unit lost) is completed from the news text, or dropped. */
export function normalizeAmount(raw: string | null | undefined, context = ""): string | null {
  if (!raw) return null;
  const m = String(raw).replace(/\s+/g, " ").trim().match(/^((?:US)?[$€£₹]|USD |EUR |GBP |INR )?\s?(\d[\d.,]*)\s?(k|m|mn|b|bn|million|billion|crore|cr)?\b/i);
  if (!m) return null;
  let [, cur = "$", num, unit] = m;
  cur = { "USD ": "$", "EUR ": "€", "GBP ": "£", "INR ": "₹" }[cur.toUpperCase()] || cur.replace(/^US/, "");
  if (!unit && Number(num.replace(/,/g, "")) < 1000) {
    // The unit was lost ("$8"): look for the same figure with its unit in the headline or snippet.
    const esc = num.replace(/[.]/g, "\\.");
    const again = context.match(new RegExp(`[$€£₹]\\s?${esc}\\s?(k|m|mn|b|bn|million|billion|crore|cr)\\b`, "i"));
    if (!again) return null;
    unit = again[1];
  }
  const u = !unit ? "" : /^(m|mn|million)$/i.test(unit) ? "M" : /^(b|bn|billion)$/i.test(unit) ? "B" : /^k$/i.test(unit) ? "K" : " crore";
  return `${cur}${num}${u}`;
}

function plausibleName(seg: string): string | null {
  let s = seg.trim().replace(/^exclusive:\s*/i, "").replace(/^.*?[’']s\s+(?=[A-Z0-9])/, "");
  let tokens = s.split(/\s+/).filter(Boolean);
  // "London-based X", "Y Combinator-backed X" → X
  const lastDescr = tokens.map((t) => /-(based|born|backed|headquartered|founded|led)$/i.test(t)).lastIndexOf(true);
  if (lastDescr >= 0) tokens = tokens.slice(lastDescr + 1);
  while (tokens.length > 1 && /^(fintech|insurtech|healthtech|edtech|proptech|legaltech|regtech|agritech|deeptech|cleantech|martech|saas|b2b|ai|cybersecurity|startup|unicorn)$/i.test(tokens[0])) tokens = tokens.slice(1);
  // A long clause ("Aussie expat who sold his last startup to AWS") is not a name,
  // unless the name follows a descriptor ("AI security startup Foo Labs").
  if (tokens.length > 5) {
    const k = tokens.map((t, i) => /^(startup|company|platform|firm|maker|provider|developer|unicorn|scaleup|scale-up)$/i.test(t) && /^[A-Z0-9]/.test(tokens[i + 1] || "")).lastIndexOf(true);
    if (k < 0) return null;
    tokens = tokens.slice(k + 1);
  }
  // Keep the last run of capitalised tokens ("AI security startup Foo Labs" → "Foo Labs").
  let end = tokens.length;
  let startIdx = end;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (/^[A-Z0-9][\w.&'’-]*$/.test(tokens[i]) || /^[a-z]+[A-Z][\w]*$/.test(tokens[i])) startIdx = i;
    else break;
  }
  const name = tokens.slice(startIdx, end).join(" ").replace(/[,:;]+$/, "");
  if (!name || name.length < 2 || name.split(" ").length > 4 || !/[a-z]/i.test(name)) return null;
  if (STOP.has(name.toLowerCase())) return null;
  return name;
}

export function nameFromHeadline(title: string): string | null {
  const m = title.match(new RegExp(`^(.*?)\\s+(?:${VERBS})\\b`, "i"));
  if (!m) return null;
  const pre = m[1];
  const segs = pre.split(/,\s*/);
  return plausibleName(segs[0]) || (segs.length > 1 ? plausibleName(segs[segs.length - 1]) : null);
}

type Extracted = { item: FeedItem; company: string; stage: string | null; amount: string | null; what: string | null; customer: string; delivery: string; quote: string; by: "rules" | "llm" };

async function extractCompanies(items: FeedItem[], ctx: TaskCtx): Promise<Extracted[]> {
  const out: Extracted[] = [];
  const llmItems: FeedItem[] = [];
  for (const it of items) {
    if (it.dealroom) {
      out.push({ item: it, company: it.dealroom.name, stage: it.dealroom.stage ? parseStage(it.dealroom.stage) || it.dealroom.stage : null, amount: it.dealroom.amount, what: it.dealroom.tagline, customer: it.dealroom.b2b ? "businesses" : "unclear", delivery: "software", quote: it.snippet, by: "rules" });
    } else llmItems.push(it);
  }
  if (llmEnabled() && llmItems.length) {
    const Schema = z.object({
      items: z.array(z.object({
        index: z.number().int(),
        is_single_company_funding_news: z.boolean(),
        company: z.string().nullable(),
        round: z.string().nullable().describe("The round exactly as stated, e.g. 'Series B'; null if not stated"),
        amount: z.string().nullable(),
        what_they_do: z.string().nullable(),
        customers: z.enum(["businesses", "consumers", "mixed", "unclear"]),
        delivery: z.enum(["software", "hardware", "services", "biotech_health", "financial_product", "energy", "fund_or_investor", "other", "unclear"]),
        quote: z.string().describe("Verbatim phrase from the item supporting the above"),
      })),
    });
    for (let i = 0; i < llmItems.length; i += 40) {
      const batch = llmItems.slice(i, i + 40);
      try {
        const r = await structured({
          agent: "discovery_agent",
          effort: "low",
          system: "You extract startup funding announcements from news items. Use only the text given; never add facts from memory. If an item is not about one company raising money, set is_single_company_funding_news=false.",
          prompt: batch.map((it, j) => `[${j}] ${it.title}\n${truncate(it.snippet, 700)}`).join("\n\n"),
          schema: Schema,
        });
        for (const x of r.items) {
          const it = batch[x.index];
          if (!it || !x.is_single_company_funding_news || !x.company) continue;
          out.push({ item: it, company: x.company, stage: x.round ? parseStage(x.round) || x.round : parseStage(it.title + " " + it.snippet), amount: x.amount, what: x.what_they_do, customer: x.customers, delivery: x.delivery, quote: x.quote, by: "llm" });
        }
        continue;
      } catch (e: any) {
        ctx.log(`Groq extraction failed for a batch, using headline rules: ${e.message}`, null, "warn");
      }
      for (const it of batch) pushRule(it, out);
    }
  } else for (const it of llmItems) pushRule(it, out);
  return out;
}

function pushRule(it: FeedItem, out: Extracted[]) {
  const company = nameFromHeadline(it.title);
  if (!company) return;
  out.push({ item: it, company, stage: parseStage(it.title + " " + it.snippet), amount: parseAmount(it.title) || parseAmount(it.snippet), what: null, customer: "unclear", delivery: "unclear", quote: it.title, by: "rules" });
}

// ---------- domain resolution ----------
function labelMatches(domain: string, norm: string) {
  const label = domain.split(".")[0].replace(/^(get|try|use|join|go)/, "").replace(/(hq|app|ai|io)$/, "").replace(/[^a-z0-9]/g, "");
  const n = norm.replace(/(hq|app|ai|io)$/, "");
  return label.length >= 3 && (label === n || label.includes(n) || n.includes(label));
}

async function homepageMentions(domain: string, name: string): Promise<Page | null> {
  try {
    const p = await fetchPage(`https://${domain}`, { timeoutMs: 10000 });
    if (parkedDomainReason(p)) return null; // "acme.com is for sale" names the company too
    const hay = (p.title + " " + p.text.slice(0, 4000)).toLowerCase();
    const first = name.toLowerCase().split(" ")[0];
    return hay.includes(name.toLowerCase()) || (first.length >= 4 && hay.includes(first)) ? p : null;
  } catch {
    return null;
  }
}

/**
 * Is the company at this homepage the one in the funding news? Same-name companies are common
 * (axis.com is a camera maker, not the Egyptian payments startup "Axis"), so guessed domains are checked.
 * Returns null when Groq is unavailable: the caller then keeps the domain, marked as inferred.
 */
export async function sameCompany(name: string, items: { title: string; snippet?: string }[], page: Page): Promise<{ same: boolean; why: string } | null> {
  if (!llmEnabled()) return null;
  try {
    return await structured({
      agent: "discovery_agent",
      effort: "low",
      system: "You check whether a website belongs to the company described in funding news. Judge from what each says the company does, where it operates and its size (a Series A-C startup vs a long-established corporation). Same name alone proves nothing. If the homepage gives too little to tell, answer same=true.",
      prompt: `FUNDING NEWS about "${name}":\n${items.slice(0, 4).map((it) => `- ${it.title} ${truncate(it.snippet || "", 300)}`).join("\n")}\n\nHOMEPAGE ${page.url}\nTitle: ${page.title}\n${truncate(page.text, 1500)}`,
      schema: z.object({ same: z.boolean(), why: z.string() }),
    });
  } catch {
    return null;
  }
}

async function resolveDomain(name: string, items: FeedItem[]): Promise<{ domain: string | null; how: string; page: Page | null; rejected?: string[] } | null> {
  const norm = normalizeName(name);
  const rejected: string[] = [];
  const check = async (d: string, page: Page) => {
    const v = await sameCompany(name, items, page);
    if (v && !v.same) rejected.push(`${d}: ${v.why}`);
    return !v || v.same;
  };
  for (const it of items) {
    if (it.dealroom?.website) {
      const d = domainOf(it.dealroom.website);
      if (d) return { domain: d, how: "Dealroom website field", page: null };
    }
  }
  for (const it of items) {
    for (const l of it.outboundLinks || []) {
      const d = domainOf(l.href);
      if (d && (labelMatches(d, norm) || normalizeName(l.text) === norm)) {
        const page = await homepageMentions(d, name);
        if (page) return { domain: d, how: `linked from the ${it.publisher || it.source} article`, page };
      }
    }
  }
  if (hunterEnabled()) {
    try {
      const d = await domainForCompany(name);
      if (d) {
        const page = await homepageMentions(d, name);
        if (page && (await check(d, page))) return { domain: d, how: "Hunter.io company lookup, homepage confirmed", page };
      }
    } catch {}
  }
  const base = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const guess of [`${base}.com`, `${base}.ai`, `${base}.io`, `get${base}.com`, `${base}.co`, `${base}hq.com`, `try${base}.com`]) {
    const page = await homepageMentions(guess, name);
    if (page && (await check(guess, page))) return { domain: guess, how: `candidate domain ${guess} — homepage names the company (inferred, please confirm)`, page };
  }
  return rejected.length ? { domain: null, how: "", page: null, rejected } : null;
}

// ---------- Stage 1 ----------
const B2B = [/\bsaas\b/i, /\bb2b\b/i, /\bplatform\b/i, /\bsoftware\b/i, /\benterprises?\b/i, /\bfor (?:teams|businesses|companies|enterprises|developers)\b/i, /\bAPIs?\b/, /\bworkflows?\b/i, /\bautomation\b/i, /\bcustomers? include\b/i, /\bbook a demo\b|\brequest a demo\b|\bget a demo\b|\btalk to sales\b|\bcontact sales\b/i, /\bintegrat(?:es|ions?)\b/i, /\bdashboard\b/i, /\bcloud\b/i, /\bdevelopers?\b/i, /\bSOC ?2\b/i, /\bcyber ?security\b|\bsecurity (?:platform|teams?|operations)\b/i, /\bAI agents? (?:for|that)\b/i, /\b(?:data|developer|observability|identity) (?:platform|infrastructure|tools?)\b/i, /\benterprise-grade\b|\bfor (?:banks|insurers|hospitals|sales teams|finance teams|IT teams|security teams|legal teams|HR teams)\b/i];
const NOT_B2B = [/\bconsumers?\b/i, /\bbiotech|therapeutics|clinical trial|drug discovery\b/i, /\bnuclear|solar|battery|batteries|energy storage|power plant\b/i, /\bhardware|chips?|semiconductor|satellites?|rockets?|robots?\b/i, /\breal estate\b/i, /\bventure (?:firm|fund)|\bnew fund\b|\bVC firm\b|\blimited partners\b/i, /\brestaurants?|grocery|fashion|apparel|beauty brand|d2c|direct-to-consumer\b/i, /\bdating app|fitness app|game studio\b/i, /\blender|lending|mortgage|credit card\b/i, /\bEVs?\b|\belectric vehicles?\b/i];

/**
 * `text` is everything read about the company; `core` is what describes the company itself
 * (headlines, page title, meta description, top of homepage). Counter-indicators only count
 * from `core`: a research or news product mentions "semiconductors" without being a chip maker.
 */
export function categoryCheck(text: string, hint?: { customer?: string; delivery?: string }, core = text) {
  const pos = B2B.filter((r) => r.test(text)).map((r) => (text.match(r) || [""])[0]);
  const neg = NOT_B2B.filter((r) => r.test(core)).map((r) => (core.match(r) || [""])[0]);
  let pass = (pos.length >= 3 && neg.length < pos.length / 2) || (pos.length >= 2 && neg.length === 0);
  if (hint?.delivery && !["software", "unclear"].includes(hint.delivery)) pass = false;
  if (hint?.customer === "consumers") pass = false;
  if (hint?.delivery === "software" && (hint.customer === "businesses" || hint.customer === "mixed") && pos.length >= 1 && neg.length <= pos.length) pass = true;
  return { pass, positives: [...new Set(pos.map((p) => p.toLowerCase()))].slice(0, 8), negatives: [...new Set(neg.map((p) => p.toLowerCase()))].slice(0, 6) };
}

type Cand = {
  norm: string; name: string; items: FeedItem[]; ex: Extracted[];
  stage: string | null; amount: string | null; what: string | null;
  domain?: string; domainHow?: string; page?: Page | null;
};

function evaluateStage1(c: Cand, stages: string[]) {
  const stageEvidence = c.ex.find((e) => e.stage)?.quote || c.items[0]?.title || "";
  const stagePass = Boolean(c.stage && stages.includes(c.stage));
  const hint = c.ex.find((e) => e.by === "llm") || c.ex[0];
  const text = [...c.items.map((i) => `${i.title}. ${i.snippet}`), c.what || "", c.page ? `${c.page.title}\n${c.page.text.slice(0, 6000)}` : ""].join("\n");
  const core = [...c.items.map((i) => i.title), c.what || "", c.page ? `${c.page.title}\n${c.page.text.slice(0, 1200)}` : ""].join("\n");
  const cat = categoryCheck(text, { customer: hint?.customer, delivery: hint?.delivery }, core);
  const reasons: string[] = [];
  reasons.push(stagePass ? `Funding stage ${c.stage} is within ${stages.join("/")}.` : c.stage ? `Funding stage ${c.stage} is outside ${stages.join("/")}.` : "Funding stage is not stated in the sources found.");
  const noSite = !c.page ? (c.domain ? "" : " The official website could not be confirmed, so only the news text was checked.") : "";
  reasons.push(
    (cat.pass
      ? `B2B software/SaaS indicators: ${cat.positives.join(", ")}${hint?.by === "llm" ? ` (the model read the news as ${hint.customer}-facing ${hint.delivery})` : ""}.`
      : `Not clearly B2B software/SaaS${cat.positives.length ? ` (indicators: ${cat.positives.join(", ")})` : ""}${cat.negatives.length ? `; counter-indicators: ${cat.negatives.join(", ")}` : ""}${hint?.by === "llm" ? `; news describes ${hint.customer}-facing ${hint.delivery}` : ""}.`) + (cat.pass ? "" : noSite),
  );
  return {
    pass: stagePass && cat.pass,
    stage: { pass: stagePass, value: c.stage, evidence: stageEvidence },
    category: { pass: cat.pass, positives: cat.positives, negatives: cat.negatives, homepage_checked: Boolean(c.page) },
    reasons,
  };
}

function sourceRefs(c: Cand) {
  return c.items.map((i) => ({ source: i.source, url: i.url, title: i.title, snippet: truncate(i.snippet, 400), published_at: i.publishedAt ? new Date(i.publishedAt).toISOString() : null }));
}

async function mapLimit<T, R>(arr: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(arr.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, arr.length) }, async () => {
    while (i < arr.length) {
      const k = i++;
      out[k] = await fn(arr[k]);
    }
  }));
  return out;
}

// ---------- the agent ----------
async function discover(ctx: TaskCtx) {
  const s = getSettings().discovery;
  const runId = ctx.runId!;
  const errors: string[] = [];
  const [tc, gn, dr] = await Promise.all([techcrunch(s.lookbackDays), googleNews(s.googleNewsQueries, s.lookbackDays), dealroom(s.lookbackDays, s.stages)]);
  errors.push(...tc.errors, ...gn.errors, ...dr.errors);
  const sourceStats = {
    techcrunch: { items: tc.items.length, errors: tc.errors.length },
    google_news: { items: gn.items.length, errors: gn.errors.length },
    dealroom: dr.skipped ? { skipped: dr.skipped } : { items: dr.items.length, errors: dr.errors.length },
  };
  ctx.log(`Collected ${tc.items.length} TechCrunch, ${gn.items.length} Google News, ${dr.items.length} Dealroom items`, { sourceStats, errors });

  // Same story syndicated in several Google News queries → keep one item per URL/title.
  const seen = new Set<string>();
  const items = [...dr.items, ...tc.items, ...gn.items].filter((it) => {
    const k = it.url + "|" + it.title.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const extracted = await extractCompanies(items, ctx);

  // Merge duplicates: one candidate per normalised company name.
  const byName = new Map<string, Cand>();
  for (const e of extracted) {
    const norm = normalizeName(e.company);
    if (!norm) continue;
    const c = byName.get(norm) || { norm, name: e.company.trim(), items: [], ex: [], stage: null, amount: null, what: null };
    if (!c.items.some((i) => i.url === e.item.url)) c.items.push(e.item);
    c.ex.push(e);
    c.stage = c.stage || e.stage;
    c.amount = c.amount || normalizeAmount(e.amount, `${e.item.title} ${e.item.snippet}`);
    c.what = c.what || e.what;
    byName.set(norm, c);
  }
  const cands = [...byName.values()];
  ctx.log(`${extracted.length} funding mentions → ${cands.length} unique companies after de-duplication`);

  // Only resolve websites for companies whose stage already passes (saves requests), most-covered
  // and newest first, and stop as soon as the shortlist is full: a scan visits only as many company
  // websites as it needs to find `shortlistSize` new companies.
  const stageOk = cands
    .filter((c) => c.stage && s.stages.includes(c.stage))
    .sort((a, b) => b.items.length - a.items.length || Date.parse(b.items[0]?.publishedAt || "0") - Date.parse(a.items[0]?.publishedAt || "0"));
  const found = new Set<string>();
  let next = 0;
  while (next < stageOk.length && found.size < s.shortlistSize) {
    const batch = stageOk.slice(next, next + (s.shortlistSize - found.size));
    next += batch.length;
    await mapLimit(batch, 4, async (c) => {
      const r = await resolveDomain(c.name, c.items);
      if (r) Object.assign(c, { domain: r.domain, domainHow: r.how, page: r.page, rejectedSites: r.rejected });
    });
    for (const c of batch) {
      if (c.domain && !found.has(c.domain) && !existingCustomer(c.domain) && !findExistingCompany(c.domain, c.name) && evaluateStage1(c, s.stages).pass) found.add(c.domain);
    }
  }
  for (const c of stageOk.slice(next)) (c as any).notChecked = true;
  if (next < stageOk.length) ctx.log(`Shortlist of ${s.shortlistSize} filled; ${stageOk.length - next} other funded companies were not checked`);
  // Domain-level de-duplication (two names, same site).
  const byDomain = new Map<string, Cand>();
  for (const c of stageOk) {
    if (!c.domain) continue;
    const prev = byDomain.get(c.domain);
    if (prev) {
      prev.items.push(...c.items.filter((i) => !prev.items.some((p) => p.url === i.url)));
      prev.ex.push(...c.ex);
      (c as any).mergedInto = prev.name;
    } else byDomain.set(c.domain, c);
  }

  let shortlisted = 0;
  const ranked = cands
    .map((c) => ({ c, s1: evaluateStage1(c, s.stages) }))
    .sort((a, b) => Number(b.s1.pass) - Number(a.s1.pass) || b.c.items.length - a.c.items.length || Date.parse(b.c.items[0]?.publishedAt || "0") - Date.parse(a.c.items[0]?.publishedAt || "0"));
  for (const { c, s1 } of ranked) {
    let decision = "rejected";
    let reason = s1.reasons.filter((_, i) => (i === 0 ? !s1.stage.pass : !s1.category.pass)).join(" ");
    let companyId: number | null = null;
    if ((c as any).notChecked) {
      decision = "over_limit";
      reason = `Not checked: this scan stops after ${s.shortlistSize} new companies. Promote it to research it now.`;
    } else if ((c as any).mergedInto) {
      decision = "duplicate";
      reason = `Same website as ${(c as any).mergedInto}; merged.`;
    } else if (s1.pass && !c.domain) {
      decision = "rejected";
      reason = "Passed Stage 1 but no official website could be confirmed. Add it manually to proceed.";
      if ((c as any).rejectedSites?.length) reason += ` Ruled out as a different company: ${(c as any).rejectedSites.join("; ")}`;
    } else if (s1.pass && existingCustomer(c.domain)) {
      decision = "rejected";
      reason = customerReason(existingCustomer(c.domain)!);
    } else if (s1.pass) {
      const existing = findExistingCompany(c.domain!, c.name);
      if (existing) {
        decision = "already_tracked";
        reason = `Already in the database (status: ${existing.status}).`;
        if (existing.domain !== c.domain) reason += ` Same name but a different website (${c.domain} here, ${existing.domain} stored): check that the stored site is the company in the news.`;
        companyId = existing.id;
      } else if (shortlisted >= s.shortlistSize) {
        decision = "over_limit";
        reason = `Qualified, but this scan's shortlist of ${s.shortlistSize} is full. Promote it to research it now.`;
      } else {
        const r = upsertCompany({
          name: c.name, domain: c.domain!, website: `https://${c.domain}`, description: c.what || c.page?.text.split("\n")[0]?.slice(0, 300) || null,
          category: "B2B software/SaaS", funding_stage: c.stage, funding_amount: c.amount, stage1: { ...s1, domain_resolution: c.domainHow }, runId, sources: sourceRefs(c),
        });
        companyId = r.id;
        shortlisted++;
        decision = "shortlisted";
        reason = s1.reasons.join(" ");
        ctx.enqueue({ agent: "research_agent", companyId: r.id, key: `research:${r.id}:run${runId}`, maxAttempts: 6 });
      }
    }
    insert("candidates", {
      run_id: runId, name: c.name, norm_name: c.norm, domain: c.domain ?? null, website: c.domain ? `https://${c.domain}` : null,
      funding_stage: c.stage, funding_amount: c.amount, description: c.what, category: s1.category.pass ? "B2B software/SaaS" : null,
      sources: sourceRefs(c), stage1: { ...s1, domain_resolution: c.domainHow ?? null }, decision, decision_reason: reason, company_id: companyId,
    });
  }
  const summary = { sourceStats, items: items.length, mentions: extracted.length, unique: cands.length, stagePassed: stageOk.length, shortlisted, errors: errors.slice(0, 10) };
  const prev = parseJSON(get<{ summary: string }>("SELECT summary FROM runs WHERE id=?", [runId])?.summary, {});
  update("runs", runId, { summary: { ...prev, ...summary } });
  ctx.log(`Shortlisted ${shortlisted} new companies`, summary);
  return summary;
}

/** Growth Lead pasted websites: same Stage 1 rubric, but every passing site is kept (no cap). */
async function manualIntake(ctx: TaskCtx) {
  const s = getSettings().discovery;
  const runId = ctx.runId!;
  const urls: string[] = ctx.input?.urls || [];
  let shortlisted = 0;
  await mapLimit(urls, 3, async (raw) => {
    const domain = domainOf(raw);
    if (!domain) {
      insert("candidates", { run_id: runId, name: raw, norm_name: normalizeName(raw), decision: "rejected", decision_reason: "Not a valid website URL.", sources: [] });
      return;
    }
    let page: Page | null = null;
    try {
      page = await fetchPage(`https://${domain}`);
    } catch (e: any) {
      ctx.log(`Could not load ${domain}: ${e.message}`, null, "warn");
    }
    const ogName = page?.title?.split(/[|\-–—:]/)[0]?.trim();
    const name = (ogName && ogName.length <= 40 ? ogName : null) || domain.split(".")[0].replace(/^\w/, (x) => x.toUpperCase());
    const news = await newsAbout(name).catch(() => [] as FeedItem[]);
    const relevant = news.filter((n) => normalizeName(n.title).includes(normalizeName(name)));
    const stage = relevant.map((n) => parseStage(n.title + " " + n.snippet)).find(Boolean) || null;
    const c: Cand = { norm: normalizeName(name), name, items: relevant, ex: relevant.map((n) => ({ item: n, company: name, stage: parseStage(n.title), amount: parseAmount(n.title), what: null, customer: "unclear", delivery: "unclear", quote: n.title, by: "rules" as const })), stage, amount: relevant.map((n) => parseAmount(n.title)).find(Boolean) || null, what: null, domain, domainHow: "provided by the Growth Lead", page };
    const s1 = evaluateStage1(c, s.stages);
    const existing = findExistingCompany(domain, name);
    let decision = s1.pass ? "shortlisted" : "rejected";
    let companyId: number | null = null;
    let reason = s1.reasons.join(" ");
    if (existingCustomer(domain)) {
      decision = "rejected";
      reason = customerReason(existingCustomer(domain)!);
    } else if (existing) {
      decision = "already_tracked";
      reason = `Already in the database (status: ${existing.status}).`;
      companyId = existing.id;
    } else if (s1.pass) {
      const r = upsertCompany({ name, domain, website: `https://${domain}`, description: page?.text.split("\n")[0]?.slice(0, 300) || null, category: "B2B software/SaaS", funding_stage: stage, funding_amount: c.amount, stage1: s1, runId, origin: "manual", sources: [{ source: "manual", url: `https://${domain}`, title: "Provided by the Growth Lead" }, ...sourceRefs(c)] });
      companyId = r.id;
      shortlisted++;
      ctx.enqueue({ agent: "research_agent", companyId: r.id, key: `research:${r.id}:run${runId}`, maxAttempts: 6 });
    }
    insert("candidates", { run_id: runId, name, norm_name: c.norm, domain, website: `https://${domain}`, funding_stage: stage, funding_amount: c.amount, description: page?.title ?? null, sources: [{ source: "manual", url: `https://${domain}` }, ...sourceRefs(c)], stage1: s1, decision, decision_reason: reason, company_id: companyId });
  });
  update("runs", runId, { summary: { submitted: urls.length, shortlisted } });
  return { submitted: urls.length, shortlisted };
}

/** Human override from the dashboard: research a candidate Stage 1 rejected or the cap excluded. */
export function promoteCandidate(candidateId: number, runId: number, domainOverride?: string): number {
  const cand = get<any>("SELECT * FROM candidates WHERE id=?", [candidateId]);
  if (!cand) throw new Error("candidate not found");
  const domain = domainOf(domainOverride || cand.domain || "");
  if (!domain) throw new Error("A website is needed to research this company. Enter its domain.");
  const s1 = { ...parseJSON(cand.stage1, {}), override: { by: "growth_lead", at: new Date().toISOString(), note: `Promoted manually (was: ${cand.decision})` } };
  const r = upsertCompany({ name: cand.name, domain, website: `https://${domain}`, description: cand.description, funding_stage: cand.funding_stage, funding_amount: cand.funding_amount, stage1: s1, runId, origin: "manual", sources: parseJSON(cand.sources, []) });
  update("candidates", candidateId, { decision: "shortlisted", decision_reason: `Promoted by the Growth Lead. Original decision: ${cand.decision} — ${cand.decision_reason}`, company_id: r.id, domain });
  return r.id;
}

registerAgent("discovery_agent", discover);
registerAgent("manual_intake", manualIntake);
