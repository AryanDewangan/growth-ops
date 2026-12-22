// Discovery sources: TechCrunch RSS, Google News RSS search, Dealroom API.
import { env } from "../config.ts";
import { fetchText, htmlToPage } from "../util/http.ts";
import { decodeEntities, stripTags } from "../util/text.ts";

export type FeedItem = {
  source: "techcrunch" | "google_news" | "dealroom";
  title: string;
  url: string;
  snippet: string;
  publishedAt: string | null;
  publisher?: string;
  outboundLinks?: { href: string; text: string }[]; // links inside the article body (TechCrunch only)
  dealroom?: { name: string; website: string | null; stage: string | null; amount: string | null; tagline: string | null; b2b: boolean | null };
};

function tag(xml: string, name: string): string | null {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : null;
}

export function parseRss(xml: string): { title: string; link: string; description: string; content: string; pubDate: string | null; publisher: string | null }[] {
  const items: any[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const it = m[1];
    items.push({
      title: stripTags(tag(it, "title") || ""),
      link: decodeEntities((tag(it, "link") || "").trim()),
      description: decodeEntities(tag(it, "description") || ""),
      content: decodeEntities(tag(it, "content:encoded") || ""),
      pubDate: tag(it, "pubDate")?.trim() || null,
      publisher: tag(it, "source") ? stripTags(tag(it, "source")!) : null,
    });
  }
  return items;
}

function withinDays(pub: string | null, days: number) {
  if (!pub) return true;
  const t = Date.parse(pub);
  return Number.isNaN(t) || Date.now() - t <= days * 86400000;
}

const TC_FEEDS = [
  "https://techcrunch.com/category/venture/feed/",
  "https://techcrunch.com/category/startups/feed/",
  "https://techcrunch.com/category/enterprise/feed/",
  "https://techcrunch.com/category/security/feed/",
];

export async function techcrunch(lookbackDays: number): Promise<{ items: FeedItem[]; errors: string[] }> {
  const items: FeedItem[] = [];
  const errors: string[] = [];
  for (const feed of TC_FEEDS) {
    try {
      const r = await fetchText(feed, { accept: "application/rss+xml, application/xml" });
      for (const it of parseRss(r.body)) {
        if (!withinDays(it.pubDate, lookbackDays)) continue;
        const html = it.content || it.description;
        const page = htmlToPage(`<body>${html}</body>`, it.link);
        items.push({
          source: "techcrunch",
          title: it.title,
          url: it.link,
          snippet: page.text.slice(0, 1500),
          publishedAt: it.pubDate,
          publisher: "TechCrunch",
          outboundLinks: page.links.filter((l) => !/techcrunch\.com|wp\.com|twitter\.com|x\.com|linkedin\.com|facebook\.com|youtube\.com|crunchbase\.com|bit\.ly/i.test(l.href)),
        });
      }
    } catch (e: any) {
      errors.push(`${feed}: ${e.message}`);
    }
  }
  return { items, errors };
}

export async function googleNews(queries: string[], lookbackDays: number): Promise<{ items: FeedItem[]; errors: string[] }> {
  const items: FeedItem[] = [];
  const errors: string[] = [];
  for (const q of queries) {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:${lookbackDays}d`)}&hl=en-US&gl=US&ceid=US:en`;
    try {
      const r = await fetchText(url, { accept: "application/rss+xml", respectRobots: false });
      for (const it of parseRss(r.body)) {
        // Titles look like "Acme raises $20M Series B - Publisher"
        const publisher = it.publisher || it.title.split(" - ").pop() || null;
        const title = it.publisher && it.title.endsWith(` - ${it.publisher}`) ? it.title.slice(0, -(it.publisher.length + 3)) : it.title.replace(/ - [^-]+$/, "");
        items.push({ source: "google_news", title, url: it.link, snippet: stripTags(it.description).slice(0, 500), publishedAt: it.pubDate, publisher: publisher || undefined });
      }
    } catch (e: any) {
      errors.push(`Google News "${q}": ${e.message}`);
    }
  }
  return { items, errors };
}

/** Company search for an individual name (used for manual URLs to find the latest round). */
export async function newsAbout(company: string): Promise<FeedItem[]> {
  const { items } = await googleNews([`"${company}" (raises OR funding OR "Series A" OR "Series B" OR "Series C")`], 365);
  return items.slice(0, 8);
}

/**
 * Dealroom companies API. Requires DEALROOM_API_KEY (Basic auth, key as username).
 * Field names follow Dealroom's public API docs; adjust DEALROOM_* env if your plan differs.
 */
export async function dealroom(lookbackDays: number, stages: string[]): Promise<{ items: FeedItem[]; errors: string[]; skipped?: string }> {
  if (!env.dealroomKey) return { items: [], errors: [], skipped: "DEALROOM_API_KEY not set" };
  const since = new Date(Date.now() - lookbackDays * 86400000).toISOString().slice(0, 10);
  const body = {
    form_data: {
      must: {
        last_funding_round_types: stages.map((s) => s.toLowerCase()),
        last_funding_date: { from: since },
        client_focus: ["business"],
        revenue_models: ["saas"],
      },
    },
    fields: "name,website_url,tagline,last_funding,client_focus,revenue_models,path",
    limit: 50,
    offset: 0,
  };
  try {
    const res = await fetch(process.env.DEALROOM_URL || "https://api.dealroom.co/api/v1/companies", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Basic " + Buffer.from(env.dealroomKey + ":").toString("base64") },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) return { items: [], errors: [`Dealroom HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`] };
    const data: any = await res.json();
    const items: FeedItem[] = (data.items || []).map((c: any) => ({
      source: "dealroom",
      title: `${c.name}: ${c.last_funding?.round ?? "funding"}`,
      url: c.path ? `https://app.dealroom.co/companies/${c.path}` : c.website_url,
      snippet: c.tagline || "",
      publishedAt: c.last_funding?.date || null,
      publisher: "Dealroom",
      dealroom: {
        name: c.name,
        website: c.website_url || null,
        stage: c.last_funding?.round || null,
        amount: c.last_funding?.amount ? `${c.last_funding.currency || "$"}${c.last_funding.amount}` : null,
        tagline: c.tagline || null,
        b2b: Array.isArray(c.client_focus) ? c.client_focus.includes("business") : null,
      },
    }));
    return { items, errors: [] };
  } catch (e: any) {
    return { items: [], errors: [`Dealroom: ${e.message}`] };
  }
}
