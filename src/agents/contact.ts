// Agent 4 — Contact Discovery. Applies the POC hierarchy to people found on the company's
// own site and in Hunter.io, then retrieves and verifies a professional email via Hunter.
import { z } from "zod";
import { all, get, insert, run, update, parseJSON } from "../db.ts";
import { getSettings } from "../config.ts";
import { registerAgent, Permanent, enqueue, runNow, type TaskCtx } from "../orchestrator.ts";
import { setStatus } from "../status.ts";
import { fetchPage, type Page } from "../util/http.ts";
import { hunterEnabled, domainSearch, emailFinder, verifyEmail, type HunterPerson } from "../integrations/hunter.ts";
import { llmEnabled, structured } from "../llm.ts";
import { companyContext } from "./memory.ts";

export const HIERARCHY = [
  { rank: 1, label: "Chief Compliance Officer", re: /\bchief compliance officer\b/i },
  { rank: 2, label: "Head of Compliance", re: /\b(head|vp|vice president|director|lead)\b[^|/]{0,25}\b(compliance|GRC|governance,? risk)\b|\b(compliance|GRC)\s+(lead|head|director)\b/i },
  { rank: 3, label: "Security Officer", re: /\bchief (information )?security officer\b|\bCISO\b|\b(information )?security officer\b/i },
  { rank: 4, label: "Head of Security", re: /\b(head|vp|vice president|director|lead)\b[^,|/]{0,25}\b(security|infosec|information security)\b|\bsecurity\s+(lead|head|director)\b/i },
  { rank: 5, label: "CTO", re: /\b[Cc]hief [Tt]echnology [Oo]fficer\b|\bCTO\b/ },
  { rank: 6, label: "CEO", re: /\b[Cc]hief [Ee]xecutive [Oo]fficer\b|\bCEO\b/ },
  // At startups the founder often has no CEO/CTO title; last resort, below a named CEO.
  { rank: 7, label: "Founder", re: /^\s*(co-?\s?founder|founder)\b(?!.*\b(advisor|board)\b)/i },
] as const;

// Titles that contain a keyword but are not the role ("Compliance Analyst", "Assistant to the CEO").
const DISQUALIFY = /\b(assistant|EA to|executive assistant|office of|intern|analyst|associate|coordinator|specialist|former|ex-|advisor|adviser|board member|investor|recruit|product security engineer|security engineer|sales|marketing|account)\b/i;

export function classifyTitle(title: string | null | undefined): { rank: number; label: string } | null {
  if (!title) return null;
  const t = title.replace(/\s+/g, " ").trim();
  for (const h of HIERARCHY) {
    if (!h.re.test(t)) continue;
    // "Chief" roles may coexist with founder titles; reject assistants/analysts etc.
    if (DISQUALIFY.test(t) && !/\bchief\b|\bCTO\b|\bCEO\b|\bCISO\b/.test(t)) return null;
    if (/\b(assistant|EA) to\b|\boffice of the\b/i.test(t)) return null;
    if (h.rank === 4 && /\b(sales|marketing|product)\b/i.test(t) && !/security/i.test(t.replace(/(sales|marketing|product)/gi, ""))) return null;
    return { rank: h.rank, label: h.label };
  }
  return null;
}

type Person = { name: string; first: string | null; last: string | null; title: string; source: string; source_url: string; email?: string | null; confidence?: number | null; linkedin?: string | null; verification?: string | null; department?: string | null };

/** When nobody on the role list has a usable email: a senior leader Hunter knows, best departments first. */
const LEADER = /\b(chief|head|vp|vice president|director|lead|general manager|president|partner)\b/i;
const DEPT_ORDER = ["executive", "it", "legal", "management", "operations", "finance"];

function splitName(full: string): { first: string | null; last: string | null } {
  const parts = full.replace(/\s+/g, " ").trim().split(" ");
  if (parts.length < 2) return { first: parts[0] || null, last: null };
  return { first: parts[0], last: parts[parts.length - 1] };
}

async function teamPages(domain: string): Promise<Page[]> {
  const out: Page[] = [];
  for (const p of ["/about", "/team", "/about-us", "/company", "/leadership", "/about/team"]) {
    try {
      const page = await fetchPage(`https://${domain}${p}`, { timeoutMs: 10000 });
      if (page.text.length > 200) out.push(page);
    } catch {}
    if (out.length >= 2) break;
  }
  return out;
}

