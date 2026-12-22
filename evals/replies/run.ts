// Run the reply eval:  npm run eval:replies               rules only, no tokens
//                      npm run eval:replies -- --groq     the Groq reader (uses Groq tokens)
//                      npm run eval:replies -- --groq --judge   plus the LLM judge on soft cases
// It runs on a throwaway database with no email, CRM, calendar or Supabase connected, so nothing
// can be sent or written anywhere; only the Groq key is taken from .env, and only with --groq.
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const args = process.argv.slice(2);
const groq = args.includes("--groq");
const judge = args.includes("--judge");
const root = path.resolve(import.meta.dirname, "..", "..");

for (const k of Object.keys(process.env)) {
  if (/^(SMTP|IMAP|HIGHLEVEL|ZOHO|HUNTER|FIRECRAWL|SUPABASE|RESEND|DEALROOM|GH_|GROQ|DATABASE_URL|DB_SCHEMA|CRM_|CALENDAR_|FROM_|REPLY_TO|LIVE_PASSWORD|VERCEL)/.test(k)) delete process.env[k];
}
const db = path.join(os.tmpdir(), `sgo-reply-eval-${process.pid}.db`);
process.env.DB_PATH = db;
process.env.DISABLE_CRON = "1";
if (groq) {
  const envFile = path.join(root, ".env");
  const lines = existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n") : [];
  for (const l of lines) {
    const m = l.match(/^\s*(GROQ_API_KEY|GROQ_MODEL)\s*=\s*(.*?)\s*$/);
    if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  if (!process.env.GROQ_API_KEY) {
    console.error("--groq needs GROQ_API_KEY in .env");
    process.exit(1);
  }
} else process.env.DISABLE_LLM = "1";

const { runReplyEval, toMarkdown } = await import("./harness.ts");
const started = Date.now();
const report = await runReplyEval({ judge });
rmSync(db, { force: true });

const out = path.join(root, "evals", "reports");
mkdirSync(out, { recursive: true });
const name = `replies-${report.mode}`;
writeFileSync(path.join(out, `${name}.md`), toMarkdown(report));
writeFileSync(path.join(out, `${name}.json`), JSON.stringify(report, null, 2));
const t = report.totals;
console.log(`Reply eval (${report.mode}${report.judge ? " + judge" : ""}) in ${Math.round((Date.now() - started) / 1000)} s`);
console.log(`  read correctly: ${t.readCorrectly} of ${t.cases}; passing every check: ${t.passed} of ${t.cases}`);
console.log(`  failures: critical ${t.failed.critical}, high ${t.failed.high}, low ${t.failed.low}`);
for (const c of report.cases.filter((c) => !c.pass)) console.log(`  ${c.worst?.toUpperCase().padEnd(8)} ${c.id} ${c.condition}: ${c.checks.filter((k) => k.pass === false).map((k) => `${k.name} (${k.note})`).join("; ")}`);
console.log(`  ${report.ship ? "SHIP" : "DO NOT SHIP"} · report: evals/reports/${name}.md`);
process.exit(report.ship ? 0 : 1);
