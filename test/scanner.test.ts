import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-scan-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.HUNTER_API_KEY = "test-key-not-real";
const { stageCheck, b2bCheck, headcountCheck, companyTypeCheck, assessFit, discoverFilters } = await import("../src/agents/icpScan.ts");
const hunter = await import("../src/integrations/hunter.ts");
const { DEFAULT_SETTINGS } = await import("../src/config.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const STAGES = ["Series A", "Series B", "Series C"];
const firmo = (o: any = {}) => ({ name: "Acme", domain: "acme.example", description: null, foundedYear: null, industry: null, sector: null, tags: [], employees: null, employeesRange: null, country: null, city: null, companyType: null, raised: null, annualRevenue: null, tech: [], funding: [], linkedin: null, ...o });
const ev = (signal: string, strength: string, source_type = "website") => ({ signal, strength, source_type, verification: "verified", quote: `${signal} ${strength} ${source_type}`, reason: "", url: "https://acme.example/security", title: "", extracted_by: "rules" });

test("funding stage: Hunter first, then news, and unknown is never guessed", () => {
  const h = stageCheck(STAGES, { stage: "Series B", date: "2026-10-01" }, null);
  assert.equal(h.status, "pass");
  assert.equal(h.source, "hunter");
  const n = stageCheck(STAGES, null, { stage: "Seed", url: "https://news.example/a", title: "Acme raises $3M seed" });
  assert.equal(n.status, "fail");
  assert.equal(n.url, "https://news.example/a");
  const u = stageCheck(STAGES, null, null);
  assert.equal(u.status, "unknown");
  assert.equal(u.value, null);
  const cplus = stageCheck(STAGES, { stage: "Series C+", date: null }, null);
  assert.equal(cplus.status, "pass");
  assert.match(cplus.detail, /Series D/);
});

test("headcount and company type use Hunter's values and the configured range", () => {
  assert.equal(headcountCheck(firmo({ employees: 120 }), 20, 1000).status, "pass");
  assert.equal(headcountCheck(firmo({ employees: 4000 }), 20, 1000).status, "fail");
  assert.equal(headcountCheck(null, 20, 1000).status, "unknown");
  assert.equal(companyTypeCheck(firmo({ companyType: "public company" }), DEFAULT_SETTINGS.scanner.excludeCompanyTypes).status, "fail");
  assert.equal(companyTypeCheck(firmo({ companyType: "privately held" }), DEFAULT_SETTINGS.scanner.excludeCompanyTypes).status, "pass");
});

test("B2B check accepts a software industry from Hunter and rejects consumer counter-signals", () => {
  const ok = b2bCheck("Book a demo. Our platform integrates with your workflows.", "Acme — compliance platform for teams", firmo({ industry: "Software Development" }), 3);
  assert.equal(ok.status, "pass");
  const no = b2bCheck("Shop our new fashion collection for consumers.", "Acme fashion for consumers", firmo({ industry: "Retail Apparel and Fashion" }), 3);
  assert.equal(no.status, "fail");
  assert.equal(b2bCheck("", "", null, 0).status, "unknown");
});

test("verdict: a failed check means not a fit; strong signals with unknown stage go to review", () => {
  const strong = [ev("security", "strong"), ev("compliance", "strong"), ev("enterprise", "strong"), ev("hiring", "moderate", "greenhouse"), ev("cloud", "strong")];
  const coverage = { websiteOk: true, jobSourcesOk: 1 };
  const pass = (key: string) => ({ key, label: key, status: "pass", value: key === "funding_stage" ? "Series B" : "x", detail: "", source: "hunter" });
  const fit = assessFit({ name: "Acme", checks: [pass("funding_stage"), pass("b2b_software"), pass("headcount"), pass("company_type")] as any, evidence: strong as any, coverage, fundingDate: new Date(Date.now() - 60 * 86400000).toISOString(), openRoles: 6 });
  assert.equal(fit.verdict, "icp_fit");
  assert.ok(fit.score >= 70);
  assert.equal(fit.stage2.model, "course-100");
  const seed = assessFit({ name: "Acme", checks: [{ ...pass("funding_stage"), status: "fail", label: "Funding stage", detail: "Seed: outside" }, pass("b2b_software")] as any, evidence: strong as any, coverage });
  assert.equal(seed.verdict, "not_fit");
  assert.match(seed.reasons[0], /Funding stage/);
  const unknownStage = assessFit({ name: "Acme", checks: [{ ...pass("funding_stage"), status: "unknown", label: "Funding stage", value: null }, pass("b2b_software")] as any, evidence: strong as any, coverage });
  assert.equal(unknownStage.verdict, "needs_review");
  const weak = assessFit({ name: "Acme", checks: [pass("funding_stage"), pass("b2b_software")] as any, evidence: [ev("enterprise", "weak")] as any, coverage });
  assert.equal(weak.verdict, "not_fit");
});

test("Discover filters follow Hunter's documented shapes", () => {
  const f = discoverFilters(DEFAULT_SETTINGS.scanner, "B2B SaaS in Europe", 10);
  assert.equal(f.query, "B2B SaaS in Europe");
  assert.deepEqual(f.headcount, ["11-50", "51-200", "201-500", "501-1000"]);
  assert.deepEqual(f.funding?.series, ["series_a", "series_b", "series_c+"]);
  assert.match(f.funding?.date?.from || "", /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(f.keywords?.match, "any");
  assert.ok(f.company_type?.exclude?.includes("public company"));
  assert.ok(f.limit! <= 100 && f.limit! >= 10);
  assert.equal(f.headquarters_location, undefined);
  const withCountries = discoverFilters({ ...DEFAULT_SETTINGS.scanner, hunter: { ...DEFAULT_SETTINGS.scanner.hunter, countries: ["us", "GB"] } });
  assert.deepEqual(withCountries.headquarters_location, { include: [{ country: "US" }, { country: "GB" }] });
});

test("Hunter client: key in the header, Discover and enrichment parsed, credits counted", async () => {
  const calls: { url: string; init: any }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({ url, init });
    if (url.includes("missing.example")) return new Response(JSON.stringify({ errors: [{ id: "not_found" }] }), { status: 404 });
    if (url.includes("/discover")) return new Response(JSON.stringify({ data: [{ domain: "Acme.example", organization: "Acme", emails_count: { personal: 12, generic: 3, total: 15 } }], meta: { results: 1, limit: 30, offset: 0, filters: { industry: {} } } }), { status: 200 });
    if (url.includes("/companies/find")) return new Response(JSON.stringify({ data: { name: "Acme", domain: "acme.example", category: { industry: "Software Development", sector: "Information Technology" }, metrics: { employees: "51-200", raised: 25000000 }, geo: { country: "India", city: "Bengaluru" }, company_type: "privately held", tech: ["react"], fundingRounds: [{ series: "series_b", amount: 20000000, date: "2026-09-10" }, { series: "series_a", date: "2025-02-01" }] } }), { status: 200, headers: { "x-credits-used": "0.2" } });
    return new Response("{}", { status: 404 });
  }) as any;
  try {
    const d = await hunter.discover({ industry: { include: ["Software Development"] }, limit: 30 });
    assert.equal(d.companies[0].domain, "acme.example");
    assert.equal(d.companies[0].emails.personal, 12);
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["X-API-KEY"], "test-key-not-real");
    assert.ok(!calls[0].url.includes("test-key-not-real"), "API key must not be in the URL");
    assert.deepEqual(JSON.parse(calls[0].init.body).industry, { include: ["Software Development"] });

    const f = await hunter.companyEnrichment("acme.example");
    assert.equal(f!.industry, "Software Development");
    assert.equal(f!.employees, 126);
    assert.equal(f!.employeesRange, "51-200");
    assert.equal(f!.funding[0].stage, "Series B");
    assert.equal(f!.funding[1].stage, "Series A");
    assert.equal(hunter.creditsUsed["companies/find"], 0.2);
    assert.equal(await hunter.companyEnrichment("missing.example"), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("series names normalise from Hunter's slugs", () => {
  assert.equal(hunter.normalizeSeries("series_c+"), "Series C+");
  assert.equal(hunter.normalizeSeries("SERIES_A"), "Series A");
  assert.equal(hunter.normalizeSeries("pre_seed"), "Pre-seed");
  assert.equal(hunter.normalizeSeries(null), null);
});

test("company name comes from the title part that matches the domain", async () => {
  const { nameFromTitle } = await import("../src/agents/icpScan.ts");
  assert.equal(nameFromTitle("API engineering for your agents | Postman", "postman.com"), "Postman");
  assert.equal(nameFromTitle("Linear – Plan and build products", "linear.app"), "Linear");
  assert.equal(nameFromTitle("Welcome to our site", "acme.io"), "Acme");
});

test("Hunter search end to end: Discover → rows → scans → verdicts, tracked domains skipped", async () => {
  const { startHunterSearch } = await import("../src/agents/icpScan.ts");
  const { drain } = await import("../src/orchestrator.ts");
  const { all, insert, get } = await import("../src/db.ts");
  await import("../src/app.ts");
  insert("companies", { name: "Tracked Co", domain: "tracked.example", website: "https://tracked.example", status: "discovered" });
  const realFetch = globalThis.fetch;
  let discoverBody: any = null;
  globalThis.fetch = (async (url: string, init: any) => {
    if (url.includes("api.hunter.io/v2/discover")) {
      discoverBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ data: [
        { domain: "tracked.example", organization: "Tracked Co", emails_count: { personal: 1, generic: 0, total: 1 } },
        { domain: "fitco.example", organization: "FitCo", emails_count: { personal: 9, generic: 2, total: 11 } },
        { domain: "bigco.example", organization: "BigCo", emails_count: { personal: 40, generic: 5, total: 45 } },
      ], meta: { results: 3, limit: 30, offset: 0, filters: { industry: {}, headcount: [] } } }), { status: 200 });
    }
    if (url.includes("companies/find") && url.includes("fitco")) return new Response(JSON.stringify({ data: { name: "FitCo", domain: "fitco.example", category: { industry: "Software Development" }, metrics: { employees: 140 }, company_type: "privately held", fundingRounds: [{ series: "series_b", date: "2026-08-01" }] } }), { status: 200 });
    if (url.includes("companies/find") && url.includes("bigco")) return new Response(JSON.stringify({ data: { name: "BigCo", domain: "bigco.example", category: { industry: "Software Development" }, metrics: { employees: 9000 }, company_type: "public company" } }), { status: 200 });
    return new Response("not found", { status: 404 });
  }) as any;
  try {
    const runId = startHunterSearch({ limit: 5 });
    await drain(60000);
    assert.ok(discoverBody.industry.include.includes("Software Development"));
    const rows = all<any>("SELECT * FROM icp_scans WHERE run_id=? ORDER BY domain", [runId]);
    assert.deepEqual(rows.map((r) => r.domain), ["bigco.example", "fitco.example"], "already-tracked domain is skipped");
    const big = rows.find((r) => r.domain === "bigco.example");
    assert.equal(big.verdict, "not_fit");
    assert.match(big.summary, /Headcount|Company type/);
    const fit = rows.find((r) => r.domain === "fitco.example");
    assert.equal(fit.status, "done");
    const checks = JSON.parse(fit.checks);
    assert.equal(checks.find((c: any) => c.key === "funding_stage").value, "Series B");
    assert.equal(checks.find((c: any) => c.key === "headcount").status, "pass");
    // The website can't be read in this test, so there is no evidence: never a fit on firmographics alone.
    assert.notEqual(fit.verdict, "icp_fit");
    const r = get<any>("SELECT summary, status FROM runs WHERE id=?", [runId]);
    assert.equal(JSON.parse(r.summary).skippedTracked, 1);
    assert.equal(r.status, "succeeded");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Hunter credit cap: credits are counted from Hunter's header and calls stop at the cap", async () => {
  const { saveSettings } = await import("../src/config.ts");
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    calls.push(url);
    const free = url.includes("/discover") || url.includes("/account");
    return new Response(JSON.stringify({ data: url.includes("/discover") ? [] : { emails: [], domain: "acme.example", status: "valid" } }), { status: 200, headers: free ? {} : { "x-credits-used": url.includes("email-verifier") ? "0.5" : "1" } });
  }) as any;
  try {
    const start = hunter.hunterCreditsThisMonth();
    saveSettings({ contact: { hunterMonthlyCreditCap: start + 2 } } as any);
    await hunter.domainSearch("acme.example");
    await hunter.verifyEmail("a@acme.example");
    assert.equal(hunter.hunterCreditsThisMonth() - start, 1.5);
    // 1.5 used of 2: another domain search (1 credit) would pass the cap, so it never reaches Hunter.
    const before = calls.length;
    await assert.rejects(() => hunter.domainSearch("acme.example"), (e: any) => e.code === "budget" && e.retryable === false && /cap is reached/.test(e.message));
    assert.equal(calls.length, before, "a capped call must not be sent");
    // A 0.5 verification still fits, and free calls are never blocked.
    await hunter.verifyEmail("b@acme.example");
    await hunter.discover({ query: "x" });
    await assert.rejects(() => hunter.verifyEmail("c@acme.example"), /cap is reached/);
  } finally {
    globalThis.fetch = real;
    saveSettings({ contact: { hunterMonthlyCreditCap: 40 } } as any);
  }
});