/** Name + title pairs from team pages. Rules look for "Name\nTitle" and "Name, Title". */
export function peopleFromText(text: string, url: string): Person[] {
  const out: Person[] = [];
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const isName = (s: string) => /^[A-Z][a-zA-Z'’.-]+(?: [A-Z][a-zA-Z'’.-]+){1,3}$/.test(s) && s.length <= 40 && !classifyTitle(s) && !/\b(Officer|Head|Director|President|Team|Company|About|Careers|Leadership|Founder)\b/.test(s);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const inline = l.match(/^([A-Z][a-zA-Z'’.-]+(?: [A-Z][a-zA-Z'’.-]+){1,3})\s*[,–—|-]\s*(.{3,80})$/);
    if (inline && classifyTitle(inline[2])) {
      out.push({ name: inline[1], ...splitName(inline[1]), title: inline[2], source: "website", source_url: url });
      continue;
    }
    const fused = l.match(/^([A-Z][a-zA-Z'’.-]+(?: [A-Z][a-zA-Z'’.-]+){1,2})\s+((?:Co-?founder|Founder|Chief|CTO|CEO|CISO|Head|VP|Vice President|Director)\b.{0,60})$/i);
    if (fused && isName(fused[1]) && classifyTitle(fused[2])) {
      out.push({ name: fused[1], ...splitName(fused[1]), title: fused[2].trim(), source: "website", source_url: url });
      continue;
    }
    if (isName(l) && lines[i + 1] && lines[i + 1].length <= 80 && classifyTitle(lines[i + 1])) {
      out.push({ name: l, ...splitName(l), title: lines[i + 1], source: "website", source_url: url });
    }
  }
  return out;
}

async function llmPeople(pages: Page[]): Promise<Person[]> {
  const Schema = z.object({ people: z.array(z.object({ name: z.string(), title: z.string(), page_index: z.number().int() })) });
  const r = await structured({
    agent: "contact_agent",
    effort: "low",
    system: "List the people named on these company pages with their exact job titles as written. Only include people the page presents as current employees or founders of this company. Never invent names or titles.",
    prompt: pages.map((p, i) => `### [${i}] ${p.url}\n${p.text.slice(0, 8000)}`).join("\n\n"),
    schema: Schema,
  });
  return r.people
    .filter((p) => pages[p.page_index] && pages[p.page_index].text.includes(p.name.split(" ")[0]))
    .map((p) => ({ name: p.name, ...splitName(p.name), title: p.title, source: "website", source_url: pages[p.page_index].url }));
}

/** An email counts only if it is on the company's own domain (or a subdomain of it). */
export function onDomain(email: string | null | undefined, domain: string): boolean {
  if (!email) return false;
  const host = email.split("@")[1]?.toLowerCase() || "";
  const d = domain.toLowerCase().replace(/^www\./, "");
  return host === d || host.endsWith("." + d);
}

/** Hunter domain search, kept for 30 days per domain and filter so re-runs don't spend credits again. */
async function cachedDomainSearch(domain: string, filters: { seniority?: string; department?: string }): Promise<{ people: HunterPerson[]; cached: boolean }> {
  const key = `hunter_ds:${domain}:${filters.seniority || ""}:${filters.department || ""}`;
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key=?", [key]);
  const hit = parseJSON<{ at: number; people: HunterPerson[] }>(row?.value, null as any);
  if (hit && Date.now() - hit.at < 30 * 86400_000) return { people: hit.people, cached: true };
  const ds = await domainSearch(domain, 10, filters);
  run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify({ at: Date.now(), people: ds.people })]);
  return { people: ds.people, cached: false };
}

