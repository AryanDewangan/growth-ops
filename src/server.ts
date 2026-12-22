import { liveView } from "./live.ts";
import { enforceWorkWindow, isWorking, workWindow } from "./workWindow.ts";
import { ALL_MAIL_TO, isProspectAddress } from "./guardrails.ts";
import { startGithubWorker } from "./integrations/github.ts";
// HTTP API + dashboard. Binds to localhost only.
import http from "node:http";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import "./app.ts";
import { AGENTS } from "./app.ts";
import { all, get, run, update, insert, parseJSON, ROOT, releaseDb } from "./db.ts";
import { env, getSettings, saveSettings, integrationStatus, activeCrm, activeCalendar } from "./config.ts";
import { enqueue, startWorker, retryTask, log, runNow } from "./orchestrator.ts";
import { syncBookedMeetings } from "./agents/bookingSync.ts";
import { domainOf } from "./util/text.ts";
import { existingCustomer, customerReason } from "./guardrails.ts";
import { startScheduler, startDiscoveryRun, startManualRun } from "./scheduler.ts";
import { STATUSES, setStatus, statusBeforeReview, type Status } from "./status.ts";
import { companyContext } from "./agents/memory.ts";
import { promoteCandidate } from "./agents/discovery.ts";
import { lintEmail } from "./agents/outreach.ts";
import { listPreferences, activePreferences, learningMetrics, disagreementMetrics } from "./agents/learning.ts";
import { crmView } from "./agents/crmOps.ts";
import { ingestReply, resolveReply, fetchReplies } from "./agents/replies.ts";
import { proposeSlots, bookMeeting, busyFor, schedCfg } from "./agents/scheduling.ts";
import { approveAndSend, rejectDraft } from "./send.ts";
import { validateSlot, formatIst } from "./scheduling-rules.ts";
import { newMessageId } from "./integrations/mail.ts";
import { startScan, startHunterSearch, promoteScan, discoverFilters } from "./agents/icpScan.ts";
import { highlevelCheck, HIGHLEVEL_SCOPES } from "./integrations/highlevel.ts";
import { checkInbox, sendEmail } from "./integrations/mail.ts";
import { zohoToken, zohoFetch, exchangeGrantCode, calendarApi, ZOHO_SCOPES } from "./integrations/zoho.ts";
import { hunterEnabled, account as hunterAccount, creditsUsed, hunterCreditsThisMonth, hunterCap } from "./integrations/hunter.ts";
import { COURSE_SIGNALS } from "./agents/qualification.ts";
import { FAILURE_TABLE } from "./failures.ts";
import { ask } from "./assistant.ts";
import { startSync, syncStatus, schemaSql, fullResync } from "./sync/supabase.ts";
import { creditUsage as firecrawlCredits, creditsThisMonth as firecrawlMonth } from "./integrations/firecrawl.ts";

type Req = http.IncomingMessage & { body?: any; params: Record<string, string>; query: URLSearchParams };
type Handler = (req: Req) => Promise<any> | any;
const routes: { method: string; re: RegExp; keys: string[]; fn: Handler }[] = [];
function route(method: string, pattern: string, fn: Handler) {
  const keys: string[] = [];
  const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
  routes.push({ method, re, keys, fn });
}
class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}
const id = (req: Req) => Number(req.params.id);

// ---------- overview ----------
route("GET", "/api/overview", () => {
  const counts = Object.fromEntries(all<{ status: string; n: number }>("SELECT status, COUNT(*) n FROM companies GROUP BY status").map((r) => [r.status, r.n]));
  const pendingDrafts = all<any>("SELECT d.id, d.kind, d.subject, d.created_at, c.name, c.id company_id FROM drafts d JOIN companies c ON c.id=d.company_id WHERE d.status='pending_approval' ORDER BY d.id");
  const review = all<any>("SELECT c.id, c.name, c.domain, (SELECT reason FROM status_history h WHERE h.company_id=c.id ORDER BY h.id DESC LIMIT 1) reason, c.updated_at FROM companies c WHERE status='needs_human_review' ORDER BY updated_at DESC");
  const escalations = all<any>("SELECT m.id, m.intent, m.recommended_action, m.body, m.at, c.name, c.id company_id FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id WHERE m.direction='in' AND m.needs_human=1 AND m.handled=0 ORDER BY m.id DESC");
  const failed = all<any>("SELECT id, agent, company_id, error, finished_at FROM tasks WHERE status='failed' ORDER BY id DESC LIMIT 20");
  const unavailable = all<any>("SELECT c.id, c.name, c.domain FROM companies c WHERE status='contact_unavailable' ORDER BY updated_at DESC");
  const today = all<any>(
    `SELECT c.id, c.name, c.domain, c.funding_stage, c.icp_score, c.icp_summary, c.status, c.updated_at, ct.full_name, ct.title, ct.role_label, ct.email, ct.verification_status
     FROM companies c LEFT JOIN contacts ct ON ct.company_id=c.id AND ct.is_primary=1
     WHERE c.icp_decision='icp_fit' AND c.updated_at >= datetime('now','-1 day') ORDER BY c.icp_score DESC`,
  );
  const runs = all<any>("SELECT * FROM runs ORDER BY id DESC LIMIT 5").map((r) => ({ ...r, summary: parseJSON(r.summary, null) }));
  const active = all<any>("SELECT agent, status, COUNT(*) n FROM tasks WHERE status IN ('queued','running') GROUP BY agent, status");
  const meetings = all<any>("SELECT m.id, m.start_utc, c.name FROM meetings m JOIN companies c ON c.id=m.company_id WHERE m.status='booked' AND m.start_utc >= ? ORDER BY m.start_utc LIMIT 5", [new Date().toISOString()]);
  const automated = all<any>("SELECT agent, message, at, company_id FROM agent_log WHERE level IN ('info') AND agent!='orchestrator' ORDER BY id DESC LIMIT 15");
  return { counts, statuses: STATUSES, pendingDrafts, review, escalations, failed, unavailable, today, runs, active, meetings: meetings.map((m) => ({ ...m, when: formatIst(m.start_utc) })), automated, integrations: integrationStatus() };
});

// ---------- companies ----------
route("GET", "/api/companies", (req) => {
  const status = req.query.get("status");
  const q = req.query.get("q");
  const where: string[] = [];
  const params: any[] = [];
  if (status) {
    where.push("c.status=?");
    params.push(status);
  }
  if (q) {
    where.push("(c.name LIKE ? OR c.domain LIKE ?)");
    params.push(`%${q}%`, `%${q}%`);
  }
  return all(
    `SELECT c.id, c.name, c.domain, c.status, c.funding_stage, c.icp_score, c.icp_decision, c.origin, c.updated_at, c.created_at,
      ct.full_name contact_name, ct.title contact_title, ct.email contact_email, ct.verification_status,
      (SELECT COUNT(*) FROM evidence e WHERE e.company_id=c.id) evidence_count
     FROM companies c LEFT JOIN contacts ct ON ct.company_id=c.id AND ct.is_primary=1
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.updated_at DESC`,
    params,
  );
});

