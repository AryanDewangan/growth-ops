// "Scan for companies" stops after the shortlist size (default 3): it shortlists at most that many
// new companies and visits only as many company websites as it needs to find them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-discovery-cap-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
delete process.env.HUNTER_API_KEY;
delete process.env.DEALROOM_API_KEY;

const NAMES = ["Zorbix", "Quantly", "Fennix", "Brightwave", "Corvana", "Tessaly"];
const visitedDuringDiscovery = new Set<string>();
let db: typeof import("../src/db.ts");

const rss = (items: string) => new Response(`<rss><channel>${items}</channel></rss>`, { headers: { "content-type": "application/rss+xml" } });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any) => {
  const url = String(input?.url ?? input);
  const host = new URL(url).hostname;
  if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
  if (host === "techcrunch.com") {
    if (!url.includes("/venture/")) return rss("");
    const now = new Date().toUTCString();
    return rss(NAMES.map((n, i) => `<item><title>${n} raises $${20 + i}M Series B for its B2B SaaS platform</title><link>https://techcrunch.com/${n.toLowerCase()}</link><pubDate>${now}</pubDate><description>${n} sells workflow automation software to enterprises.</description></item>`).join(""));
  }
  if (host === "news.google.com") return rss("");
  const name = NAMES.find((n) => host.replace(/^www\./, "").startsWith(n.toLowerCase()));
  if (!name) return new Response("not found", { status: 404 });
  if (db.get("SELECT 1 FROM tasks WHERE agent='discovery_agent' AND status='running'")) visitedDuringDiscovery.add(name);
  return new Response(`<html><head><title>${name} | B2B SaaS platform</title></head><body><h1>${name}</h1><p>${name} is the workflow automation software platform for enterprises and teams. Book a demo.</p></body></html>`, { headers: { "content-type": "text/html" } });
}) as typeof fetch;

db = await import("../src/db.ts");
const { drain } = await import("../src/orchestrator.ts");
const { getSettings } = await import("../src/config.ts");
const { startDiscoveryRun } = await import("../src/scheduler.ts");
await import("../src/app.ts");
process.on("exit", () => {
  globalThis.fetch = realFetch;
  rmSync(DB, { force: true });
});

test("a scan shortlists 3 new companies and visits only their websites", async () => {
  assert.equal(getSettings().discovery.shortlistSize, 3);
  const runId = startDiscoveryRun("manual");
  await drain(60000);
  const cands = db.all<any>("SELECT name, decision, decision_reason FROM candidates WHERE run_id=?", [runId]);
  assert.equal(cands.length, 6, JSON.stringify(cands));
  const shortlisted = cands.filter((c) => c.decision === "shortlisted").map((c) => c.name).sort();
  assert.equal(shortlisted.length, 3, JSON.stringify(cands));
  const skipped = cands.filter((c) => c.decision === "over_limit");
  assert.equal(skipped.length, 3);
  for (const c of skipped) assert.match(c.decision_reason, /Not checked: this scan stops after 3 new companies/);
  assert.deepEqual([...visitedDuringDiscovery].sort(), shortlisted, "discovery visited only the shortlisted companies' websites");
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM companies")!.n, 3);
});
