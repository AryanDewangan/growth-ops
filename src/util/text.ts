export function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

export function stripTags(s: string): string {
  return decodeEntities(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

const SUFFIXES = /\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|gmbh|sa|sas|bv|ag|plc|pte|pvt|private|technologies|technology|labs|hq)\b\.?/g;
export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/&/g, " and ").replace(SUFFIXES, " ").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, "");
}

export function domainOf(urlOrDomain: string): string | null {
  if (!urlOrDomain) return null;
  let s = urlOrDomain.trim();
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const h = new URL(s).hostname.toLowerCase().replace(/^www\./, "");
    if (!h.includes(".")) return null;
    return h;
  } catch {
    return null;
  }
}

export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Paragraph-aware sentence split for emails (keeps greeting/sign-off lines separate). */
export function emailSentences(body: string): string[] {
  return body
    .split(/\n+/)
    .flatMap((line) => splitSentences(line))
    .filter((s) => s.length > 0);
}

export function wordCount(s: string): number {
  return (s.match(/\b[\w'’-]+\b/g) || []).length;
}

/** Word-level edit distance normalised by the longer text: 0 = unchanged, 1 = fully rewritten. */
export function editRatio(a: string, b: string): number {
  const x = a.split(/\s+/).filter(Boolean);
  const y = b.split(/\s+/).filter(Boolean);
  if (!x.length && !y.length) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.round((prev[y.length] / Math.max(x.length, y.length)) * 1000) / 1000;
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

export function businessDaysAfter(fromIso: string, days: number): Date {
  const d = new Date(fromIso);
  let added = 0;
  while (added < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    const ist = new Date(d.getTime() + 330 * 60000);
    const wd = ist.getUTCDay();
    if (wd !== 0 && wd !== 6) added++;
  }
  return d;
}

// Domain marketplaces and parking services a parked domain redirects to.
const PARKING_HOSTS = /(^|\.)(sedo\.com|afternic\.com|dan\.com|hugedomains\.com|namepros\.com|atom\.com|squadhelp\.com|brandbucket\.com|undeveloped\.com|domainmarket\.com|buydomains\.com|parkingcrew\.net|bodis\.com|above\.com|sav\.com|domainagents\.com|efty\.com|uniregistry\.com)$/i;
const PARKED_PHRASES: RegExp[] = [
  /\b[a-z0-9-]+\.[a-z]{2,}\s+(?:is|may be)\s+for\s+sale\b/i,
  /\bthis domain (?:name )?(?:is|may be) (?:for sale|available)\b/i,
  /\b(?:buy|purchase|make an offer (?:on|for)|inquire about|get) (?:this|the) domain\b/i,
  /\bpremium domain\b.{0,60}\b(?:for sale|available)\b|\bdomain\b.{0,40}\bavailable for (?:sale|purchase)\b/i,
  /\bbuy now for (?:USD|US\$|\$|EUR|€)\s?[\d,]+/i,
  /\b(?:domain parking|parked (?:free|domain)|this (?:web )?page is parked)\b/i,
  /\b(?:the )?domain owner\b.{0,60}\b(?:sell|offer)\b/i,
];

/**
 * Why a homepage looks like a parked or for-sale domain rather than a company's site, or null.
 * Checks the final host (marketplace redirects) and the title and top of the page.
 */
export function parkedDomainReason(page: { url: string; title?: string | null; text: string }): string | null {
  try {
    const host = new URL(page.url).hostname.replace(/^www\./, "");
    if (PARKING_HOSTS.test(host)) return `redirects to the domain marketplace ${host}`;
  } catch {}
  const top = `${page.title || ""}\n${page.text.slice(0, 2000)}`;
  for (const re of PARKED_PHRASES) {
    const m = top.match(re);
    if (m) return `the page says “${m[0].trim().slice(0, 80)}”`;
  }
  return null;
}