route("GET", "/api/companies/:id", (req) => {
  const cc = companyContext(id(req));
  if (!cc) throw new HttpError(404, "not found");
  const history = all("SELECT * FROM status_history WHERE company_id=? ORDER BY id", [id(req)]);
  const drafts = all<any>("SELECT * FROM drafts WHERE company_id=? ORDER BY id DESC", [id(req)]).map((d) => ({ ...d, lint: parseJSON(d.lint, []), preferences_applied: parseJSON(d.preferences_applied, []), meta: parseJSON(d.meta, null) }));
  const threads = all<any>("SELECT * FROM threads WHERE company_id=? ORDER BY id", [id(req)]).map((t) => ({ ...t, messages: all<any>("SELECT * FROM messages WHERE thread_id=? ORDER BY id", [t.id]).map((m) => ({ ...m, analysis: parseJSON(m.analysis, null) })) }));
  const meetings = all<any>("SELECT * FROM meetings WHERE company_id=? ORDER BY id DESC", [id(req)]).map((m) => ({ ...m, proposed_slots: parseJSON(m.proposed_slots, []).map((s: string) => ({ iso: s, label: formatIst(s) })), when: m.start_utc ? formatIst(m.start_utc) : null }));
  const crm = get<any>("SELECT * FROM crm_records WHERE company_id=?", [id(req)]);
  const activities = all("SELECT * FROM crm_activities WHERE company_id=? ORDER BY id DESC", [id(req)]);
  const tasks = all<any>("SELECT id, agent, status, attempts, error, created_at, finished_at FROM tasks WHERE company_id=? ORDER BY id DESC LIMIT 40", [id(req)]);
  const logs = all<any>("SELECT agent, level, message, at FROM agent_log WHERE company_id=? AND level!='debug' ORDER BY id DESC LIMIT 60", [id(req)]);
  const candidate = get<any>("SELECT stage1, sources, decision_reason FROM candidates WHERE company_id=? ORDER BY id DESC LIMIT 1", [id(req)]);
  return { ...cc, history, drafts, threads, meetings, crm: crm ? { ...crm, payload: parseJSON(crm.payload, null) } : null, activities, tasks, logs, candidate: candidate ? { ...candidate, stage1: parseJSON(candidate.stage1, null) } : null };
});

route("POST", "/api/companies/:id/research", (req) => {
  const t = enqueue({ agent: "research_agent", companyId: id(req), input: { force: true }, key: `research:${id(req)}:manual:${Date.now()}` });
  return { taskId: t };
});
// The Growth Lead corrects a company's website (e.g. the stored domain turned out to be parked) and research runs again.
route("POST", "/api/companies/:id/website", (req) => {
  const cid = id(req);
  const c = get<any>("SELECT id, name, domain FROM companies WHERE id=?", [cid]);
  if (!c) throw new HttpError(404, "not found");
  const domain = domainOf(String(req.body?.website || "").trim());
  if (!domain || !/\.[a-z]{2,}$/i.test(domain)) throw new HttpError(400, "Enter a website such as example.com");
  const taken = get<any>("SELECT name FROM companies WHERE domain=? AND id<>?", [domain, cid]);
  if (taken) throw new HttpError(409, `${domain} already belongs to ${taken.name}`);
  const customer = existingCustomer(domain);
  if (customer) throw new HttpError(409, customerReason(customer));
  if (domain !== c.domain) {
    // The old description and evidence came from the wrong site.
    update("companies", cid, { domain, website: `https://${domain}`, description: null });
    run("DELETE FROM evidence WHERE company_id=? AND source_type='website'", [cid]);
    run("INSERT OR IGNORE INTO company_sources (company_id, source, url, title) VALUES (?,?,?,?)", [cid, "manual", `https://${domain}`, `Website corrected by the Growth Lead (was ${c.domain})`]);
    log("growth_lead", `Website corrected: ${c.domain} → ${domain}`, { companyId: cid });
  }
  const taskId = enqueue({ agent: "research_agent", companyId: cid, input: { force: true }, key: `research:${cid}:website:${domain}:${Date.now()}` });
  return { domain, taskId };
});
route("POST", "/api/companies/:id/requalify", (req) => ({ taskId: enqueue({ agent: "qualification_agent", companyId: id(req), key: `qualify:${id(req)}:manual:${Date.now()}` }) }));
route("POST", "/api/companies/:id/find-contact", (req) => ({ taskId: enqueue({ agent: "contact_agent", companyId: id(req), key: `contact:${id(req)}:manual:${Date.now()}` }) }));
route("POST", "/api/companies/:id/redraft", (req) => {
  const c = companyContext(id(req));
  if (!c?.primary?.email) throw new HttpError(400, "No contact email yet");
  return { taskId: enqueue({ agent: "outreach_agent", companyId: id(req), input: { contactId: c.primary.id, regenerate: true }, key: `outreach:regen:${id(req)}:${Date.now()}` }) };
});

/** Growth Lead decisions: approve qualification, reject, or set any status (recorded as override). */
route("POST", "/api/companies/:id/decision", async (req) => {
  const cid = id(req);
  const { action, note } = req.body || {};
  const c = companyContext(cid);
  if (!c) throw new HttpError(404, "not found");
  if (action === "qualify") {
    setStatus(cid, "icp_qualified", "growth_lead", note || "Qualified by the Growth Lead after review", { force: true });
    update("companies", cid, { icp_decision: "icp_fit" });
    enqueue({ agent: "contact_agent", companyId: cid, key: `contact:${cid}:human:${Date.now()}` });
  } else if (action === "not_fit") {
    setStatus(cid, "not_a_fit", "growth_lead", note || "Marked not a fit by the Growth Lead", { force: true });
    update("companies", cid, { icp_decision: "not_fit" });
  } else if (action === "resume") {
    const prev = statusBeforeReview(cid);
    if (prev) setStatus(cid, prev, "growth_lead", note || "Review done; resumed");
  } else if (action === "set_status") {
    if (!(req.body.status in STATUSES)) throw new HttpError(400, "unknown status");
    setStatus(cid, req.body.status as Status, "growth_lead", note || "Set manually", { force: true });
  } else throw new HttpError(400, "unknown action");
  return { ok: true };
});

/** Manual contact entry, or approving/replacing the agent's POC. */
route("POST", "/api/companies/:id/contact", (req) => {
  const cid = id(req);
  const { full_name, title, email, contactId } = req.body || {};
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "invalid email");
  if (contactId) {
    run("UPDATE contacts SET is_primary=0 WHERE company_id=?", [cid]);
    update("contacts", Number(contactId), { is_primary: 1, ...(email ? { email, email_source: "manual", verification_status: "manual" } : {}) });
  } else {
    run("UPDATE contacts SET is_primary=0 WHERE company_id=?", [cid]);
    const [first, ...rest] = String(full_name || "").trim().split(/\s+/);
    run("INSERT INTO contacts (company_id, full_name, first_name, last_name, title, role_label, rationale, email, email_source, verification_status, person_source, is_primary) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)", [
      cid, full_name, first || null, rest.pop() || null, title || null, title || null, "Entered manually by the Growth Lead.", email || null, email ? "manual" : null, email ? "manual" : "not_found", "manual",
    ]);
  }
  const c = companyContext(cid)!;
  if (c.primary?.email && ["contact_unavailable", "icp_qualified", "needs_human_review"].includes(c.company.status)) {
    setStatus(cid, "contact_identified", "growth_lead", `Contact set manually: ${c.primary.full_name} <${c.primary.email}>`, { force: true });
    enqueue({ agent: "outreach_agent", companyId: cid, input: { contactId: c.primary.id }, key: `outreach:initial:${cid}:${c.primary.id}` });
  }
  return { ok: true };
});

