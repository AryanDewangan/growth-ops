import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const { nameFromHeadline, parseStage, categoryCheck } = await import("../src/agents/discovery.ts");
const { classifyTitle, peopleFromText } = await import("../src/agents/contact.ts");
const { classifyRules } = await import("../src/agents/replies.ts");
const { analyzeRules } = await import("../src/agents/learning.ts");
const { scoreSignals, decide } = await import("../src/agents/qualification.ts");
const { evidenceFromJobs } = await import("../src/agents/research.ts");
const { canMove, setStatus } = await import("../src/status.ts");
const { insert, get, once } = await import("../src/db.ts");
process.on("exit", () => rmSync(DB, { force: true }));

test("headline parsing finds the company and round", () => {
  assert.equal(nameFromHeadline("Exclusive: Crux raises $100M Series C to help finance energy"), "Crux");
  assert.equal(nameFromHeadline("AI security startup Foo Labs raises $20M"), "Foo Labs");
  assert.equal(nameFromHeadline("Goodfire, one of OpenAI’s safety auditors, raises $200M"), "Goodfire");
  assert.equal(nameFromHeadline("Recovering 99% of solar panel materials, Germany’s SOLAR MATERIALS closes €25 million Series B"), "SOLAR MATERIALS");
  assert.equal(nameFromHeadline("Three former Sequoia investors raise $335M"), null);
  assert.equal(parseStage("closes €25 million Series B round"), "Series B");
  assert.equal(parseStage("$3M seed round"), "Seed");
});

test("Stage 1 category check separates B2B SaaS from other businesses", () => {
  assert.equal(categoryCheck("Acme is a SaaS platform that automates workflows for finance teams. Book a demo. Integrations with Salesforce.").pass, true);
  assert.equal(categoryCheck("Acme builds batteries and energy storage hardware for solar farms.").pass, false);
});

test("POC hierarchy distinguishes real roles from keyword matches", () => {
  assert.deepEqual(classifyTitle("Chief Compliance Officer"), { rank: 1, label: "Chief Compliance Officer" });
  assert.equal(classifyTitle("VP, Compliance & Risk")?.rank, 2);
  assert.equal(classifyTitle("CISO")?.rank, 3);
  assert.equal(classifyTitle("Director of Information Security")?.rank, 4);
  assert.equal(classifyTitle("Co-founder & CTO")?.rank, 5);
  assert.equal(classifyTitle("Founder and CEO")?.rank, 6);
  assert.equal(classifyTitle("Compliance Analyst"), null);
  assert.equal(classifyTitle("Security Engineer"), null);
  assert.equal(classifyTitle("Executive Assistant to the CEO"), null);
  assert.equal(classifyTitle("Head of Trust & Safety"), null);
});

test("team-page parsing pairs names with titles", () => {
  const people = peopleFromText("Our team\nJane Doe\nChief Technology Officer\nJohn Smith, Head of Compliance\nCareers", "https://x.com/about");
  assert.deepEqual(people.map((p) => [p.name, p.title]), [["Jane Doe", "Chief Technology Officer"], ["John Smith", "Head of Compliance"]]);
});

test("job evidence ignores unrelated roles", () => {
  const ev = evidenceFromJobs([
    { board: "greenhouse", title: "GRC Manager", url: "u1", location: null, description: "Own our SOC 2 Type II program." },
    { board: "greenhouse", title: "Product Designer", url: "u2", location: null, description: "Design things." },
    { board: "greenhouse", title: "Enterprise Account Executive", url: "u3", location: null, description: "" },
  ]);
  assert.ok(ev.some((e) => e.signal === "hiring" && e.title === "GRC Manager" && e.strength === "strong"));
  assert.ok(!ev.some((e) => e.title === "Product Designer"));
  assert.ok(ev.some((e) => e.signal === "enterprise" && e.title === "Enterprise Account Executive"));
});

