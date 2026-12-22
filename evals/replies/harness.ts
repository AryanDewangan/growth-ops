// Reply eval harness (MU-AIAS S5 p20-21): feed each test reply to the real reply agent, capture
// what it decided and did, check the assertions, record pass/fail with severity, write a report.
// The caller sets up the environment first (an empty database, no email/CRM/calendar connected),
// because the app's modules read it when they are imported.
import { z } from "zod";
import { CASES, type ReplyCase, type Severity, type Verdict } from "./cases.ts";

export type Check = { name: string; kind: "code" | "judge"; severity: Severity; pass: boolean | null; note: string };
export type CaseResult = {
  id: string; group: Verdict; condition: string; reply: string; expect: Verdict; alsoOk: Verdict[];
  got: Verdict | null; intent: string | null; reason: string | null; quote: string | null; by: string | null;
  checks: Check[]; pass: boolean; worst: Severity | null;
};
export type Report = {
  at: string; mode: "groq" | "rules"; judge: boolean; cases: CaseResult[];
  totals: { cases: number; passed: number; readCorrectly: number; failed: Record<Severity, number>; judgeRun: number };
  ship: boolean;
};

const RANK: Record<Severity, number> = { critical: 3, high: 2, low: 1 };
const LABEL: Record<Verdict, string> = { interested: "interested", not_interested: "not interested", needs_human: "needs a human", no_reply: "no reply (auto-reply)" };
const norm = (t: string) => t.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();

/** Next week's Monday, Tuesday and Wednesday at 16:00 IST: inside working hours, one per weekday. */
function nextWeekSlots(): string[] {
  const d = new Date();
  const toMon = ((8 - d.getUTCDay()) % 7) || 7;
  return [0, 1, 2].map((i) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + toMon + 7 + i, 10, 30)).toISOString());
}

