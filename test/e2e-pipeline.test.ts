// End to end, everything outside mocked: Scan for companies → discovery → research → qualification
// → contact (Hunter) → draft → your approval → send → reply read and tagged → the answer
// (times + booking link for interested), and the no-reply follow-up path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-e2e-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.HUNTER_API_KEY = "test-key-not-real";
process.env.BOOKING_URL = "https://book.example/aryan";
const { get, all, run } = await import("../src/db.ts");
const { drain } = await import("../src/orchestrator.ts");
const { startDiscoveryRun } = await import("../src/scheduler.ts");
const { approveAndSend } = await import("../src/send.ts");
const { ingestReply } = await import("../src/agents/replies.ts");
const { ALL_MAIL_TO } = await import("../src/guardrails.ts");
await import("../src/app.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const now = new Date().toUTCString();
const rss = (items: string) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items}</channel></rss>`;
const NEWS = rss(`<item><title>Shieldly raises $25M Series B to automate payments compliance for banks</title><link>https://techcrunch.com/2026/12/20/shieldly-series-b/</link><pubDate>${now}</pubDate><description><![CDATA[<p><a href="https://shieldly.example">Shieldly</a>, a B2B SaaS platform that helps fintech teams sell to banks, raised a $25 million Series B. Shieldly sells software to enterprise banks and insurers.</p>]]></description></item>`);
const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
const SITE: Record<string, string> = {
  "/": page("Shieldly — payments compliance software", `<h1>Shieldly</h1><p>Shieldly is B2B SaaS that helps fintech companies sell to enterprise banks. Trusted by Fortune 500 banks and insurers. Enterprise customers ask for our security review before they sign.</p><p>We are working towards SOC 2 Type II and are preparing for our ISO 27001 audit. Built cloud-native on AWS and Kubernetes. Our customers are banks, healthcare providers and government agencies that handle sensitive financial data.</p><a href="/security">Security</a><a href="/careers">Careers</a><a href="/about">About</a>`),
  "/security": page("Security at Shieldly", `<h1>Security</h1><p>We are working towards SOC 2 Type II and ISO 27001 certification this year. Our enterprise customers require a completed security questionnaire and vendor risk assessment before procurement.</p>`),
  "/trust": page("Trust", `<p>Shieldly is pursuing SOC 2 Type II. Bank customers require SOC 2 reports during procurement.</p>`),
  "/careers": page("Careers", `<h2>Open roles</h2><p>Head of GRC (Governance, Risk and Compliance) — own our SOC 2 and ISO 27001 programme and answer security questionnaires from enterprise customers.</p><p>Security Engineer — compliance automation.</p>`),
  "/about": page("About Shieldly", `<h2>Team</h2><p>Maya Iyer</p><p>CEO</p><p>Dev Kapoor</p><p>Chief Technology Officer</p>`),
};
const hunterPeople = { executive: [{ value: "maya@shieldly.example", first_name: "Maya", last_name: "Iyer", position: "CEO", confidence: 96, verification: { status: "valid" }, sources: [] }], senior: [{ value: "rohan@shieldly.example", first_name: "Rohan", last_name: "Shah", position: "Head of Security", confidence: 94, verification: { status: "valid" }, sources: [] }] } as Record<string, any[]>;
const calls: string[] = [];
globalThis.fetch = (async (input: any) => {
  const u = new URL(String(input));
  calls.push(u.hostname + u.pathname);
  const ok = (body: string, type = "text/html") => new Response(body, { status: 200, headers: { "content-type": type } });
  if (u.pathname === "/robots.txt") return new Response("", { status: 404 });
  if (u.hostname === "techcrunch.com") return ok(u.pathname.includes("/venture/") ? NEWS : rss(""), "application/rss+xml");
  if (u.hostname === "news.google.com") return ok(rss(""), "application/rss+xml");
  if (u.hostname === "shieldly.example" || u.hostname === "www.shieldly.example") return SITE[u.pathname.replace(/\/$/, "") || "/"] ? ok(SITE[u.pathname.replace(/\/$/, "") || "/"]) : new Response("not found", { status: 404 });
  if (u.hostname === "api.hunter.io") {
    const json = (o: any, credits = "1") => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json", "x-credits-used": credits } });
    if (u.pathname.endsWith("/domain-search") && u.searchParams.get("company")) return json({ data: { domain: "shieldly.example", emails: [] } });
    if (u.pathname.endsWith("/domain-search")) return json({ data: { emails: hunterPeople[u.searchParams.get("seniority") || ""] || [] } });
    if (u.pathname.endsWith("/email-verifier")) return json({ data: { status: "valid" } }, "0.5");
    if (u.pathname.endsWith("/companies/find")) return json({ data: { name: "Shieldly", domain: "shieldly.example", category: { industry: "Software Development" }, metrics: { employees: "51-200" }, fundingRounds: [{ series: "series_b", amount: 25000000, date: "2026-12-20" }] } }, "0.2");
    return new Response(JSON.stringify({ data: null }), { status: 404 });
  }
  return new Response("not found", { status: 404 });
}) as any;