async function findContact(ctx: TaskCtx) {
  const id = ctx.companyId!;
  const cc = companyContext(id);
  if (!cc) throw new Permanent("company missing");
  // Repeat clicks and cut-off runs can leave several searches queued for one company. Run only one:
  // skip if another search for it finished after this one was queued, or is running now.
  const dup = get<any>(
    `SELECT o.id FROM tasks o, tasks me WHERE me.id=? AND o.agent='contact_agent' AND o.company_id=? AND o.id<>me.id
     AND ((o.status='succeeded' AND o.finished_at >= me.created_at) OR (o.status='running' AND o.id < me.id)) LIMIT 1`,
    [ctx.task.id, id],
  );
  if (dup) {
    ctx.log(`Skipped: this company was already searched (task ${dup.id}), so no Hunter credits were spent again`);
    return { skipped: true, duplicateOf: dup.id };
  }
  const { company } = cc;
  const cfg = getSettings().contact;
  const people: Person[] = [];
  const notes: string[] = [];

  // People from the company's own site
  const pages = await teamPages(company.domain);
  if (pages.length) {
    let found: Person[] = [];
    if (llmEnabled()) {
      try {
        found = await llmPeople(pages);
      } catch (e: any) {
        ctx.log(`Groq people extraction failed: ${e.message}`, null, "warn");
      }
    }
    if (!found.length) found = pages.flatMap((p) => peopleFromText(p.text, p.url));
    people.push(...found);
    notes.push(`${found.length} people with titles found on ${pages.map((p) => new URL(p.url).pathname).join(", ")}`);
  } else notes.push("No team/about page found on the website");

  // People known to Hunter. The free plan returns only 10 people per search, so ask for
  // executives first (CCO, CISO, CTO, CEO, founders); only if no compliance or security lead
  // turned up, ask once more for senior people in IT, legal and management (heads of security
  // or compliance). A search that returns nobody costs no credit.
  let hunterPeople = 0;
  const addHunter = (list: HunterPerson[]) => {
    for (const p of list) {
      if (!p.position) continue;
      const name = [p.first_name, p.last_name].filter(Boolean).join(" ");
      const existing = people.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (existing) Object.assign(existing, { email: p.email, confidence: p.confidence, linkedin: p.linkedin, verification: p.verification_status, department: p.department });
      else people.push({ name, first: p.first_name, last: p.last_name, title: p.position, source: "hunter", source_url: p.sources[0]?.uri || `https://hunter.io/search/${company.domain}`, email: p.email, confidence: p.confidence, linkedin: p.linkedin, verification: p.verification_status, department: p.department });
      hunterPeople++;
    }
  };
  const bestRank = () => Math.min(99, ...people.map((p) => classifyTitle(p.title)?.rank ?? 99));
  if (hunterEnabled()) {
    for (const [label, filters] of [["executives", { seniority: "executive" }], ["senior IT, legal and management people", { seniority: "senior", department: "it,legal,management" }]] as const) {
      if (label !== "executives" && bestRank() <= 4) break;
      try {
        const r = await cachedDomainSearch(company.domain, filters);
        addHunter(r.people);
        notes.push(`Hunter.io search for ${label} returned ${r.people.length} people${r.cached ? " (saved result, no credit used)" : ""}`);
      } catch (e: any) {
        if (e.retryable) throw e;
        notes.push(`Hunter.io search for ${label} failed: ${e.message}`);
        break;
      }
    }
  } else notes.push("Hunter.io is not configured, so no email lookups were made");

  // Apply the hierarchy
  const ranked = people
    .map((p) => ({ p, role: classifyTitle(p.title) as { rank: number; label: string } | null }))
    .filter((x) => x.role)
    .sort((a, b) => a.role!.rank - b.role!.rank || (b.p.email ? 1 : 0) - (a.p.email ? 1 : 0) || (b.p.confidence || 0) - (a.p.confidence || 0));
  const rejectedTitles = people.filter((p) => !classifyTitle(p.title) && /compliance|security|chief|CTO|CEO/i.test(p.title)).map((p) => `${p.name} (${p.title}) — title mentions a keyword but is not a POC role`);
  // Last resort: senior leaders Hunter already has a company email for (no extra lookup needed).
  const leaders = people
    .filter((p) => p.source === "hunter" && p.email && !classifyTitle(p.title) && LEADER.test(p.title) && !DISQUALIFY.test(p.title))
    .sort((a, b) => (DEPT_ORDER.indexOf(a.department || "") + 1 || 99) - (DEPT_ORDER.indexOf(b.department || "") + 1 || 99) || (b.confidence || 0) - (a.confidence || 0))
    .map((p) => ({ p, role: { rank: HIERARCHY.length + 1, label: "Senior leader" } }));

  // The current point of contact stays marked until a new one is chosen below (never left empty mid-run).
  if (!ranked.length && !leaders.length) {
    insert("agent_log", { agent: "contact_agent", company_id: id, message: "No one matching the POC hierarchy was found", data: { notes, rejectedTitles } });
    setStatus(id, "contact_unavailable", "contact_agent", `No Chief Compliance Officer, Head of Compliance, Security Officer, Head of Security, CTO, CEO, founder or other senior leader could be identified. ${notes.join(". ")}. Manual research needed.`);
    ctx.enqueue({ agent: "outreach_agent", companyId: id, input: { early: true }, key: `outreach:early:${id}:nocontact:${Date.now()}` });
    return { found: false, notes };
  }

  // Email: Hunter's result for that person, else Email Finder; then verify. Never guess. If the best person has no
  // usable email, try the next one down the hierarchy, then senior leaders. Lookups are capped to save credits.
  let finderLeft = 2;
  let verifyLeft = 3;
  const resolve = async (p: Person) => {
    let email = p.email || null;
    let confidence = p.confidence ?? null;
    let emailSource: string | null = email ? "hunter_domain_search" : null;
    let verification: string = p.verification || "not_checked";
    if (hunterEnabled()) {
      try {
        if (!email && p.first && p.last && finderLeft > 0) {
          finderLeft--;
          const f = await emailFinder(company.domain, p.first, p.last);
          if (f.email) {
            email = f.email;
            confidence = f.score;
            emailSource = "hunter_email_finder";
            verification = f.verification_status || "not_checked";
          }
        }
        if (email && onDomain(email, company.domain) && verifyLeft > 0 && verification !== "valid") {
          verifyLeft--;
          const v = await verifyEmail(email);
          verification = v.status || verification;
        }
      } catch (e: any) {
        if (e.retryable) throw e;
        notes.push(`Hunter email lookup for ${p.name} failed: ${e.message}`);
      }
    }
    if (email && !onDomain(email, company.domain)) {
      notes.push(`Hunter returned ${email} for ${p.name}, which is not on ${company.domain}, so it was not used.`);
      email = null;
    }
    const acceptable = Boolean(email && verification !== "invalid" && (confidence == null || confidence >= cfg.minEmailConfidence) && (verification !== "accept_all" || cfg.allowAcceptAll));
    if (email && !acceptable) notes.push(`Hunter returned ${email} for ${p.name} but it was rejected (confidence ${confidence ?? "n/a"}, verification ${verification}).`);
    if (!email) notes.push(`No email found for ${p.name} (${p.title}).`);
    return { email, confidence, emailSource, verification, acceptable };
  };
  const tried: { x: (typeof ranked)[number]; r: Awaited<ReturnType<typeof resolve>> }[] = [];
  for (const x of [...ranked.slice(0, 4), ...leaders.slice(0, 3)]) {
    const r = await resolve(x.p);
    tried.push({ x, r });
    if (r.acceptable) break;
  }
  // The person we go with: the first with a usable email, else the top of the hierarchy (flagged for you).
  const pick = tried.find((t) => t.r.acceptable) || tried[0];
  const chosen = pick.x;
  let { email, confidence, emailSource, verification, acceptable } = pick.r;
  const skipped = tried.filter((t) => t !== pick && tried.indexOf(t) < tried.indexOf(pick)).map((t) => `${t.x.p.name} (${t.x.p.title})`);
  const better = HIERARCHY.filter((h) => h.rank < chosen.role!.rank).map((h) => h.label);
  const rationale =
    (chosen.role!.label === "Senior leader"
      ? `${chosen.p.name} is the ${chosen.p.title}: nobody on the role list (compliance, security, CTO, CEO, founder) had a usable email, so the most senior leader Hunter.io has a company email for was chosen. `
      : `${chosen.p.name} is the ${chosen.p.title} (matched "${chosen.role!.label}", priority ${chosen.role!.rank} of ${HIERARCHY.length}). ` +
        (better.length ? `No ${better.join(", ")} was found${hunterEnabled() ? " on the website or in Hunter.io" : " on the website"}, so the search moved down the hierarchy. ` : "This is the top role in the hierarchy. ")) +
    (skipped.length ? `Skipped for lack of a usable email: ${skipped.join(", ")}. ` : "") +
    `Source: ${chosen.p.source === "hunter" ? "Hunter.io" : "company website"}.`;
  const alternatives = [...ranked, ...leaders].filter((x) => x !== chosen).slice(0, 5).map((x) => ({ name: x.p.name, title: x.p.title, role: x.role!.label, rank: x.role!.rank, email: x.p.email || null, why_not: x.role!.rank > chosen.role!.rank ? `Lower in the hierarchy than ${chosen.role!.label}` : x.role!.rank < chosen.role!.rank ? "Higher role, but no usable email" : "Same level; chosen person had a better-supported email" }));
  const existing = get<{ id: number }>("SELECT id FROM contacts WHERE company_id=? AND (lower(full_name)=lower(?) OR (email IS NOT NULL AND email=?))", [id, chosen.p.name, email]);
  const row = {
    company_id: id, full_name: chosen.p.name, first_name: chosen.p.first, last_name: chosen.p.last, title: chosen.p.title,
    role_rank: chosen.role!.rank, role_label: chosen.role!.label, rationale,
    email: acceptable ? email : null, email_source: acceptable ? emailSource : null, email_confidence: acceptable ? confidence : null,
    verification_status: acceptable ? verification : email ? "rejected" : "not_found",
    linkedin: chosen.p.linkedin ?? null, person_source: chosen.p.source, person_source_url: chosen.p.source_url, is_primary: 1, alternatives: { people: alternatives, rejected_titles: rejectedTitles, notes },
  };
  let contactId: number;
  if (existing) {
    contactId = existing.id;
    update("contacts", contactId, { ...row, updated_at: new Date().toISOString() });
  } else contactId = insert("contacts", row);
  run("UPDATE contacts SET is_primary=CASE WHEN id=? THEN 1 ELSE 0 END WHERE company_id=?", [contactId, id]);

  if (acceptable) {
    setStatus(id, "contact_identified", "contact_agent", `${chosen.p.name}, ${chosen.p.title} — ${email} (${verification}, confidence ${confidence ?? "n/a"}) via Hunter.io`);
    ctx.enqueue({ agent: "outreach_agent", companyId: id, input: { contactId }, key: `outreach:initial:${id}:${contactId}` });
  } else {
    setStatus(id, "contact_unavailable", "contact_agent", `${chosen.p.name} (${chosen.p.title}) identified, but no verified email: ${notes.slice(-1)[0] || "Hunter.io found none"}. Add the email manually or research further.`);
    ctx.enqueue({ agent: "outreach_agent", companyId: id, input: { early: true }, key: `outreach:early:${id}:nocontact:${Date.now()}` });
  }
  ctx.log(`POC: ${chosen.p.name} (${chosen.p.title}); email ${acceptable ? email : "unavailable"}`, { notes, hunterPeople });
  return { contactId, email: acceptable ? email : null };
}

registerAgent("contact_agent", findContact);

/** A contact search the Growth Lead starts runs at once (not only in the hour after a Scan), then drafts the
 *  intro for the contact it finds. The draft still waits for approval. */
export async function searchContactNow(cid: number, key: string) {
  const taskId = enqueue({ agent: "contact_agent", companyId: cid, key });
  if (!taskId) return { ok: false, error: "A search for this company was just started" };
  await runNow(taskId);
  // If the GitHub worker picked it up first, wait for it to finish.
  for (let i = 0; i < 120; i++) {
    const t = get<any>("SELECT status FROM tasks WHERE id=?", [taskId]);
    if (t?.status !== "running" && t?.status !== "queued") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const t = get<any>("SELECT status, error FROM tasks WHERE id=?", [taskId]);
  for (const n of all<{ id: number }>("SELECT id FROM tasks WHERE company_id=? AND agent='outreach_agent' AND status='queued' AND id>?", [cid, taskId])) await runNow(n.id);
  const ct = get<any>("SELECT full_name, title, email FROM contacts WHERE company_id=? AND is_primary=1 ORDER BY id DESC LIMIT 1", [cid]);
  return { ok: t?.status === "succeeded", status: t?.status, error: t?.error || null, contact: ct || null };
}

