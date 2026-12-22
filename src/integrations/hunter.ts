// Hunter.io API v2: Discover (company search), company enrichment, domain search, email
// finder, email verifier, account credits. The key goes in the X-API-KEY header, never the URL.
import { env, getSettings } from "../config.ts";
import { get, run } from "../db.ts";

const BASE = "https://api.hunter.io/v2";

export type HunterPerson = {
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  position: string | null;
  seniority: string | null;
  department: string | null;
  confidence: number | null;
  linkedin: string | null;
  verification_status: string | null;
  sources: { uri: string }[];
};

export function hunterEnabled() {
  return Boolean(env.hunterKey);
}

/** Credits Hunter reports as used, per endpoint, since the process started (X-Credits-Used header). */
export const creditsUsed: Record<string, number> = {};

// ---------- monthly credit cap ----------
// The app counts what Hunter reports as used (X-Credits-Used) per calendar month and stops
// before a call that could take it past Settings → contact.hunterMonthlyCreditCap.
const month = () => new Date().toISOString().slice(0, 7);
/** Most a call can cost. Discover and account are free. */
export const CREDIT_COST: Record<string, number> = { "domain-search": 1, "email-finder": 1, "email-verifier": 0.5, "companies/find": 0.2, combined: 0.2 };

export function hunterCreditsThisMonth(): number {
  return get<{ credits: number }>("SELECT credits FROM scraper_usage WHERE month=? AND provider='hunter'", [month()])?.credits ?? 0;
}
function recordCredits(credits: number) {
  run(
    "INSERT INTO scraper_usage (month, provider, credits, calls) VALUES (?, 'hunter', ?, 1) ON CONFLICT(month, provider) DO UPDATE SET credits=scraper_usage.credits+excluded.credits, calls=scraper_usage.calls+1",
    [month(), credits],
  );
}
export function hunterCap(): number {
  return Number(getSettings().contact.hunterMonthlyCreditCap ?? 40);
}
/** Why a paid Hunter call can't run, or null when it can. */
export function hunterBudgetBlock(endpoint: string): string | null {
  const cost = CREDIT_COST[endpoint.split("?")[0]] ?? 0;
  if (!cost) return null;
  const used = hunterCreditsThisMonth();
  const cap = hunterCap();
  if (used + cost > cap) return `this month's Hunter credit cap is reached (${Math.round(used * 10) / 10} of ${cap} credits used; change it in Settings)`;
  return null;
}