test("course rubric: six signals, 100 points, 70 qualifies, 40–69 review, under 40 drops", () => {
  const facts = { websiteOk: true, jobSourcesOk: 1, fundingStage: "Series B", fundingDate: new Date(Date.now() - 90 * 86400000).toISOString(), openRoles: 7 };
  const strong = [
    { id: 1, signal: "compliance", strength: "strong", verification: "verified", source_type: "website", url: "https://a.example/security", quote: "We are working towards SOC 2 Type II and expect our report in Q2." },
    { id: 2, signal: "enterprise", strength: "strong", verification: "verified", source_type: "website", url: "https://a.example/pricing", quote: "Enterprise plan with SSO and custom contracts" },
    { id: 3, signal: "hiring", strength: "strong", verification: "verified", source_type: "greenhouse", url: "u", quote: "Security Engineer" },
    { id: 4, signal: "cloud", strength: "strong", verification: "verified", source_type: "website", url: "u", quote: "Hosted on AWS in the EU region" },
  ];
  const r = scoreSignals(strong, facts);
  assert.deepEqual(r.scores.map((s) => s.weight), [25, 25, 15, 15, 10, 10]);
  const d = decide(r, facts);
  assert.equal(d.total, 100);
  assert.equal(d.decision, "icp_fit");
  assert.ok(r.scores.find((s) => s.signal === "compliance_intent")!.evidence_ids.includes(1), "in-progress certification is compliance intent");
  // Thin: only a weak enterprise mention → cert gap 15 + weak enterprise ≈ 23 → dropped.
  const thinFacts = { ...facts, fundingDate: null, fundingStage: null, openRoles: 0 };
  const thin = decide(scoreSignals([{ id: 5, signal: "enterprise", strength: "weak", verification: "verified", source_type: "website", url: "u", quote: "enterprises" }], thinFacts), thinFacts);
  assert.equal(thin.decision, "not_fit");
  assert.ok(thin.total < 40);
  // Inferred-only evidence counts half, so it can't auto-qualify.
  const inferred = strong.map((e) => ({ ...e, verification: "inferred" }));
  assert.notEqual(decide(scoreSignals(inferred, { ...facts, openRoles: 0, fundingDate: null }), facts).decision, "icp_fit");
});

test("Evidence Map short-circuit: an already-certified company is disqualified, 'working towards' is not", () => {
  const facts = { websiteOk: true, jobSourcesOk: 1, fundingStage: "Series B", fundingDate: null, openRoles: 6 };
  const base = [
    { id: 1, signal: "enterprise", strength: "strong", verification: "verified", source_type: "website", url: "u", quote: "Enterprise plan" },
    { id: 2, signal: "cloud", strength: "strong", verification: "verified", source_type: "website", url: "u", quote: "Runs on AWS" },
  ];
  const certified = [...base, { id: 3, signal: "compliance", strength: "strong", verification: "verified", source_type: "website", url: "https://a.example/trust", quote: "We are SOC 2 Type II certified and audited annually." }];
  const r = scoreSignals(certified, facts);
  assert.equal(r.certified?.cert, "SOC 2");
  const d = decide(r, facts);
  assert.equal(d.decision, "not_fit");
  assert.match(d.reasons[0], /Already SOC 2 certified/);
  assert.equal(r.scores.find((s) => s.signal === "certification_gap")!.points, 0);
  const iso = scoreSignals([...base, { id: 4, signal: "compliance", strength: "strong", verification: "verified", source_type: "website", url: "u", quote: "ISO/IEC 27001 certified since 2023" }], facts);
  assert.equal(iso.certified?.cert, "ISO 27001");
  for (const badge of ["SOC 2 Type II", "ISO 27001", "Our SOC 2 Type 2 report is available on request"]) {
    assert.ok(scoreSignals([...base, { id: 9, signal: "compliance", strength: "strong", verification: "verified", source_type: "website", url: "https://a.example/", quote: badge }], facts).certified, `badge: ${badge}`);
  }
  assert.equal(scoreSignals([...base, { id: 10, signal: "compliance", strength: "strong", verification: "verified", source_type: "website", url: "u", quote: "Get audit-ready for SOC 2 faster with our checklist" }], facts).certified, null);
  const boiler = scoreSignals([{ id: 11, signal: "compliance", strength: "weak", verification: "verified", source_type: "website", url: "https://a.example/privacy-policy", quote: "See GDPR Article 9 for more information." }], facts);
  assert.equal(boiler.scores.find((s) => s.signal === "compliance_intent")!.points, 0, "privacy-page boilerplate is not compliance intent");
  const working = scoreSignals([...base, { id: 5, signal: "compliance", strength: "strong", verification: "verified", source_type: "website", url: "u", quote: "We are working towards SOC 2 certification." }], facts);
  assert.equal(working.certified, null);
  // A claim on a privacy page or from an inferred quote never disqualifies.
  const inferred = scoreSignals([...base, { id: 6, signal: "compliance", strength: "strong", verification: "inferred", source_type: "website", url: "u", quote: "We are SOC 2 certified" }], facts);
  assert.equal(inferred.certified, null);
});