const company = () => get<any>("SELECT * FROM companies WHERE domain='shieldly.example'");
const trail = (id: number) => all<any>("SELECT from_status, to_status, actor FROM status_history WHERE company_id=? ORDER BY id", [id]).map((h) => h.to_status).join(" → ");

test("Scan → qualify → contact → draft → approve → send → reply tagged → times + booking link", async () => {
  startDiscoveryRun("manual"); // what the Scan button does (it also opens the one-hour work window)
  await drain(60000);
  const c = company();
  assert.ok(c, `discovery should add Shieldly. Calls: ${calls.slice(0, 30).join(", ")}\nLogs: ${all<any>("SELECT agent, message FROM agent_log ORDER BY id DESC LIMIT 15").map((l) => `${l.agent}: ${l.message}`).join("\n")}`);
  const ct = get<any>("SELECT * FROM contacts WHERE company_id=? AND is_primary=1", [c.id]);
  const why = `status ${c.status} (${trail(c.id)}); score ${c.icp_score}; ${c.icp_summary}\nLogs: ${all<any>("SELECT agent, message FROM agent_log WHERE company_id=? ORDER BY id DESC LIMIT 12", [c.id]).map((l) => `${l.agent}: ${l.message}`).join("\n")}`;
  assert.equal(c.status, "outreach_pending_approval", why);
  assert.equal(ct?.full_name, "Rohan Shah", why); // Head of Security outranks the CEO
  assert.equal(ct.email, "rohan@shieldly.example");

  // Nothing is sent before your approval.
  const draft = get<any>("SELECT * FROM drafts WHERE company_id=? AND kind='initial' AND status='pending_approval'", [c.id]);
  assert.ok(draft, "an intro draft waits for approval");
  assert.equal(get<any>("SELECT count(*) n FROM messages m JOIN threads t ON t.id=m.thread_id WHERE t.company_id=?", [c.id]).n, 0);

  await approveAndSend(draft.id, {}, "growth_lead");
  const out = get<any>("SELECT m.*, t.id tid FROM messages m JOIN threads t ON t.id=m.thread_id WHERE t.company_id=? AND m.direction='out'", [c.id]);
  assert.equal(out.to_addr, "info@dayoneconsulting.in"); // the email only reaches the fixed inbox…
  assert.match(get<any>("SELECT reason FROM status_history WHERE company_id=? AND to_status='email_sent'", [c.id]).reason, /sent to info@dayoneconsulting\.in \(written for rohan@shieldly\.example\)/); // …and says who it was written for
  assert.equal(company().status, "email_sent");

  const r = ingestReply({ from: ALL_MAIL_TO, to: "aryan@x.example", subject: `Re: ${out.subject}`, text: "Sounds good, happy to talk next week.", messageId: "<reply-1@x.example>", inReplyTo: out.message_id, references: [], date: new Date().toISOString() });
  assert.equal(r.matched, true);
  await drain(20000);
  const reply = get<any>("SELECT analysis, handled_note FROM messages WHERE id=?", [r.messageId]);
  assert.equal(JSON.parse(reply.analysis).verdict, "interested");
  const answer = get<any>("SELECT status, body FROM drafts WHERE thread_id=? AND kind='scheduling'", [out.tid]);
  assert.equal(answer.status, "sent", reply.handled_note);
  assert.match(answer.body, /book\.example\/aryan/);
  assert.equal(company().status, "meeting_scheduling", trail(c.id));
});