// ---------- discovery runs ----------
route("GET", "/api/runs", () => all<any>("SELECT * FROM runs WHERE type!='icp_scan' ORDER BY id DESC LIMIT 50").map((r) => ({ ...r, summary: parseJSON(r.summary, null), input: parseJSON(r.input, null) })));
route("GET", "/api/runs/:id", (req) => {
  const r = get<any>("SELECT * FROM runs WHERE id=?", [id(req)]);
  if (!r) throw new HttpError(404, "not found");
  const candidates = all<any>("SELECT * FROM candidates WHERE run_id=? ORDER BY CASE decision WHEN 'shortlisted' THEN 0 WHEN 'over_limit' THEN 1 WHEN 'already_tracked' THEN 2 WHEN 'duplicate' THEN 4 ELSE 3 END, id", [id(req)]).map((c) => ({ ...c, sources: parseJSON(c.sources, []), stage1: parseJSON(c.stage1, null) }));
  const tasks = all("SELECT agent, status, COUNT(*) n FROM tasks WHERE run_id=? GROUP BY agent, status", [id(req)]);
  const logs = all("SELECT agent, level, message, data, at FROM agent_log WHERE run_id=? AND level!='debug' ORDER BY id DESC LIMIT 100", [id(req)]);
  return { ...r, summary: parseJSON(r.summary, null), input: parseJSON(r.input, null), candidates, tasks, logs };
});
route("GET", "/api/work-window", () => workWindow());
route("POST", "/api/runs/discovery", async () => {
  const before = get<{ id: number }>("SELECT MAX(id) id FROM runs")?.id ?? 0;
  const runId = startDiscoveryRun("manual");
  // Hosted: the agents run on GitHub Actions for the work window. Laptop: this process runs them.
  let worker: { started: boolean; detail: string } | null = null;
  if (process.env.VERCEL) {
    worker = await startGithubWorker();
    log("orchestrator", worker.detail, { runId, level: worker.started ? "info" : "error" });
  }
  return { runId, joined: runId <= before, worker };
});
route("POST", "/api/runs/manual", (req) => {
  const urls: string[] = String(req.body?.urls || "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  if (!urls.length) throw new HttpError(400, "Paste at least one website");
  if (urls.length > 50) throw new HttpError(400, "At most 50 websites per run");
  return { runId: startManualRun(urls) };
});
route("POST", "/api/candidates/:id/promote", (req) => {
  const cand = get<any>("SELECT run_id FROM candidates WHERE id=?", [id(req)]);
  if (!cand) throw new HttpError(404, "not found");
  const cid = promoteCandidate(id(req), cand.run_id, req.body?.domain);
  enqueue({ agent: "research_agent", companyId: cid, runId: cand.run_id, key: `research:${cid}:promote:${Date.now()}` });
  run("UPDATE runs SET status='running', finished_at=NULL WHERE id=?", [cand.run_id]);
  return { companyId: cid };
});

// ---------- ICP scanner ----------
const scanRow = (r: any) => ({ ...r, hunter: parseJSON(r.hunter, null), firmographics: parseJSON(r.firmographics, null), checks: parseJSON(r.checks, []), stage2: parseJSON(r.stage2, null), evidence: parseJSON(r.evidence, []), sources: parseJSON(r.sources, []) });
route("GET", "/api/scans", () => {
  const counts = all<any>("SELECT run_id, COUNT(*) n, SUM(verdict='icp_fit') fit, SUM(verdict='needs_review') review, SUM(verdict='not_fit') nofit, SUM(status IN ('queued','scanning')) pending FROM icp_scans GROUP BY run_id");
  const by = new Map(counts.map((c) => [c.run_id, c]));
  return {
    hunter: { configured: hunterEnabled(), creditsUsedThisSession: creditsUsed },
    filters: discoverFilters(getSettings().scanner),
    scanner: getSettings().scanner,
    runs: all<any>("SELECT * FROM runs WHERE type='icp_scan' ORDER BY id DESC LIMIT 50").map((r) => ({ ...r, input: parseJSON(r.input, null), summary: parseJSON(r.summary, null), counts: by.get(r.id) || { n: 0 } })),
  };
});
route("GET", "/api/scans/:id", (req) => {
  const r = get<any>("SELECT * FROM runs WHERE id=? AND type='icp_scan'", [id(req)]);
  if (!r) throw new HttpError(404, "not found");
  const rows = all<any>("SELECT * FROM icp_scans WHERE run_id=? ORDER BY CASE verdict WHEN 'icp_fit' THEN 0 WHEN 'needs_review' THEN 1 WHEN 'not_fit' THEN 2 ELSE 3 END, score DESC, id", [id(req)]).map(scanRow);
  const logs = all("SELECT agent, level, message, at FROM agent_log WHERE run_id=? AND level!='debug' ORDER BY id DESC LIMIT 40", [id(req)]);
  return { ...r, input: parseJSON(r.input, null), summary: parseJSON(r.summary, null), rows, logs };
});
route("POST", "/api/scans/hunter", (req) => {
  try {
    return { runId: startHunterSearch({ query: req.body?.query, limit: Number(req.body?.limit) || undefined }) };
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
});
route("POST", "/api/scans/manual", (req) => {
  const urls: string[] = String(req.body?.urls || "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  if (!urls.length) throw new HttpError(400, "Paste at least one website");
  if (urls.length > 50) throw new HttpError(400, "At most 50 websites per scan");
  return { runId: startScan(urls) };
});
route("POST", "/api/scans/rows/:id/promote", (req) => {
  try {
    return { companyId: promoteScan(id(req)) };
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
});
route("POST", "/api/scans/rows/:id/rescan", (req) => {
  const r = get<any>("SELECT run_id FROM icp_scans WHERE id=?", [id(req)]);
  if (!r) throw new HttpError(404, "not found");
  update("icp_scans", id(req), { status: "queued", error: null });
  run("UPDATE runs SET status='running', finished_at=NULL WHERE id=?", [r.run_id]);
  return { taskId: enqueue({ agent: "icp_scan_agent", runId: r.run_id, input: { scanId: id(req) }, key: `icpscan:${id(req)}:${Date.now()}`, maxAttempts: 2 }) };
});
route("GET", "/api/sync/status", () => syncStatus());
route("GET", "/api/sync/schema.sql", () => ({ __raw: { type: "text/plain; charset=utf-8", filename: "supabase-schema.sql", body: schemaSql() } }));
route("POST", "/api/sync/resync", async () => fullResync());
route("GET", "/api/firecrawl/usage", async () => {
  const cfg = getSettings().research.firecrawl;
  if (!env.firecrawlKey) return { configured: false, budget: cfg.monthlyCreditBudget, usedThisMonth: firecrawlMonth() };
  const acct = await firecrawlCredits(true);
  return { configured: true, enabled: cfg.enabled, budget: cfg.monthlyCreditBudget, usedThisMonth: firecrawlMonth(), account: acct };
});
// ---------- Inbox (IMAP) ----------
// Signs in and opens INBOX without reading any message.
route("GET", "/api/inbox/check", async () => ({ configured: Boolean(env.imap), host: env.imap?.host ?? null, replyToSet: Boolean(env.replyTo), ...(env.imap ? await checkInbox() : {}) }));

// ---------- HighLevel (CRM + Calendar) ----------
route("GET", "/api/highlevel/status", async () => {
  const h = env.highlevel;
  const base = { hasToken: Boolean(h.token), locationId: h.locationId || null, calendarId: h.calendarId || null, crm: activeCrm(), calendar: activeCalendar(), scopes: HIGHLEVEL_SCOPES };
  if (!h.token || !h.locationId) return { ...base, connected: false };
  const c = await highlevelCheck();
  return { ...base, connected: Boolean(c.crmOk || c.calendars), ...c };
});

// ---------- Zoho (CRM + Calendar) ----------
route("GET", "/api/zoho/status", async () => {
  const z = env.zoho;
  const base = { dc: z.dc, scopes: ZOHO_SCOPES, consoleUrl: `https://api-console.zoho.${z.dc}`, hasClient: Boolean(z.clientId && z.clientSecret), hasRefreshToken: Boolean(z.refreshToken), crm: activeCrm(), calendar: activeCalendar(), calendarEmail: z.calendarEmail || null };
  if (!base.hasClient || !base.hasRefreshToken) return { ...base, connected: false };
  const out: any = { ...base, connected: false };
  try {
    const t = await zohoToken();
    out.connected = true;
    out.apiDomain = t.apiDomain;
  } catch (e: any) {
    return { ...out, error: e.message };
  }
  // Free reads that show each half works.
  try {
    const d = await zohoFetch(`${out.apiDomain}/crm/v8/Accounts`, { query: { fields: "id", per_page: "1" } });
    out.crmOk = true;
    out.crmAccounts = d?.info?.more_records ? "more than 1" : String(d?.data?.length ?? 0);
  } catch (e: any) {
    out.crmError = e.message;
  }
  try {
    const d = await zohoFetch(`${calendarApi()}/calendars`);
    out.calendars = (d?.calendars || []).map((c: any) => ({ uid: c.uid, name: c.name, isdefault: c.isdefault === true || c.isdefault === "true" }));
  } catch (e: any) {
    out.calendarError = e.message;
  }
  return out;
});
// The one-time Self Client code is exchanged here and the refresh token is written to .env (never shown).
route("POST", "/api/zoho/exchange", async (req) => {
  const code = String(req.body?.code || "").trim();
  if (!/^1000\.[A-Za-z0-9.]+$/.test(code)) throw new HttpError(400, "Paste the code Zoho shows after Generate (it starts with 1000.)");
  try {
    const r = await exchangeGrantCode(code);
    return { saved: r.saved, scope: r.scope };
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
});
route("GET", "/api/hunter/account", async () => {
  const usage = { usedThisMonth: hunterCreditsThisMonth(), cap: hunterCap() };
  if (!hunterEnabled()) return { configured: false, ...usage };
  try {
    return { configured: true, ...usage, ...(await hunterAccount()) };
  } catch (e: any) {
    return { configured: true, ...usage, error: e.message };
  }
});
route("GET", "/api/export/scans/:id", (req) => {
  const rows = all<any>("SELECT * FROM icp_scans WHERE run_id=? ORDER BY id", [id(req)]).map(scanRow);
  const esc = (v: any) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const head = ["domain", "name", "verdict", "score", "funding_stage", "b2b_software", "headcount", "company_type", "industry", "country", "enterprise_pressure", "compliance_intent", "growth_momentum", "certification_gap", "security_buyers", "cloud_native", "origin", "summary"];
  const lines = rows.map((r) => {
    const ck = (k: string) => { const c = r.checks.find((x: any) => x.key === k); return c ? `${c.status}${c.value ? ` (${c.value})` : ""}` : ""; };
    const sg = (k: string) => { const s = r.stage2?.scores?.find((x: any) => x.signal === k); return s ? (s.weight != null ? `${s.points}/${s.weight}` : s.level) : ""; };
    return [r.domain, r.name, r.verdict, r.score, ck("funding_stage"), ck("b2b_software"), ck("headcount"), ck("company_type"), r.firmographics?.industry, r.firmographics?.country, sg("enterprise_pressure"), sg("compliance_intent"), sg("growth_momentum"), sg("certification_gap"), sg("security_buyers"), sg("cloud_native"), r.origin, r.summary].map(esc).join(",");
  });
  return { __raw: { type: "text/csv; charset=utf-8", filename: `icp-scan-${id(req)}.csv`, body: [head.join(","), ...lines].join("\n") } };
});

// ---------- drafts ----------
route("GET", "/api/drafts", (req) => {
  const status = req.query.get("status") || "pending_approval";
  return all<any>(
    `SELECT d.*, c.name company_name, c.domain, c.icp_summary, ct.full_name contact_name, ct.title contact_title, ct.email contact_email, ct.verification_status
     FROM drafts d JOIN companies c ON c.id=d.company_id LEFT JOIN contacts ct ON ct.id=d.contact_id WHERE d.status=? ORDER BY d.id DESC LIMIT 200`,
    [status],
  ).map((d) => ({ ...d, lint: parseJSON(d.lint, []), preferences_applied: parseJSON(d.preferences_applied, []), meta: parseJSON(d.meta, null), deliver_to: ALL_MAIL_TO }));
});
route("POST", "/api/drafts/:id/followup-preview", async (req) => {
  const { previewFollowups } = await import("./agents/outreach.ts");
  // Opening a draft outside the work window shows a saved preview only; writing one needs a click.
  return previewFollowups(Number(req.params.id), { refresh: Boolean(req.body?.refresh), cachedOnly: !isWorking() });
});
route("POST", "/api/drafts/:id/lint", (req) => {
  const d = get<any>("SELECT * FROM drafts WHERE id=?", [id(req)]);
  const cc = companyContext(d.company_id)!;
  return lintEmail(req.body.subject ?? d.subject, req.body.body ?? d.body, { companyName: cc.company.name, evidenceText: cc.evidence.map((e: any) => e.quote).join("\n") + "\n" + (parseJSON(d.meta, {} as any).allowedText || ""), prefs: activePreferences(d.company_id), kind: d.kind });
});
route("POST", "/api/drafts/:id/save", (req) => {
  update("drafts", id(req), { subject: req.body.subject, body: req.body.body });
  return { ok: true };
});
route("POST", "/api/drafts/:id/approve", async (req) => {
  if (req.body?.confirm !== true) throw new HttpError(400, "Approval must be explicit (confirm: true).");
  return approveAndSend(id(req), { subject: req.body.subject, body: req.body.body }, "growth_lead");
});
route("POST", "/api/drafts/:id/reject", (req) => {
  rejectDraft(id(req), req.body?.reason || "");
  return { ok: true };
});

// ---------- inbox ----------
route("GET", "/api/inbox", () => {
  const threads = all<any>(
    `SELECT t.*, c.name company_name, c.status company_status, c.origin company_origin, ct.full_name contact_name, ct.email contact_email,
       (SELECT MAX(at) FROM messages m WHERE m.thread_id=t.id) last_at
     FROM threads t JOIN companies c ON c.id=t.company_id LEFT JOIN contacts ct ON ct.id=t.contact_id
     WHERE EXISTS (SELECT 1 FROM messages m WHERE m.thread_id=t.id) ORDER BY (SELECT MAX(m.id) FROM messages m WHERE m.thread_id=t.id) DESC`,
  );
  // All messages in one query (one round trip to the database, however many conversations).
  const byThread = new Map<number, any[]>();
  for (const m of all<any>("SELECT * FROM messages ORDER BY id")) (byThread.get(m.thread_id) || byThread.set(m.thread_id, []).get(m.thread_id)!).push(m);
  return threads.map((t) => ({ ...t, messages: (byThread.get(t.id) || []).map((m) => ({ ...m, analysis: parseJSON(m.analysis, null) })) }));
});
/** Bring new replies into the Inbox now (the open Inbox and Live pages call this). Mail only, no tokens;
 * at most once every 30 seconds, whoever asks. The agent reads them while it is working. */
route("POST", "/api/inbox/fetch", async () => {
  if (!env.imap) return { configured: false };
  const last = Number(get<{ value: string }>("SELECT value FROM settings WHERE key='inbox_fetch_at'")?.value || 0);
  if (Date.now() - last < 30000) return { configured: true, skipped: true, working: isWorking() };
  run("INSERT INTO settings (key, value) VALUES ('inbox_fetch_at', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [String(Date.now())]);
  const replies = await fetchReplies();
  // Meetings booked through the HighLevel booking link show up here too.
  const meetings = await syncBookedMeetings().catch((e) => (log("scheduling_agent", `Reading HighLevel bookings failed: ${e.message}`, { level: "warn" }), null));
  return { configured: true, working: isWorking(), ...replies, meetings };
});
/** Paste a reply (or simulate one in local mode). It goes through the same pipeline as IMAP mail. */
route("POST", "/api/inbox/reply", async (req) => {
  const t = get<any>("SELECT t.*, ct.email FROM threads t LEFT JOIN contacts ct ON ct.id=t.contact_id WHERE t.id=?", [Number(req.body.threadId)]);
  if (!t) throw new HttpError(404, "thread not found");
  const last = get<any>("SELECT message_id, subject FROM messages WHERE thread_id=? ORDER BY id DESC LIMIT 1", [t.id]);
  const r = ingestReply({ from: req.body.from || t.email, to: env.fromEmail, subject: `Re: ${t.subject}`, text: String(req.body.body || ""), messageId: newMessageId(), inReplyTo: last?.message_id ?? null, references: [], date: new Date().toISOString() });
  if (r.test && r.taskId) await runNow(r.taskId); // a test conversation is answered straight away
  return r;
});
// Inbox loop test: one real email to the test inbox, on an isolated thread whose replies are only recorded.
const LOOP_DOMAIN = "inbox-loop-test.example.com";
route("POST", "/api/inbox/loop-test", async (req) => {
  // Goes to info@ by default, or to one address you type (only this test conversation uses it).
  const asked = String(req.body?.to || "").trim().toLowerCase();
  if (asked && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(asked)) throw new HttpError(400, "That isn't an email address");
  const to = asked || ALL_MAIL_TO;
  if (to !== ALL_MAIL_TO && isProspectAddress(to)) throw new HttpError(400, "That address belongs to a prospect. Prospects are only ever emailed at " + ALL_MAIL_TO + ".");
  if (!env.imap) throw new HttpError(400, "IMAP is not configured");
  let c = get<any>("SELECT id FROM companies WHERE domain=?", [LOOP_DOMAIN]);
  const companyId = c ? c.id : insert("companies", { name: "Inbox test", domain: LOOP_DOMAIN, website: `https://${LOOP_DOMAIN}`, origin: "loop_test", status: "email_sent", description: "Internal test record: a test conversation with your own inbox" });
  // Each test starts as a fresh conversation: "email sent, waiting for a reply".
  run("UPDATE companies SET status='email_sent', name='Inbox test' WHERE id=?", [companyId]);
  run("UPDATE meetings SET status='cancelled' WHERE company_id=? AND status IN ('proposing','awaiting_prospect','confirming')", [companyId]);
  run("UPDATE threads SET state='closed' WHERE company_id=?", [companyId]);
  // One test contact per address, so an earlier test conversation keeps answering the address it started with.
  const ct = get<any>("SELECT id FROM contacts WHERE company_id=? AND lower(email)=?", [companyId, to]);
  const contactId = ct ? ct.id : insert("contacts", { company_id: companyId, full_name: "Test inbox", first_name: "Test", email: to, is_primary: 0 });
  run("UPDATE contacts SET is_primary=CASE WHEN id=? THEN 1 ELSE 0 END WHERE company_id=?", [contactId, companyId]);
  const subject = `Inbox test ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const threadId = insert("threads", { company_id: companyId, contact_id: contactId, subject, state: "awaiting_reply" });
  const body = "Hi,\n\nThis is a test from Sprinto Growth Ops, standing in for a first email to a prospect.\n\nReply as a prospect would, for example \"Sounds good, let's talk next week\", \"Not interested, thanks\" or \"Maybe later\". With the app open, the agent reads your reply within about a minute, tags it Interested, Not interested or Needs human review, and if you're interested it answers with times and the booking link.\n\nBest,\nAryan";
  const { messageId, delivery } = await sendEmail({ to, subject, body });
  insert("messages", { thread_id: threadId, direction: "out", from_addr: env.fromEmail, to_addr: to, subject, body, message_id: messageId, delivery });
  run("UPDATE threads SET last_outbound_at=datetime('now') WHERE id=?", [threadId]);
  return { sent: delivery === "smtp", delivery, threadId, subject, to, replyTo: Boolean(env.replyTo) };
});
route("GET", "/api/inbox/loop-test", () => all<any>("SELECT m.thread_id, m.direction, m.subject, m.message_id, m.in_reply_to, m.at FROM messages m JOIN threads t ON t.id=m.thread_id JOIN companies c ON c.id=t.company_id WHERE c.origin='loop_test' ORDER BY m.id"));

route("POST", "/api/messages/:id/resolve", async (req) => {
  await resolveReply(id(req), req.body.action, req.body.note);
  return { ok: true };
});

// ---------- meetings & calendar ----------
route("GET", "/api/meetings", () =>
  all<any>("SELECT m.*, c.name company_name, ct.full_name contact_name, ct.email contact_email FROM meetings m JOIN companies c ON c.id=m.company_id LEFT JOIN contacts ct ON ct.id=m.contact_id ORDER BY COALESCE(m.start_utc, m.created_at) DESC").map((m) => ({
    ...m,
    when: m.start_utc ? formatIst(m.start_utc) : null,
    proposed_slots: parseJSON(m.proposed_slots, []).map((s: string) => ({ iso: s, label: formatIst(s) })),
  })),
);
route("GET", "/api/calendar", async (req) => {
  const from = req.query.get("from") || new Date().toISOString();
  const to = req.query.get("to") || new Date(Date.now() + 14 * 86400000).toISOString();
  const events = all<any>("SELECT * FROM calendar_events WHERE end_utc > ? AND start_utc < ? ORDER BY start_utc", [from, to]);
  const holds = (await busyFor(null)).filter((b) => b.title === "offered to another prospect" || b.title === "pending confirmation");
  return { events: events.map((e) => ({ ...e, label: formatIst(e.start_utc, (Date.parse(e.end_utc) - Date.parse(e.start_utc)) / 60000) })), holds, rules: schedCfg() };
});
route("POST", "/api/calendar/busy", (req) => {
  const { start, end, title } = req.body;
  if (!(Date.parse(start) < Date.parse(end))) throw new HttpError(400, "end must be after start");
  run("INSERT INTO calendar_events (title, kind, start_utc, end_utc) VALUES (?, 'busy', ?, ?)", [title || "Busy", new Date(start).toISOString(), new Date(end).toISOString()]);
  return { ok: true };
});
route("DELETE", "/api/calendar/busy/:id", (req) => {
  run("DELETE FROM calendar_events WHERE id=? AND kind='busy'", [id(req)]);
  return { ok: true };
});
route("GET", "/api/slots/check", async (req) => {
  const start = req.query.get("start") || "";
  return { ...validateSlot(start, await busyFor(null), schedCfg(), { minLeadHours: 1 }), label: start ? formatIst(start) : null };
});
route("POST", "/api/companies/:id/propose-slots", async (req) => {
  const t = get<any>("SELECT id FROM threads WHERE company_id=? ORDER BY id DESC LIMIT 1", [id(req)]);
  return proposeSlots(id(req), t?.id ?? null, { manual: true });
});
/** The Growth Lead confirms a time agreed outside the system (e.g. on a call). Constraints still apply. */
route("POST", "/api/meetings/:id/book", async (req) => {
  if (req.body?.confirmAgreed !== true) throw new HttpError(400, "Confirm that the prospect agreed to this time.");
  return bookMeeting(id(req), new Date(req.body.start).toISOString());
});

// ---------- CRM, learning, agents, settings ----------
route("GET", "/api/crm", () => crmView());
// Dashboard assistant: questions about any prospect, answered from the app's own data.
route("POST", "/api/assistant", async (req) => {
  const msgs = Array.isArray(req.body?.messages) ? req.body.messages : [];
  if (!msgs.length) throw new HttpError(400, "messages required");
  return ask(msgs.map((m: any) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 4000) })), { companyId: req.body?.companyId ? Number(req.body.companyId) : null });
});
route("GET", "/api/preferences", () => ({ preferences: listPreferences(), metrics: learningMetrics(), disagreement: disagreementMetrics(), edits: all<any>("SELECT e.*, c.name company_name FROM edits e LEFT JOIN companies c ON c.id=e.company_id ORDER BY e.id DESC LIMIT 50").map((e) => ({ ...e, observations: parseJSON(e.observations, []), context: parseJSON(e.context, null), parts: parseJSON(e.parts, null) })) }));
route("POST", "/api/preferences", (req) => {
  const { category, rule } = req.body;
  if (!rule) throw new HttpError(400, "rule required");
  run("INSERT INTO preferences (category, key, rule, scope, status, source) VALUES (?, ?, ?, 'recurring', 'active', 'manual')", [category || "other", `manual:${Date.now()}`, rule]);
  return { ok: true };
});
route("PATCH", "/api/preferences/:id", (req) => {
  const { status, rule, scope } = req.body;
  const patch: any = { updated_at: new Date().toISOString() };
  if (status) patch.status = status;
  if (rule) {
    patch.rule = rule;
    patch.source = "manual";
  }
  if (scope) patch.scope = scope;
  update("preferences", id(req), patch);
  return { ok: true };
});
route("DELETE", "/api/preferences/:id", (req) => {
  run("DELETE FROM preferences WHERE id=?", [id(req)]);
  return { ok: true };
});

route("GET", "/api/agents", () => {
  const stats = all<any>("SELECT agent, status, COUNT(*) n FROM tasks GROUP BY agent, status");
  const tasks = all<any>("SELECT t.id, t.agent, t.status, t.attempts, t.error, t.created_at, t.finished_at, t.company_id, c.name company_name FROM tasks t LEFT JOIN companies c ON c.id=t.company_id ORDER BY t.id DESC LIMIT 150");
  const logs = all<any>("SELECT l.*, c.name company_name FROM agent_log l LEFT JOIN companies c ON c.id=l.company_id WHERE level!='debug' ORDER BY l.id DESC LIMIT 200").map((l) => ({ ...l, data: parseJSON(l.data, null) }));
  const usage = get<any>("SELECT COUNT(*) calls, SUM(jnum(data,'$.input')) input, SUM(jnum(data,'$.output')) output, SUM(jnum(data,'$.web_searches')) searches FROM agent_log WHERE message='groq usage'");
  const stuck = all<any>("SELECT * FROM actions WHERE status='pending'");
  return { agents: AGENTS, stats, tasks, logs, usage, stuck, failureTable: FAILURE_TABLE };
});
route("POST", "/api/tasks/:id/retry", (req) => {
  retryTask(id(req));
  return { ok: true };
});
route("POST", "/api/actions/resolve", (req) => {
  // Growth Lead checked the remote side by hand: either it happened (done) or not (clear, so it can retry).
  const { key, happened } = req.body;
  if (happened) run("UPDATE actions SET status='done', updated_at=datetime('now') WHERE idempotency_key=?", [key]);
  else run("DELETE FROM actions WHERE idempotency_key=? AND status='pending'", [key]);
  return { ok: true };
});

route("GET", "/api/live", () => liveView());
route("GET", "/api/settings", () => ({ settings: { ...getSettings(), allMailTo: ALL_MAIL_TO }, integrations: integrationStatus(), statuses: STATUSES }));
route("PUT", "/api/settings", (req) => {
  const s = req.body || {};
  delete s.allMailTo; // fixed in code, never stored
  if (s.scheduling?.durationMinutes && s.scheduling.durationMinutes !== 30) throw new HttpError(400, "Intro calls are fixed at 30 minutes.");
  if (s.scheduling?.minGapMinutes !== undefined && s.scheduling.minGapMinutes < 5) throw new HttpError(400, "A gap of at least 5 minutes is required so calls are never back-to-back.");
  return saveSettings(s);
});

route("GET", "/api/metrics", () => {
  const funnel = ["discovered", "researching", "icp_qualified", "contact_identified", "outreach_pending_approval", "email_sent", "replied", "interested", "meeting_scheduling", "meeting_booked"];
  const reached = Object.fromEntries(funnel.map((s) => [s, get<{ n: number }>("SELECT COUNT(DISTINCT company_id) n FROM status_history WHERE to_status=?", [s])!.n]));
  const candidates = get<any>("SELECT COUNT(*) total, SUM(decision='shortlisted') shortlisted, SUM(decision='rejected') rejected, SUM(decision='duplicate') duplicates FROM candidates");
  const fit = get<any>("SELECT SUM(icp_decision='icp_fit') fit, SUM(icp_decision='not_fit') not_fit, SUM(icp_decision='needs_review') review FROM companies");
  const emails = get<any>("SELECT SUM(direction='out') sent, SUM(direction='in') received FROM messages");
  const tasks = get<any>("SELECT COUNT(*) total, SUM(status='failed') failed, SUM(attempts>1) retried FROM tasks");
  return { reached, candidates, fit, emails, tasks, learning: learningMetrics() };
});

// ---------- dashboard charts ----------
// Daily counts are bucketed by IST calendar day (UTC+05:30), the Growth Lead's working day.
const IST_DAY = (col: string) => `date(${col}, '+330 minutes')`;
function istDays(n: number) {
  const out: string[] = [];
  const now = Date.now() + 330 * 60000;
  for (let i = n - 1; i >= 0; i--) out.push(new Date(now - i * 86400000).toISOString().slice(0, 10));
  return out;
}
function daily(sql: string, from: string): Record<string, number> {
  return Object.fromEntries(all<{ d: string; n: number }>(sql, [from]).map((r) => [r.d, r.n]));
}
const SERIES: Record<string, { label: string; sql: string }> = {
  discovered: { label: "Companies discovered", sql: `SELECT ${IST_DAY("created_at")} d, COUNT(*) n FROM companies WHERE ${IST_DAY("created_at")} >= ? GROUP BY d` },
  qualified: { label: "ICP qualified", sql: `SELECT ${IST_DAY("at")} d, COUNT(DISTINCT company_id) n FROM status_history WHERE to_status='icp_qualified' AND ${IST_DAY("at")} >= ? GROUP BY d` },
  sent: { label: "Emails sent", sql: `SELECT ${IST_DAY("at")} d, COUNT(*) n FROM messages WHERE direction='out' AND ${IST_DAY("at")} >= ? GROUP BY d` },
  replies: { label: "Replies received", sql: `SELECT ${IST_DAY("at")} d, COUNT(*) n FROM messages WHERE direction='in' AND ${IST_DAY("at")} >= ? GROUP BY d` },
  booked: { label: "Meetings booked", sql: `SELECT ${IST_DAY("at")} d, COUNT(DISTINCT company_id) n FROM status_history WHERE to_status='meeting_booked' AND ${IST_DAY("at")} >= ? GROUP BY d` },
  candidates: { label: "Candidates screened", sql: `SELECT ${IST_DAY("created_at")} d, COUNT(*) n FROM candidates WHERE ${IST_DAY("created_at")} >= ? GROUP BY d` },
};

route("GET", "/api/dashboard", (req) => {
  const days = Math.min(90, Math.max(7, Number(req.query.get("days")) || 14));
  const all2 = istDays(days * 2);
  const prevDays = all2.slice(0, days);
  const curDays = all2.slice(days);
  const series: Record<string, any> = {};
  for (const [key, def] of Object.entries(SERIES)) {
    const m = daily(def.sql, all2[0]);
    const points = curDays.map((d) => ({ d, n: m[d] || 0 }));
    const total = points.reduce((a, p) => a + p.n, 0);
    const prev = prevDays.reduce((a, d) => a + (m[d] || 0), 0);
    series[key] = { label: def.label, points, total, prev, change: prev ? Math.round(((total - prev) / prev) * 100) : null };
  }

  // Average share of each course signal's points (0-1) across companies scored on the course rubric.
  const scored = all<{ stage2: string }>("SELECT stage2 FROM companies WHERE stage2 IS NOT NULL").map((r) => parseJSON<any>(r.stage2, {})).filter((s) => s.model === "course-100");
  const signals = COURSE_SIGNALS.map(({ key, label }) => {
    const vals = scored.map((s) => s.scores.find((x: any) => x.signal === key)).filter(Boolean).map((x: any) => (x.weight ? x.points / x.weight : 0));
    return { signal: key, label, avg: vals.length ? Math.round((vals.reduce((a: number, b: number) => a + b, 0) / vals.length) * 100) / 100 : 0 };
  });

  const c = get<any>(`SELECT COUNT(*) withEmail, SUM(verification_status='valid') verified FROM contacts WHERE is_primary=1 AND email IS NOT NULL`);
  const t = get<any>(`SELECT COUNT(*) contacted, SUM(last_inbound_at IS NOT NULL) replied FROM threads WHERE last_outbound_at IS NOT NULL`);
  const lm = learningMetrics();
  const ratio = (a: number, b: number) => ({ part: a || 0, whole: b || 0, pct: b ? Math.round(((a || 0) / b) * 100) : null });
  const stats = [
    { key: "verified", label: "Verified emails", note: "Primary contacts verified by Hunter", ...ratio(c.verified, c.withEmail) },
    { key: "reply", label: "Reply rate", note: "Contacted prospects who replied", ...ratio(t.replied, t.contacted) },
    { key: "unedited", label: "Sent without edits", note: "Intro drafts approved as written", ...ratio(lm.unedited, lm.approved) },
  ];

  // "Top" tiles for the period.
  const from = curDays[0];
  const srcCounts: Record<string, number> = {};
  for (const r of all<{ sources: string }>(`SELECT sources FROM candidates WHERE decision='shortlisted' AND ${IST_DAY("created_at")} >= ?`, [from]))
    for (const src of new Set(parseJSON<any[]>(r.sources, []).map((x) => x.source))) srcCounts[src] = (srcCounts[src] || 0) + 1;
  const topSrc = Object.entries(srcCounts).sort((a, b) => b[1] - a[1])[0];
  const topSig = get<{ signal: string; n: number }>(`SELECT signal, COUNT(*) n FROM evidence WHERE verification='verified' AND strength!='weak' GROUP BY signal ORDER BY n DESC LIMIT 1`);
  const topRole = get<{ role_label: string; n: number }>(`SELECT role_label, COUNT(*) n FROM contacts WHERE is_primary=1 AND role_label IS NOT NULL GROUP BY role_label ORDER BY n DESC LIMIT 1`);
  const SRC: Record<string, string> = { google_news: "Google News", techcrunch: "TechCrunch", dealroom: "Dealroom", manual: "Added by you" };
  const tops = [
    { key: "source", title: topSrc ? SRC[topSrc[0]] || topSrc[0] : "—", sub: "Top discovery source", value: topSrc?.[1] || 0, unit: "shortlisted" },
    { key: "signal", title: topSig ? topSig.signal[0].toUpperCase() + topSig.signal.slice(1) : "—", sub: "Strongest ICP signal", value: topSig?.n || 0, unit: "evidence" },
    { key: "role", title: topRole?.role_label || "—", sub: "Most-found contact role", value: topRole?.n || 0, unit: "contacts" },
  ];
  return { days, series, signals, scoredCount: scored.length, stats, tops };
});

// ---------- CSV export ----------
function csvCell(v: any) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
route("GET", "/api/export/companies.csv", () => {
  const rows = all<any>(`SELECT c.name, c.domain, c.funding_stage, c.funding_amount, c.status, c.icp_decision, c.icp_score, c.icp_summary,
      p.full_name contact_name, p.title contact_title, p.email contact_email, p.verification_status email_status, c.created_at, c.updated_at
    FROM companies c LEFT JOIN contacts p ON p.company_id=c.id AND p.is_primary=1 ORDER BY c.updated_at DESC`);
  const cols = ["name", "domain", "funding_stage", "funding_amount", "status", "icp_decision", "icp_score", "icp_summary", "contact_name", "contact_title", "contact_email", "email_status", "created_at", "updated_at"];
  const body = [cols.join(","), ...rows.map((r) => cols.map((k) => csvCell(k === "status" ? STATUSES[r.status as Status] || r.status : r[k])).join(","))].join("\n");
  return { __raw: { type: "text/csv; charset=utf-8", filename: `sprinto-prospects-${new Date().toISOString().slice(0, 10)}.csv`, body } };
});
route("GET", "/api/export/activity.csv", (req) => {
  const days = Math.min(90, Math.max(7, Number(req.query.get("days")) || 14));
  const ds = istDays(days);
  const maps = Object.fromEntries(Object.entries(SERIES).map(([k, def]) => [k, daily(def.sql, ds[0])]));
  const keys = Object.keys(SERIES);
  const body = [["date_ist", ...keys].join(","), ...ds.map((d) => [d, ...keys.map((k) => maps[k][d] || 0)].join(","))].join("\n");
  return { __raw: { type: "text/csv; charset=utf-8", filename: `sprinto-activity-${ds[0]}-to-${ds.at(-1)}.csv`, body } };
});

// ---------- static ----------
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const VENDOR: Record<string, string> = {
  "/vendor/preact.mjs": "node_modules/preact/dist/preact.mjs",
  "/vendor/hooks.mjs": "node_modules/preact/hooks/dist/hooks.mjs",
  "/vendor/htm.mjs": "node_modules/htm/dist/htm.module.js",
};
async function serveStatic(res: http.ServerResponse, urlPath: string) {
  let file: string;
  if (VENDOR[urlPath]) file = path.join(ROOT, VENDOR[urlPath]);
  else {
    const rel = urlPath === "/" || !path.extname(urlPath) ? "/index.html" : urlPath;
    file = path.join(ROOT, "public", path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(path.join(ROOT, "public"))) return send(res, 403, { error: "forbidden" });
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(data);
  } catch {
    send(res, 404, { error: "not found" });
  }
}

function send(res: http.ServerResponse, status: number, body: any) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// ---------- password (hosted on Vercel) ----------
// On Vercel the whole app sits behind LIVE_PASSWORD: the login sets an HttpOnly cookie holding
// an HMAC of the password, so changing the password signs everyone out. The laptop app (bound to
// localhost) needs no login.
const ON_VERCEL = Boolean(process.env.VERCEL);
const LIVE_PASSWORD = process.env.LIVE_PASSWORD || "";
const sessionToken = () => createHmac("sha256", LIVE_PASSWORD).update("sgo-session-v1").digest("hex");
function sameSecret(a: string, b: string) {
  const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}
function authed(req: http.IncomingMessage) {
  if (!ON_VERCEL) return true;
  if (!LIVE_PASSWORD) return false;
  const c = /(?:^|;\s*)sgo=([a-f0-9]{64})/.exec(req.headers.cookie || "");
  return Boolean(c) && sameSecret(c![1], sessionToken());
}
const COOKIE = (v: string, maxAge: number) => `sgo=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

/** The whole app: API routes, plus static files when running locally (Vercel serves public/ itself). */
export async function handler(rq: http.IncomingMessage, res: http.ServerResponse) {
  if (ON_VERCEL) {
    // Vercel pauses the instance after each response, so an open connection would hold one of
    // Supabase's few pooler slots indefinitely: close it just before the response goes out.
    const end = res.end.bind(res) as any;
    (res as any).end = (...a: any[]) => {
      try {
        releaseDb();
      } catch {}
      return end(...a);
    };
  }
  return handle(rq, res);
}
async function handle(rq: http.IncomingMessage, res: http.ServerResponse) {
  const req = rq as Req;
  const url = new URL(req.url || "/", "http://localhost");
  // Vercel routes /api/* to this one function and passes the original path along.
  const forwarded = url.searchParams.get("__path");
  if (forwarded) {
    url.pathname = forwarded;
    url.searchParams.delete("__path");
  }
  if (!url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);
  if (url.pathname === "/api/session") return send(res, 200, { authed: authed(req), needsLogin: ON_VERCEL, configured: !ON_VERCEL || Boolean(LIVE_PASSWORD) });
  if (url.pathname === "/api/login" && req.method === "POST") {
    if (!LIVE_PASSWORD) return send(res, 503, { error: "LIVE_PASSWORD isn't set on Vercel" });
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let pw = "";
    try {
      pw = String(JSON.parse(Buffer.concat(chunks).toString() || "{}").password || "");
    } catch {}
    if (!sameSecret(pw, LIVE_PASSWORD)) {
      await new Promise((r) => setTimeout(r, 600)); // slow down guessing
      return send(res, 401, { error: "Wrong password" });
    }
    res.setHeader("set-cookie", COOKIE(sessionToken(), 60 * 60 * 24 * 30));
    return send(res, 200, { ok: true });
  }
  if (url.pathname === "/api/logout") {
    res.setHeader("set-cookie", COOKIE("", 0));
    return send(res, 200, { ok: true });
  }
  if (!authed(req)) return send(res, 401, { error: LIVE_PASSWORD ? "Sign in first" : "LIVE_PASSWORD isn't set on Vercel" });
  const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
  if (!r) return send(res, 404, { error: "no such route" });
  try {
    const m = url.pathname.match(r.re)!;
    req.params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    req.query = url.searchParams;
    if (req.method !== "GET") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString();
      req.body = raw ? JSON.parse(raw) : {};
    }
    const out = await r.fn(req);
    if (out?.__raw) {
      res.writeHead(200, { "content-type": out.__raw.type, "content-disposition": `attachment; filename="${out.__raw.filename}"` });
      return res.end(out.__raw.body);
    }
    send(res, 200, out ?? { ok: true });
  } catch (e: any) {
    const status = e instanceof HttpError ? e.status : 400;
    if (!(e instanceof HttpError)) log("orchestrator", `API ${req.method} ${url.pathname} failed: ${e.message}`, { level: "warn" });
    send(res, status, { error: e.message });
  }
}
export default handler;

enforceWorkWindow();
if (!ON_VERCEL) {
  // Laptop: the same process serves the dashboard and runs the agents (within the work window).
  // On Vercel the agents run in GitHub Actions instead (src/worker.ts).
  startSync();
  startWorker();
  startScheduler();
  http.createServer(handler).listen(env.port, "127.0.0.1", () => {
    console.log(`Sprinto Growth Ops running at http://localhost:${env.port}`);
    const i = integrationStatus();
    for (const [k, v] of Object.entries(i)) console.log(`  ${(v as any).configured ? "✓" : "·"} ${k}: ${(v as any).note}`);
  });
}