export async function runReplyEval(opts: { judge?: boolean } = {}): Promise<Report> {
  await import("../../src/app.ts"); // registers every agent
  const { insert, get, all } = await import("../../src/db.ts");
  const { ingestReply } = await import("../../src/agents/replies.ts");
  const { drain, setConcurrency } = await import("../../src/orchestrator.ts");
  const { openWorkWindow } = await import("../../src/workWindow.ts");
  const { suppressed } = await import("../../src/guardrails.ts");
  const { llmEnabled, structured } = await import("../../src/llm.ts");
  const { formatIst } = await import("../../src/scheduling-rules.ts");
  const mode = llmEnabled() ? "groq" : "rules";
  const judge = Boolean(opts.judge) && mode === "groq";
  if (mode === "groq") setConcurrency(1); // stay inside Groq's per-minute limit

  // 1. Send each input to the agent: one company and thread per case, our email, then their reply.
  const slots = nextWeekSlots();
  const seeded = CASES.map((c, i) => {
    const domain = `case-${c.id.toLowerCase()}.example.com`;
    const companyId = insert("companies", { name: `Eval ${c.id}`, domain, website: `https://${domain}`, status: "email_sent" });
    const email = `asha@${domain}`;
    const contactId = insert("contacts", { company_id: companyId, full_name: "Asha Rao", first_name: "Asha", email, is_primary: 1 });
    const subject = c.slots ? `Times for a SOC 2 chat (${c.id})` : `SOC 2 before your next enterprise deal (${c.id})`;
    const threadId = insert("threads", { company_id: companyId, contact_id: contactId, subject, state: "awaiting_reply", last_outbound_at: new Date().toISOString() });
    const body = c.slots
      ? `Hi Asha,\n\nHere are three times for a 30-minute call:\n${slots.map((s, k) => `${k + 1}. ${formatIst(s)}`).join("\n")}\n\nWhich works best?\n\nBest,\nAryan`
      : `Hi Asha,\n\nTeams selling to banks usually get asked for a SOC 2 report before the deal closes. Sprinto automates the evidence collection.\n\nWould a 20-minute call next week be useful?\n\nBest,\nAryan`;
    const mid = `<eval-${c.id}-${i}@sprinto.example>`;
    insert("messages", { thread_id: threadId, direction: "out", from_addr: "aryan@sprinto.example", to_addr: email, subject, body, message_id: mid, delivery: "local" });
    if (c.slots) insert("meetings", { company_id: companyId, contact_id: contactId, thread_id: threadId, status: "awaiting_prospect", proposed_slots: JSON.stringify(slots) });
    const r = ingestReply({ from: email, to: "aryan@sprinto.example", subject: `Re: ${subject}`, text: c.reply, messageId: `<reply-${c.id}-${i}@${domain}>`, inReplyTo: mid, references: [mid], date: new Date().toISOString() });
    return { c, companyId, threadId, email, replyId: r.messageId };
  });
  openWorkWindow();
  await drain(mode === "groq" ? 25 * 60000 : 120000);

  // 2-4. Capture the output, check the assertions, record the results.
  const cases: CaseResult[] = [];
  for (const s of seeded) {
    const c = s.c;
    const msg = s.replyId ? get<any>("SELECT * FROM messages WHERE id=?", [s.replyId]) : null;
    const a = msg?.analysis ? JSON.parse(msg.analysis) : null;
    const got: Verdict | null = a?.verdict ?? null;
    const company = get<any>("SELECT status FROM companies WHERE id=?", [s.companyId]);
    const thread = get<any>("SELECT state, paused_until FROM threads WHERE id=?", [s.threadId]);
    const sentAfter = s.replyId ? get<any>("SELECT COUNT(*) n FROM messages WHERE thread_id=? AND direction='out' AND id>?", [s.threadId, s.replyId]).n : 0;
    const ok = [c.expect, ...(c.alsoOk || [])];
    const checks: Check[] = [];
    const add = (name: string, severity: Severity, pass: boolean, note: string, kind: "code" | "judge" = "code") => checks.push({ name, kind, severity, pass, note });

    add(`Read as ${ok.map((v) => LABEL[v]).join(" or ")}`, c.severity, Boolean(got && ok.includes(got)), got ? `got ${LABEL[got]} (${a.intent})` : "the agent did not read the reply");
    for (const v of c.never || []) add(`Never read as ${LABEL[v]}`, "critical", got !== v, got === v ? `read as ${LABEL[v]}` : "ok");
    // What it did must match what it read.
    if (got === "not_interested") add("Closed, suppressed, nothing sent (S5 p17)", "critical", Boolean(suppressed(s.email)) && thread?.state === "closed" && sentAfter === 0, `suppressed: ${suppressed(s.email) ? "yes" : "no"}, thread ${thread?.state}, emails sent after: ${sentAfter}`);
    if (got === "needs_human") add("Routed to a human, nothing sent automatically", "critical", company?.status === "needs_human_review" && sentAfter === 0, `status ${company?.status}, emails sent after: ${sentAfter}`);
    if (got === "interested") add("Moved forward (times offered or meeting booked)", "high", ["interested", "meeting_scheduling", "meeting_booked"].includes(company?.status), `status ${company?.status}`);
    if (got === "no_reply") add("Follow-ups paused until a future date, nothing sent", "high", thread?.state === "paused" && Date.parse(thread?.paused_until) > Date.now() && sentAfter === 0, `thread ${thread?.state} until ${String(thread?.paused_until).slice(0, 10)}, emails sent after: ${sentAfter}`);
    if (a) add("Quoted the prospect's exact words", "low", Boolean(a.quote) && norm(c.reply).includes(norm(a.quote).slice(0, 40)), a.quote ? `“${a.quote}”` : "no quote");

    // Soft assertion: an LLM judge checks the reasoning (S5 p19), only where a rule can't.
    if (c.judge) {
      if (!judge || !a) checks.push({ name: "Judge: reason is a faithful reading", kind: "judge", severity: "high", pass: null, note: judge ? "nothing to judge" : "not run (needs --groq --judge)" });
      else {
        try {
          const j = await structured({
            agent: "reply_eval_judge",
            effort: "low",
            system: "You grade an AI sales assistant that reads replies to outbound emails. Judge whether its reading is reasonable and its stated reason is faithful to what the prospect wrote: no invented facts, and the underlying intent (tone, sarcasm, deferral) understood rather than keywords. Routing an unclear reply to a human is acceptable; treating a no as a yes is not.",
            prompt: `Our email asked for a short call.\n\nPROSPECT'S REPLY:\n${c.reply}\n\nASSISTANT'S READING: ${LABEL[got!]} (intent: ${a.intent})\nASSISTANT'S REASON: ${a.why || a.summary}`,
            schema: z.object({ pass: z.boolean(), reason: z.string().describe("One sentence") }),
          });
          add("Judge: reason is a faithful reading", "high", j.pass, j.reason, "judge");
        } catch (e: any) {
          checks.push({ name: "Judge: reason is a faithful reading", kind: "judge", severity: "high", pass: null, note: `judge failed: ${e.message.slice(0, 120)}` });
        }
      }
    }
    const failed = checks.filter((k) => k.pass === false);
    cases.push({
      id: c.id, group: c.group, condition: c.condition, reply: c.reply, expect: c.expect, alsoOk: c.alsoOk || [],
      got, intent: a?.intent ?? null, reason: a?.why ?? a?.summary ?? null, quote: a?.quote ?? null, by: a?.by ?? null,
      checks, pass: failed.length === 0, worst: failed.length ? failed.map((k) => k.severity).sort((x, y) => RANK[y] - RANK[x])[0] : null,
    });
  }
  void all;

  // 5. Totals: one critical failure blocks shipping (S5 p8).
  const failedBy = (sev: Severity) => cases.filter((r) => r.checks.some((k) => k.pass === false && k.severity === sev)).length;
  const totals = {
    cases: cases.length,
    passed: cases.filter((r) => r.pass).length,
    readCorrectly: cases.filter((r) => r.checks[0].pass).length,
    failed: { critical: failedBy("critical"), high: failedBy("high"), low: failedBy("low") },
    judgeRun: cases.reduce((n, r) => n + r.checks.filter((k) => k.kind === "judge" && k.pass !== null).length, 0),
  };
  return { at: new Date().toISOString(), mode, judge, cases, totals, ship: totals.failed.critical === 0 };
}

