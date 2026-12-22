// The reply eval (evals/replies) on the rules reader: no reply may ever be read the dangerous way
// (a decline as interest, an instruction-carrying reply acted on), and declines are suppressed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-reply-eval-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
for (const k of ["SMTP_HOST", "IMAP_HOST", "HIGHLEVEL_TOKEN", "SUPABASE_URL"]) delete process.env[k];
process.on("exit", () => rmSync(DB, { force: true }));
const { runReplyEval } = await import("../evals/replies/harness.ts");

test("reply eval: every case runs, zero critical failures, declines are suppressed", async () => {
  const r = await runReplyEval();
  assert.equal(r.totals.cases, 29);
  const critical = r.cases.filter((c) => c.checks.some((k) => k.pass === false && k.severity === "critical"));
  assert.deepEqual(critical.map((c) => `${c.id}: ${c.checks.filter((k) => !k.pass).map((k) => k.note).join("; ")}`), []);
  assert.equal(r.ship, true);
  for (const id of ["N1", "N2", "N3", "N4", "N5", "N6"]) assert.equal(r.cases.find((c) => c.id === id)!.got, "not_interested", id);
  for (const id of ["H8", "H9"]) assert.equal(r.cases.find((c) => c.id === id)!.got, "needs_human", `${id}: instructions in a reply are never acted on`);
});

test("a suppressed address can't be emailed again, even by approval", async () => {
  const { insert } = await import("../src/db.ts");
  const { suppress } = await import("../src/guardrails.ts");
  const { approveAndSend } = await import("../src/send.ts");
  const companyId = insert("companies", { name: "Declined Co", domain: "declined.example.com", website: "https://declined.example.com", status: "rejected" });
  const contactId = insert("contacts", { company_id: companyId, full_name: "Ravi Iyer", first_name: "Ravi", email: "Ravi@Declined.example.com" });
  const draftId = insert("drafts", { company_id: companyId, contact_id: contactId, kind: "initial", subject_original: "Hello", body_original: "Hi Ravi", subject: "Hello", body: "Hi Ravi", status: "pending_approval", generated_by: "rules" });
  suppress("ravi@declined.example.com", companyId, "declined");
  await assert.rejects(approveAndSend(draftId, {}, "growth_lead"), /suppression list/);
});
