// Firecrawl (free cloud plan) as a fallback reader for company pages our own fetcher can't
// read: sites that block plain HTTP clients, or that build their content with JavaScript.
// API v2: POST /v2/scrape, GET /v2/team/credit-usage, Bearer key. Each scrape costs about
// 1 credit, so every call is counted and stops at a monthly budget kept under the free plan.
import { env, getSettings } from "../config.ts";
import { get, run } from "../db.ts";
import type { Page } from "../util/http.ts";

const BASE = "https://api.firecrawl.dev/v2";

export function firecrawlEnabled(): boolean {
  return Boolean(env.firecrawlKey) && getSettings().research.firecrawl.enabled;
}

export class FirecrawlUnavailable extends Error {}

// ---------- credit budget ----------
const month = () => new Date().toISOString().slice(0, 7);

export function creditsThisMonth(): number {
  return get<{ credits: number }>("SELECT credits FROM scraper_usage WHERE month=? AND provider='firecrawl'", [month()])?.credits ?? 0;
}
function record(credits: number) {
  run(
    "INSERT INTO scraper_usage (month, provider, credits, calls) VALUES (?, 'firecrawl', ?, 1) ON CONFLICT(month, provider) DO UPDATE SET credits=scraper_usage.credits+excluded.credits, calls=scraper_usage.calls+1",
    [month(), credits],
  );
}

let remaining: { value: number | null; at: number } = { value: null, at: 0 };

/** Remaining credits on the Firecrawl account (free call), cached for 10 minutes. */
export async function creditUsage(force = false): Promise<{ remainingCredits: number; planCredits: number; billingPeriodEnd: string | null } | null> {
  if (!env.firecrawlKey) return null;
  try {
    const res = await fetch(`${BASE}/team/credit-usage`, { headers: { authorization: `Bearer ${env.firecrawlKey}` }, signal: AbortSignal.timeout(10000) });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || !body?.data) return null;
    remaining = { value: body.data.remainingCredits ?? null, at: Date.now() };
    return { remainingCredits: body.data.remainingCredits, planCredits: body.data.planCredits, billingPeriodEnd: body.data.billingPeriodEnd ?? null };
  } catch {
    return null;
  }
}

/** Why Firecrawl can't be used right now, or null when it can. */
export async function budgetBlock(): Promise<string | null> {
  if (!env.firecrawlKey) return "FIRECRAWL_API_KEY is not set";
  const cfg = getSettings().research.firecrawl;
  if (!cfg.enabled) return "Firecrawl is turned off in Settings";
  if (creditsThisMonth() >= cfg.monthlyCreditBudget) return `this month's Firecrawl budget (${cfg.monthlyCreditBudget} credits) is used up`;
  if (Date.now() - remaining.at > 10 * 60000) await creditUsage();
  if (remaining.value !== null && remaining.value <= 5) return "the Firecrawl account is out of credits";
  return null;
}

// ---------- scrape ----------
// The free plan allows 2 requests at a time; queue the rest.
let inFlight = 0;
const waiters: (() => void)[] = [];
async function slot() {
  if (inFlight >= 2) await new Promise<void>((r) => waiters.push(r));
  inFlight++;
}
function release() {
  inFlight--;
  waiters.shift()?.();
}

/** Markdown → plain lines, keeping link text and dropping images and formatting marks. */
export function markdownToText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .split("\n")
    .map((l) => l.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/, "").replace(/(\*\*|__|\*|_|`)/g, "").replace(/\|/g, " ").replace(/^[-:\s]+$/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export type ScrapeResult = { page: Page | null; status: number | null; error: string | null };

/** Read one page through Firecrawl. Callers must check robots.txt first (Firecrawl doesn't by default). */
export async function scrape(url: string): Promise<ScrapeResult> {
  const block = await budgetBlock();
  if (block) throw new FirecrawlUnavailable(block);
  await slot();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${BASE}/scrape`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.firecrawlKey}`, "content-type": "application/json" },
        // Full page, not just the main article: SOC 2 badges and trust links often sit in the footer.
        body: JSON.stringify({ url, formats: ["markdown", "links"], onlyMainContent: false, timeout: 45000, blockAds: true }),
        signal: AbortSignal.timeout(60000),
      });
      const body: any = await res.json().catch(() => ({}));
      if (res.status === 429 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      if (res.status === 402) {
        remaining = { value: 0, at: Date.now() };
        throw new FirecrawlUnavailable("the Firecrawl account is out of credits");
      }
      if (res.status === 401 || res.status === 403 && !body?.code) throw new FirecrawlUnavailable(`Firecrawl rejected the API key (${res.status})`);
      if (!res.ok || !body?.success) {
        if (res.status >= 500 || res.status === 408) record(0);
        return { page: null, status: res.status, error: body?.error || `Firecrawl HTTP ${res.status}` };
      }
      record(1);
      const d = body.data || {};
      const m = d.metadata || {};
      const status = typeof m.statusCode === "number" ? m.statusCode : null;
      if (status && status >= 400) return { page: null, status, error: m.error || `site answered ${status}` };
      const title = Array.isArray(m.title) ? m.title[0] : m.title || "";
      const desc = Array.isArray(m.description) ? m.description[0] : m.description || "";
      const finalUrl = m.url || m.sourceURL || url;
      const text = markdownToText([desc, d.markdown || ""].join("\n"));
      const links = (Array.isArray(d.links) ? d.links : []).filter((h: any) => typeof h === "string").map((href: string) => ({ href, text: "" }));
      return { page: { url: finalUrl, title, text, links, via: "firecrawl" }, status, error: null };
    }
    return { page: null, status: 429, error: "Firecrawl rate limit" };
  } finally {
    release();
  }
}
