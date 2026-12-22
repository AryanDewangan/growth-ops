import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-fc-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.FIRECRAWL_API_KEY = "fc-test-not-real";
const { crawlSite, websiteDetail } = await import("../src/agents/research.ts");
const { markdownToText, creditsThisMonth } = await import("../src/integrations/firecrawl.ts");
const { saveSettings } = await import("../src/config.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const html = (body: string, title = "Site") => new Response(`<html><head><title>${title}</title></head><body>${body}</body></html>`, { status: 200, headers: { "content-type": "text/html" } });
const long = (s: string) => `<p>${s}</p>` + "<p>We help finance teams close the books faster with automation, integrations and dashboards for growing companies.</p>".repeat(6);
const fcPage = (url: string, md: string, links: string[] = []) => new Response(JSON.stringify({ success: true, data: { markdown: md, links, metadata: { title: "From Firecrawl", url, sourceURL: url, statusCode: 200 } } }), { status: 200 });

type Call = { url: string; init: any };
function mockWeb(site: (url: string) => Response | null, opts: { robots?: string } = {}) {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/robots.txt")) return opts.robots ? new Response(opts.robots, { status: 200 }) : new Response("", { status: 404 });
    if (url.startsWith("https://api.firecrawl.dev/v2/team/credit-usage")) return new Response(JSON.stringify({ success: true, data: { remainingCredits: 950, planCredits: 1000, billingPeriodStart: null, billingPeriodEnd: null } }), { status: 200 });
    if (url.startsWith("https://api.firecrawl.dev/v2/scrape")) {
      const target = JSON.parse(init.body).url as string;
      if (target.includes("/security")) return fcPage(target, "## Security\nWe are **SOC 2 Type II** certified. [Read the report](https://x.example/r)\n![logo](https://x.example/l.png)\n" + "Data is encrypted at rest with AES-256 and in transit with TLS 1.2 or higher. ".repeat(4));
      return fcPage(target, "# Acme\nThe compliance platform for finance teams. Book a demo.\n| Plan | Price |\n|---|---|\n| Enterprise | Contact sales |", [target.replace(/\/$/, "") + "/security", "https://elsewhere.example/blog/post"]);
    }
    return site(url) ?? new Response("not found", { status: 404 });
  }) as any;
  return { calls, restore: () => (globalThis.fetch = real), fcScrapes: () => calls.filter((c) => c.url.includes("api.firecrawl.dev/v2/scrape")) };
}

test("markdown becomes plain lines, keeping link text and dropping images and table rules", () => {
  const t = markdownToText("# Title\nWe are **SOC 2** certified. [Report](https://a.b)\n![x](https://a.b/i.png)\n|---|---|\n| Enterprise | Contact sales |");
  assert.equal(t, "Title\nWe are SOC 2 certified. Report\nEnterprise Contact sales");
});

test("a site that blocks us is read through Firecrawl, with the key in a Bearer header", async () => {
  const m = mockWeb((url) => (url.includes("blocked.example") ? new Response("Forbidden", { status: 403 }) : null));
  try {
    const site = await crawlSite("blocked.example", 5, { enabled: true, maxPages: 4 });
    assert.equal(site.pages[0].via, "firecrawl");
    assert.match(site.pages[0].text, /compliance platform for finance teams/);
    const first = m.fcScrapes()[0];
    assert.equal(first.init.headers.authorization, "Bearer fc-test-not-real");
    const body = JSON.parse(first.init.body);
    assert.deepEqual(body.formats, ["markdown", "links"]);
    assert.equal(body.onlyMainContent, false);
    // The linked /security page was blocked too, so it also came through Firecrawl.
    assert.ok(site.pages.some((p) => p.url.endsWith("/security") && /SOC 2 Type II/.test(p.text)));
    // Guessed paths that the site never linked to cost no credits.
    assert.ok(m.fcScrapes().every((c) => /blocked\.example\/(security)?$/.test(JSON.parse(c.init.body).url.replace(/\/$/, "")) || JSON.parse(c.init.body).url === "https://blocked.example/"));
    assert.match(websiteDetail(site), /via Firecrawl/);
    assert.equal(creditsThisMonth(), m.fcScrapes().length);
  } finally {
    m.restore();
  }
});

test("a readable site never touches Firecrawl", async () => {
  const before = creditsThisMonth();
  const m = mockWeb((url) => (url === "https://plain.example/" ? html(long("Plain Co is a SaaS platform for teams.")) : null));
  try {
    const site = await crawlSite("plain.example", 5, { enabled: true, maxPages: 4 });
    assert.equal(site.pages.length, 1);
    assert.equal(site.pages[0].via, undefined);
    assert.equal(m.fcScrapes().length, 0);
    assert.equal(creditsThisMonth(), before);
  } finally {
    m.restore();
  }
});