async function call<T>(endpoint: string, params: Record<string, string | number | undefined>, body?: any): Promise<T> {
  const blocked = hunterBudgetBlock(endpoint);
  if (blocked) {
    const err: any = new Error(`Hunter ${endpoint} skipped: ${blocked}`);
    err.retryable = false;
    err.code = "budget";
    throw err;
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const res = await fetch(`${BASE}/${endpoint}${qs.size ? "?" + qs : ""}`, {
    method: body ? "POST" : "GET",
    headers: { "X-API-KEY": env.hunterKey, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const used = Number(res.headers.get("x-credits-used") || 0);
  if (used) {
    creditsUsed[endpoint] = (creditsUsed[endpoint] || 0) + used;
    recordCredits(used);
  }
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 404) return { data: null } as T;
  if (!res.ok) {
    const e0 = json?.errors?.[0];
    const detail = e0?.details || e0?.id || res.statusText;
    const err: any = new Error(`Hunter ${endpoint} failed (${res.status}): ${detail}`);
    err.status = res.status;
    err.code = e0?.id;
    err.retryable = res.status === 429 || res.status >= 500 || res.status === 202;
    throw err;
  }
  return json as T;
}

/** Everyone Hunter knows at a domain (title, seniority, email, confidence). */
// The free plan returns at most 10 people per search (asking for more fails with a 400).
// seniority / department narrow those 10 to the people who matter (e.g. executives only).
export async function domainSearch(domain: string, limit = 10, filters: { seniority?: string; department?: string } = {}): Promise<{ organization: string | null; pattern: string | null; people: HunterPerson[] }> {
  const r: any = await call("domain-search", { domain, limit, type: "personal", seniority: filters.seniority, department: filters.department });
  const d = r?.data || {};
  return {
    organization: d.organization ?? null,
    pattern: d.pattern ?? null,
    people: (d.emails || []).map((e: any) => ({
      email: e.value ?? null,
      first_name: e.first_name ?? null,
      last_name: e.last_name ?? null,
      position: e.position ?? null,
      seniority: e.seniority ?? null,
      department: e.department ?? null,
      confidence: e.confidence ?? null,
      linkedin: e.linkedin ?? null,
      verification_status: e.verification?.status ?? null,
      sources: (e.sources || []).map((s: any) => ({ uri: s.uri })),
    })),
  };
}

/** Most likely email for a named person at a domain. */
export async function emailFinder(domain: string, firstName: string, lastName: string): Promise<{ email: string | null; score: number | null; position: string | null; verification_status: string | null; sources: { uri: string }[] }> {
  const r: any = await call("email-finder", { domain, first_name: firstName, last_name: lastName });
  const d = r?.data || {};
  return {
    email: d.email ?? null,
    score: d.score ?? null,
    position: d.position ?? null,
    verification_status: d.verification?.status ?? null,
    sources: (d.sources || []).map((s: any) => ({ uri: s.uri })),
  };
}

/** Deliverability check. status: valid | invalid | accept_all | webmail | disposable | unknown */
export async function verifyEmail(email: string): Promise<{ status: string | null; result: string | null; score: number | null }> {
  const r: any = await call("email-verifier", { email });
  const d = r?.data || {};
  return { status: d.status ?? null, result: d.result ?? null, score: d.score ?? null };
}

/** Resolve a company name to its domain (Hunter accepts `company` on domain-search). */
export async function domainForCompany(company: string): Promise<string | null> {
  const r: any = await call("domain-search", { company, limit: 1 });
  return r?.data?.domain ?? null;
}

// ---------- company search (Discover) and enrichment ----------

/** Body for POST /v2/discover. Funding, technology, year_founded and offset need a paid plan;
 *  Hunter ignores paid filters on a free plan (meta.filters shows what it applied). */
export type DiscoverFilters = {
  query?: string;
  headquarters_location?: { include?: Record<string, string>[]; exclude?: Record<string, string>[] };
  industry?: { include?: string[]; exclude?: string[] };
  headcount?: string[];
  company_type?: { include?: string[]; exclude?: string[] };
  keywords?: { include?: string[]; exclude?: string[]; match?: "any" | "all" };
  technology?: { include?: string[]; exclude?: string[]; match?: "any" | "all" };
  funding?: { series?: string[]; amount?: { from?: number; to?: number }; date?: { from?: string; to?: string } };
  organization?: { exclude?: { domain?: string[] } };
  limit?: number;
};
export type DiscoverResult = { domain: string; organization: string | null; emails: { personal: number; generic: number; total: number } };

/** Companies matching the filters. Free (no credits). */
export async function discover(filters: DiscoverFilters): Promise<{ companies: DiscoverResult[]; applied: any; results: number }> {
  const r: any = await call("discover", {}, filters);
  return {
    companies: (r?.data || []).filter((d: any) => d?.domain).map((d: any) => ({
      domain: String(d.domain).toLowerCase(),
      organization: d.organization ?? null,
      emails: { personal: d.emails_count?.personal ?? 0, generic: d.emails_count?.generic ?? 0, total: d.emails_count?.total ?? 0 },
    })),
    applied: r?.meta?.filters ?? null,
    results: r?.meta?.results ?? 0,
  };
}

export type Firmographics = {
  name: string | null; domain: string; description: string | null; foundedYear: number | null;
  industry: string | null; sector: string | null; tags: string[];
  employees: number | null; employeesRange: string | null; country: string | null; city: string | null;
  companyType: string | null; raised: number | null; annualRevenue: string | null;
  tech: string[]; funding: { stage: string | null; amount: number | null; date: string | null; raw: string }[];
  linkedin: string | null;
};

const SERIES_LABEL: Record<string, string> = { pre_seed: "Pre-seed", seed: "Seed", pre_series_a: "Pre-Series A", series_a: "Series A", pre_series_b: "Pre-Series B", series_b: "Series B", pre_series_c: "Pre-Series C", "series_c+": "Series C+" };

/** "series_b", "Series B", "SERIES_B" → "Series B"; anything else is kept as written. */
export function normalizeSeries(v: string | null | undefined): string | null {
  if (!v) return null;
  const k = String(v).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (SERIES_LABEL[k]) return SERIES_LABEL[k];
  const m = k.match(/^series_([a-h])$/);
  return m ? `Series ${m[1].toUpperCase()}` : String(v).trim();
}

function employeesOf(m: any): { n: number | null; range: string | null } {
  const raw = m?.employees ?? m?.employeesCount ?? null;
  if (typeof raw === "number") return { n: raw, range: m?.employeesRange ?? null };
  if (typeof raw === "string") {
    const r = raw.match(/(\d[\d,]*)\s*[-–]\s*(\d[\d,]*)/);
    if (r) {
      const lo = Number(r[1].replace(/,/g, "")), hi = Number(r[2].replace(/,/g, ""));
      return { n: Math.round((lo + hi) / 2), range: raw };
    }
    const one = Number(raw.replace(/[^\d]/g, ""));
    return { n: one || null, range: raw };
  }
  return { n: typeof m?.employeesCount === "number" ? m.employeesCount : null, range: m?.employeesRange ?? null };
}

/** Hunter's field shape for funding rounds isn't documented in detail, so read it defensively. */
export function fundingOf(rounds: any): Firmographics["funding"] {
  if (!Array.isArray(rounds)) return [];
  return rounds.map((r: any) => {
    const stage = normalizeSeries(r?.series ?? r?.round ?? r?.roundType ?? r?.type ?? r?.name ?? null);
    const amount = typeof r?.amount === "number" ? r.amount : typeof r?.amount?.value === "number" ? r.amount.value : typeof r?.raised === "number" ? r.raised : null;
    const date = r?.date ?? r?.announcedOn ?? r?.announced_on ?? null;
    return { stage, amount, date: date ? String(date).slice(0, 10) : null, raw: JSON.stringify(r).slice(0, 300) };
  }).sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
}

/** Firmographics for one domain (Company Enrichment, 0.2 credit). null when Hunter has nothing. */
export async function companyEnrichment(domain: string): Promise<Firmographics | null> {
  const r: any = await call("companies/find", { domain });
  const d = r?.data;
  if (!d) return null;
  const emp = employeesOf(d.metrics);
  return {
    name: d.name ?? null, domain: d.domain ?? domain, description: d.description ?? null, foundedYear: d.foundedYear ?? null,
    industry: d.category?.industry ?? d.category?.subIndustry ?? null, sector: d.category?.sector ?? null, tags: Array.isArray(d.tags) ? d.tags.slice(0, 12) : [],
    employees: emp.n, employeesRange: emp.range, country: d.geo?.country ?? null, city: d.geo?.city ?? null,
    companyType: d.company_type ?? d.type ?? null, raised: typeof d.metrics?.raised === "number" ? d.metrics.raised : null,
    annualRevenue: d.metrics?.estimatedAnnualRevenue ?? null,
    tech: Array.isArray(d.tech) ? d.tech.slice(0, 30) : [], funding: fundingOf(d.fundingRounds), linkedin: d.linkedin?.handle ?? null,
  };
}

/** Plan and remaining credits (free call). */
export async function account(): Promise<{ plan: string | null; resetDate: string | null; credits: { used: number; available: number; remaining: number } | null; searches: any; verifications: any }> {
  const r: any = await call("account", {});
  const d = r?.data || {};
  return { plan: d.plan_name ?? null, resetDate: d.reset_date ?? null, credits: d.requests?.credits ?? null, searches: d.requests?.searches ?? null, verifications: d.requests?.verifications ?? null };
}