test("unreadable website: treated as not certified but held for review", () => {
  const facts = { websiteOk: false, jobSourcesOk: 1, fundingStage: "Series A", fundingDate: new Date().toISOString(), openRoles: 9 };
  const ev = [
    { id: 1, signal: "enterprise", strength: "strong", verification: "verified", source_type: "greenhouse", url: "u", quote: "Enterprise Account Executive" },
    { id: 2, signal: "compliance", strength: "strong", verification: "verified", source_type: "greenhouse", url: "u", quote: "GRC Manager to lead our SOC 2 audit" },
    { id: 3, signal: "cloud", strength: "strong", verification: "verified", source_type: "greenhouse", url: "u", quote: "AWS, Kubernetes" },
    { id: 4, signal: "security", strength: "strong", verification: "verified", source_type: "greenhouse", url: "u", quote: "Head of Security" },
  ];
  const d = decide(scoreSignals(ev, facts), facts);
  assert.ok(d.total >= 70);
  assert.equal(d.decision, "needs_review");
  assert.ok(d.flags.some((f) => /could not be read/.test(f)));
});

test("reply rules use thread context for one-word replies", () => {
  assert.equal(classifyRules("Yes", { offeredSlots: [], lastOutboundAskedForCall: true }).intent, "interested");
  const slots = ["2026-12-22T06:00:00.000Z", "2026-12-23T06:00:00.000Z"];
  const r = classifyRules("Yes", { offeredSlots: slots, lastOutboundAskedForCall: true });
  assert.equal(r.intent, "ambiguous");
  assert.equal(r.needs_human, true);
  assert.equal(classifyRules("Option 2 works", { offeredSlots: slots, lastOutboundAskedForCall: false }).accepted_option, 2);
  assert.equal(classifyRules("I am out of the office until 5 January with limited access to email.", { offeredSlots: [], lastOutboundAskedForCall: false }).intent, "out_of_office");
  assert.equal(classifyRules("Not interested, thanks.", { offeredSlots: [], lastOutboundAskedForCall: false }).intent, "not_interested");
  const q = classifyRules("Do you integrate with ServiceNow?", { offeredSlots: [], lastOutboundAskedForCall: false });
  assert.equal(q.intent, "product_question");
  assert.equal(q.needs_human, true, "rules never answer product questions themselves");
  const timing = classifyRules("Happy to talk. Does next week work?", { offeredSlots: [], lastOutboundAskedForCall: true });
  assert.equal(timing.intent, "interested", "a question about when to meet is interest, not a product question");
  const mixed = classifyRules("Does Sprinto integrate with Jira? Also can we talk Thursday?", { offeredSlots: [], lastOutboundAskedForCall: true });
  assert.equal(mixed.intent, "product_question");
  assert.deepEqual(mixed.questions.map((x) => x.question), ["Does Sprinto integrate with Jira?"]);
});

test("learning separates recurring preferences from one-offs", () => {
  const before = "Hi Jane,\n\nI hope this email finds you well. Sprinto automates compliance for SaaS companies. Acme is hiring a GRC Manager. That usually means audits are coming.\n\nWould you be open to scheduling a 30-minute call sometime next week to discuss how we could help?\n\nBest,\nGrowth Lead";
  const after = "Hi Jane,\n\nSaw Acme is hiring a GRC Manager. That usually means audits are coming. Sprinto automates compliance for SaaS companies.\n\nWorth a quick call?\n\nBest,\nGrowth Lead";
  const obs = analyzeRules(before, after, "Acme");
  const keys = obs.map((o) => o.key);
  assert.ok(keys.includes("opening:avoid_generic"));
  assert.ok(keys.includes("pitch:later"));
  assert.ok(keys.includes("cta:max_words"));
  assert.ok(obs.find((o) => o.key === "cta:max_words")!.scope === "recurring");
});

test("status machine rejects illegal agent moves but records human overrides", () => {
  assert.equal(canMove("discovered", "email_sent"), false);
  assert.equal(canMove("email_sent", "replied"), true);
  const id = insert("companies", { name: "Test Co", domain: "test-co.example", website: "https://test-co.example" });
  assert.throws(() => setStatus(id, "meeting_booked", "scheduling_agent", "nope"));
  setStatus(id, "meeting_booked", "growth_lead", "manual", { force: true });
  assert.equal(get<any>("SELECT status FROM companies WHERE id=?", [id]).status, "meeting_booked");
  assert.match(get<any>("SELECT reason FROM status_history WHERE company_id=? ORDER BY id DESC", [id]).reason, /override/);
});

test("external actions run once per idempotency key", async () => {
  let calls = 0;
  const a = await once("test:send:1", "email", async () => ++calls);
  const b = await once("test:send:1", "email", async () => ++calls);
  assert.equal(calls, 1);
  assert.equal(b.replayed, true);
  assert.equal(a.result, b.result);
});
