// Polite HTTP: honest user agent, timeouts, robots.txt, and HTML-to-text.
import * as cheerio from "cheerio";
import { env } from "../config.ts";

export class FetchError extends Error {
  status: number;
  kind: "blocked" | "not_found" | "robots" | "network" | "http";
  constructor(message: string, status: number, kind: FetchError["kind"]) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

const robotsCache = new Map<string, { disallow: string[]; allow: string[] } | null>();

export async function robotsAllows(url: URL): Promise<boolean> {
  const origin = url.origin;
  if (!robotsCache.has(origin)) {
    let rules: { disallow: string[]; allow: string[] } | null = null;
    try {
      const res = await fetch(origin + "/robots.txt", { headers: { "user-agent": env.userAgent }, signal: AbortSignal.timeout(8000) });
      if (res.ok) rules = parseRobots(await res.text());
    } catch {
      rules = null;
    }
    robotsCache.set(origin, rules);
  }
  const rules = robotsCache.get(origin);
  if (!rules) return true;
  const p = url.pathname + url.search;
  const longest = (list: string[]) => list.filter((r) => r && robotsMatch(p, r)).reduce((m, r) => Math.max(m, r.length), -1);
  return longest(rules.allow) >= longest(rules.disallow);
}

function robotsMatch(pathname: string, rule: string): boolean {
  const re = new RegExp("^" + rule.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
  return re.test(pathname);
}

/** Rules for "*" (we don't claim to be any named bot). */
export function parseRobots(txt: string) {
  const disallow: string[] = [];
  const allow: string[] = [];
  let applies = false;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const [k, ...rest] = line.split(":");
    const key = k.trim().toLowerCase();
    const val = rest.join(":").trim();
    if (key === "user-agent") {
      if (!lastWasAgent) applies = false;
      if (val === "*") applies = true;
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!applies) continue;
    if (key === "disallow" && val) disallow.push(val);
    if (key === "allow" && val) allow.push(val);
  }
  return { disallow, allow };
}

export async function fetchText(url: string, opts: { timeoutMs?: number; accept?: string; respectRobots?: boolean; headers?: Record<string, string> } = {}): Promise<{ url: string; status: number; body: string; contentType: string }> {
  const u = new URL(url);
  if (opts.respectRobots !== false && !(await robotsAllows(u))) {
    throw new FetchError(`robots.txt disallows ${u.pathname}`, 0, "robots");
  }
  let res: Response;
  try {
    res = await fetch(u, {
      headers: { "user-agent": env.userAgent, accept: opts.accept || "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8", ...(opts.headers || {}) },
      redirect: "follow",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
    });
  } catch (e: any) {
    throw new FetchError(`network error: ${e?.cause?.code || e?.message || e}`, 0, "network");
  }
  const body = await res.text().catch(() => "");
  if (res.status === 403 || res.status === 429 || /Attention Required! \| Cloudflare|cf-chl|captcha/i.test(body.slice(0, 3000))) {
    throw new FetchError(`blocked (${res.status}) — site refuses automated access`, res.status, "blocked");
  }
  if (res.status === 404 || res.status === 410) throw new FetchError(`not found (${res.status})`, res.status, "not_found");
  if (!res.ok) throw new FetchError(`HTTP ${res.status}`, res.status, "http");
  return { url: res.url || u.toString(), status: res.status, body, contentType: res.headers.get("content-type") || "" };
}

export async function fetchJSON<T = any>(url: string, opts: { timeoutMs?: number; headers?: Record<string, string>; respectRobots?: boolean } = {}): Promise<T> {
  const r = await fetchText(url, { ...opts, accept: "application/json", respectRobots: opts.respectRobots ?? false });
  try {
    return JSON.parse(r.body) as T;
  } catch {
    throw new FetchError("invalid JSON", r.status, "http");
  }
}

export type Page = { url: string; title: string; text: string; links: { href: string; text: string }[]; via?: "firecrawl" };

export function htmlToPage(html: string, baseUrl: string): Page {
  const $ = cheerio.load(html);
  const links: { href: string; text: string }[] = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") || "";
    try {
      const abs = new URL(href, baseUrl).toString();
      links.push({ href: abs, text: $(el).text().replace(/\s+/g, " ").trim().slice(0, 120) });
    } catch {}
  });
  const title = $("title").first().text().trim();
  const metaDesc = $('meta[name="description"]').attr("content") || $('meta[property="og:description"]').attr("content") || "";
  $("script,style,noscript,svg,iframe,template").remove();
  // Inline elements get a space and block-level elements a line break, so words don't fuse together.
  $("span,a,strong,em,b,i,small,label,button").each((_, el) => {
    $(el).append(" ");
  });
  $("p,div,li,h1,h2,h3,h4,h5,h6,section,article,br,tr,td,th,header,footer,nav").each((_, el) => {
    $(el).append("\n");
  });
  const body = $("body").text();
  const text = [metaDesc, body]
    .join("\n")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return { url: baseUrl, title, text, links };
}

export async function fetchPage(url: string, opts: { timeoutMs?: number } = {}): Promise<Page> {
  const r = await fetchText(url, opts);
  return htmlToPage(r.body, r.url);
}