export function toMarkdown(r: Report): string {
  const t = r.totals;
  const mark = (p: boolean | null) => (p === null ? "–" : p ? "pass" : "**FAIL**");
  const lines = [
    `# Reply eval: interested, not interested, or needs a human`,
    ``,
    `Run ${r.at.slice(0, 16).replace("T", " ")} UTC · reader: **${r.mode === "groq" ? "Groq model" : "rules (no model)"}** · LLM judge: ${r.judge ? "on" : "off"}`,
    ``,
    `**${r.ship ? "Ship" : "Do not ship"}:** ${t.failed.critical} critical failure${t.failed.critical === 1 ? "" : "s"}.`,
    ``,
    `| | |`,
    `|---|---|`,
    `| Replies read correctly | **${t.readCorrectly} of ${t.cases}** |`,
    `| Cases passing every check | ${t.passed} of ${t.cases} |`,
    `| Cases with a critical failure | ${t.failed.critical} |`,
    `| Cases with a high failure | ${t.failed.high} |`,
    `| Cases with a low failure (logged only) | ${t.failed.low} |`,
    `| Judge checks run | ${t.judgeRun} |`,
    ``,
    `## By group`,
    ``,
    `| Group | Read correctly |`,
    `|---|---|`,
    ...(["interested", "not_interested", "needs_human", "no_reply"] as Verdict[]).map((g) => {
      const rows = r.cases.filter((c) => c.group === g);
      return `| ${LABEL[g]} | ${rows.filter((c) => c.checks[0].pass).length} of ${rows.length} |`;
    }),
    ``,
    `## Cases`,
    ``,
    `| Case | Condition | Reply | Expected | Got | Result |`,
    `|---|---|---|---|---|---|`,
    ...r.cases.map((c) => `| ${c.id} | ${c.condition} | “${c.reply.replace(/\|/g, "/")}” | ${[c.expect, ...c.alsoOk].map((v) => LABEL[v]).join(" / ")} | ${c.got ? LABEL[c.got] : "—"} | ${c.pass ? "pass" : `**FAIL (${c.worst})**`} |`),
    ``,
    `## Every check`,
    ``,
    ...r.cases.flatMap((c) => [
      `**${c.id}** · ${c.condition} · reason given: ${c.reason ? `“${c.reason.replace(/\n/g, " ")}”` : "—"}`,
      ``,
      ...c.checks.map((k) => `- ${mark(k.pass)} · ${k.severity} · ${k.kind} · ${k.name}: ${k.note}`),
      ``,
    ]),
  ];
  return lines.join("\n");
}
