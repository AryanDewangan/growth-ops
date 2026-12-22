// Agent 5 — Database & Memory. The single place agents read shared context from and
// write records to, so no agent repeats another's research and nothing is duplicated.
import { all, get, insert, run, parseJSON, tx } from "../db.ts";
import { getSettings } from "../config.ts";
import { normalizeName } from "../util/text.ts";
import { log } from "../orchestrator.ts";

export type SourceRef = { source: string; url: string; title?: string; snippet?: string; published_at?: string | null };

export function findExistingCompany(domain: string | null, name: string): { id: number; status: string; domain: string } | undefined {
  if (domain) {
    const byDomain = get("SELECT id, status, domain FROM companies WHERE domain=?", [domain]);
    if (byDomain) return byDomain;
  }
  const norm = normalizeName(name);
  return all<{ id: number; status: string; domain: string; name: string }>("SELECT id, status, domain, name FROM companies").find((c) => normalizeName(c.name) === norm);
}

/** Create the company record (or return the existing one) and attach its discovery sources. */
export function upsertCompany(c: {
  name: string; domain: string; website: string; description?: string | null; category?: string | null;
  funding_stage?: string | null; funding_amount?: string | null; stage1?: any; runId?: number | null; origin?: string; sources: SourceRef[];
}): { id: number; created: boolean } {
  return tx(() => {
    const existing = findExistingCompany(c.domain, c.name);
    let id: number;
    let created = false;
    if (existing) {
      id = existing.id;
      run(
        `UPDATE companies SET description=COALESCE(description, ?), funding_stage=COALESCE(?, funding_stage), funding_amount=COALESCE(?, funding_amount), updated_at=datetime('now') WHERE id=?`,
        [c.description ?? null, c.funding_stage ?? null, c.funding_amount ?? null, id],
      );
    } else {
      id = insert("companies", {
        name: c.name, domain: c.domain, website: c.website, description: c.description ?? null, category: c.category ?? null,
        funding_stage: c.funding_stage ?? null, funding_amount: c.funding_amount ?? null, stage1: c.stage1 ?? null,
        discovery_run_id: c.runId ?? null, origin: c.origin ?? "discovery", status: "discovered",
      });
      insert("status_history", { company_id: id, from_status: null, to_status: "discovered", actor: "discovery_agent", reason: c.origin === "manual" ? "Added from the Growth Lead's website list" : "Shortlisted by Stage 1" });
      created = true;
    }
    for (const s of c.sources) {
      run("INSERT OR IGNORE INTO company_sources (company_id, source, url, title, snippet, published_at) VALUES (?,?,?,?,?,?)", [id, s.source, s.url, s.title ?? null, s.snippet ?? null, s.published_at ?? null]);
    }
    return { id, created };
  });
}

export function researchIsFresh(companyId: number): boolean {
  const r = get<{ last_researched_at: string | null }>("SELECT last_researched_at FROM companies WHERE id=?", [companyId]);
  if (!r?.last_researched_at) return false;
  const days = getSettings().research.freshnessDays;
  return Date.now() - Date.parse(r.last_researched_at + "Z") < days * 86400000;
}

export function saveEvidence(companyId: number, e: { signal: string; source_type: string; url?: string | null; title?: string | null; quote: string; reason: string; verification: "verified" | "inferred"; strength: "weak" | "moderate" | "strong"; extracted_by: "rules" | "llm" }) {
  run(
    `INSERT INTO evidence (company_id, signal, source_type, url, title, quote, reason, verification, strength, extracted_by)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(company_id, signal, url, quote) DO UPDATE SET reason=excluded.reason, strength=excluded.strength, verification=excluded.verification`,
    [companyId, e.signal, e.source_type, e.url ?? null, e.title ?? null, e.quote.slice(0, 600), e.reason, e.verification, e.strength, e.extracted_by],
  );
}

export function saveSourceCheck(companyId: number, c: { source: string; status: string; detail: string; url?: string | null; items?: number }) {
  run(
    `INSERT INTO source_checks (company_id, source, status, detail, url, items) VALUES (?,?,?,?,?,?)
     ON CONFLICT(company_id, source) DO UPDATE SET status=excluded.status, detail=excluded.detail, url=excluded.url, items=excluded.items, checked_at=datetime('now')`,
    [companyId, c.source, c.status, c.detail, c.url ?? null, c.items ?? 0],
  );
}

/** Everything known about a company, shaped for agents and the dashboard. */
export function companyContext(id: number) {
  const company = get<any>("SELECT * FROM companies WHERE id=?", [id]);
  if (!company) return null;
  company.stage1 = parseJSON(company.stage1, null);
  company.stage2 = parseJSON(company.stage2, null);
  const sources = all("SELECT * FROM company_sources WHERE company_id=? ORDER BY published_at DESC", [id]);
  const evidence = all("SELECT * FROM evidence WHERE company_id=? ORDER BY signal, CASE strength WHEN 'strong' THEN 0 WHEN 'moderate' THEN 1 ELSE 2 END", [id]);
  const checks = all("SELECT * FROM source_checks WHERE company_id=? ORDER BY source", [id]);
  const contacts = all<any>("SELECT * FROM contacts WHERE company_id=? ORDER BY is_primary DESC, role_rank", [id]).map((c) => ({ ...c, alternatives: parseJSON(c.alternatives, []) }));
  const primary = contacts.find((c) => c.is_primary) || null;
  return { company, sources, evidence, checks, contacts, primary };
}

export function memoryLog(message: string, companyId?: number, data?: any) {
  log("memory_agent", message, { companyId, data });
}