test("a JavaScript shell homepage is read through Firecrawl", async () => {
  const m = mockWeb((url) => (url === "https://spa.example/" ? html('<div id="root"></div><a href="/security">Security</a>', "Spa") : null));
  try {
    const site = await crawlSite("spa.example", 5, { enabled: true, maxPages: 4 });
    assert.equal(site.pages[0].via, "firecrawl");
    assert.ok(m.fcScrapes().length >= 1);
  } finally {
    m.restore();
  }
});

test("robots.txt is respected: a disallowed site is never sent to Firecrawl", async () => {
  const m = mockWeb(() => null, { robots: "User-agent: *\nDisallow: /" });
  try {
    const site = await crawlSite("private.example", 5, { enabled: true, maxPages: 4 });
    assert.equal(site.pages.length, 0);
    assert.equal(m.fcScrapes().length, 0);
  } finally {
    m.restore();
  }
});

test("the monthly budget stops Firecrawl and the reason is reported", async () => {
  saveSettings({ research: { firecrawl: { enabled: true, monthlyCreditBudget: creditsThisMonth(), maxPagesPerSite: 4 } } } as any);
  const m = mockWeb((url) => (url.includes("capped.example") ? new Response("Forbidden", { status: 403 }) : null));
  try {
    const site = await crawlSite("capped.example", 5, { enabled: true, maxPages: 4 });
    assert.equal(m.fcScrapes().length, 0);
    assert.equal(site.pages.length, 0);
    assert.match(site.firecrawl.skipped || "", /budget/);
    assert.match(websiteDetail(site), /Firecrawl not used: .*budget/);
  } finally {
    m.restore();
    saveSettings({ research: { firecrawl: { enabled: true, monthlyCreditBudget: 900, maxPagesPerSite: 4 } } } as any);
  }
});

test("the per-company cap limits Firecrawl pages", async () => {
  const m = mockWeb((url) => (url.includes("capone.example") ? new Response("Forbidden", { status: 403 }) : null));
  try {
    await crawlSite("capone.example", 10, { enabled: true, maxPages: 1 });
    assert.equal(m.fcScrapes().length, 1);
  } finally {
    m.restore();
  }
});

test("parked and for-sale domains are recognised; real company pages are not", async () => {
  const { parkedDomainReason } = await import("../src/util/text.ts");
  const p = (text: string, url = "https://x.example/", title = "") => parkedDomainReason({ url, title, text });
  assert.ok(p("Aurascape.com is for sale. Buy now for USD 495000 or contact the seller through NamePros."));
  assert.ok(p("EdgeCom.com - a great premium domain available for sale."));
  assert.ok(p("Make an offer on this domain today"));
  assert.ok(p("anything", "https://www.hugedomains.com/domain_profile.cfm?d=acme.com"));
  assert.ok(p("Welcome", "https://sedo.com/search/details/?domain=acme.com"));
  assert.equal(p("Aurascape | The AI Security Company. AI governance and compliance for the enterprise. Book a demo."), null);
  assert.equal(p("Acme sells software that helps teams buy and sell used equipment. Pricing. Contact sales."), null);
  assert.equal(p("Our platform makes your data available for analysis in minutes."), null);
});

test("a parked homepage stops the crawl before any Firecrawl credit is spent", async () => {
  const thin = new Response(`<html><head><title>parked.example</title></head><body>parked.example is for sale</body></html>`, { status: 200, headers: { "content-type": "text/html" } });
  const m = mockWeb((url) => (url.includes("parked.example") ? thin.clone() : null));
  try {
    const site = await crawlSite("parked.example", 5, { enabled: true, maxPages: 4 });
    assert.equal(site.pages.length, 0);
    assert.match(site.parked!, /is for sale/);
    assert.equal(m.fcScrapes().length, 0, "a thin parked page must not trigger the Firecrawl fallback");
    assert.match(websiteDetail(site), /^Parked domain: .*confirm the real website/);
  } finally {
    m.restore();
  }
});

test("a parked website holds the company for review whatever it scores", async () => {
  const { scoreSignals, decide } = await import("../src/agents/qualification.ts");
  const facts = { websiteOk: false, websiteParked: "the page says “x.com is for sale”", jobSourcesOk: 0, fundingStage: null, fundingDate: null, openRoles: 0 };
  const d = decide(scoreSignals([], facts), facts);
  assert.equal(d.decision, "needs_review");
  assert.match(d.reasons[0], /parked domain/);
});
