// Agent 9 — CRM Operations. Keeps the CRM equal to the prospect's actual state: every status
// change and outreach/meeting event becomes an activity (deduplicated by key), and the company
// record is upserted. HubSpot is written when configured; the local ledger always is.
import { all, get, run, update, parseJSON } from "../db.ts";
import { registerAgent, enqueue, NeedsHuman, type TaskCtx } from "../orchestrator.ts";
import { classify, rule } from "../failures.ts";
import { STATUSES, onStatusChange, type Status } from "../status.ts";
import { crmAdapter } from "../integrations/crm.ts";
import { activeCrm } from "../config.ts";
import { companyContext } from "./memory.ts";

/** Record a CRM activity once. The same key never creates a second activity. */
export function recordActivity(companyId: number, type: string, summary: string, key: string, payload: any = null) {
  if (get<{ origin: string }>("SELECT origin FROM companies WHERE id=?", [companyId])?.origin === "loop_test") return; // test record: kept out of HighLevel
  const r = run("INSERT OR IGNORE INTO crm_activities (company_id, type, summary, payload, idempotency_key) VALUES (?,?,?,?,?)", [companyId, type, summary, payload ? JSON.stringify(payload) : null, key]);
  if (r.changes) enqueue({ agent: "crm_agent", companyId, key: `crm:sync:${companyId}:${key}` });
}

onStatusChange((companyId, from, to, actor, reason) => {
  const h = get<{ id: number }>("SELECT id FROM status_history WHERE company_id=? ORDER BY id DESC LIMIT 1", [companyId]);
  recordActivity(companyId, "status_change", `${STATUSES[from as Status] ?? from} → ${STATUSES[to as Status]} (${actor}): ${reason}`, `status:${companyId}:${h?.id}`, { from, to, actor, reason });
});

function snapshot(companyId: number) {
  const cc = companyContext(companyId)!;
  const meeting = get<any>("SELECT status, start_utc FROM meetings WHERE company_id=? ORDER BY id DESC LIMIT 1", [companyId]);
  const thread = get<any>("SELECT state, followups_sent, last_outbound_at, last_inbound_at FROM threads WHERE company_id=? ORDER BY id DESC LIMIT 1", [companyId]);
  return {
    name: cc.company.name, domain: cc.company.domain, status: cc.company.status, funding_stage: cc.company.funding_stage,
    icp: { decision: cc.company.icp_decision, score: cc.company.icp_score, summary: cc.company.icp_summary },
    contact: cc.primary ? { name: cc.primary.full_name, title: cc.primary.title, email: cc.primary.email, verification: cc.primary.verification_status } : null,
    conversation: thread || null, meeting: meeting || null,
  };
}

// One sync per company at a time, so two tasks can't both create the company's CRM record.
const locks = new Map<number, Promise<unknown>>();
async function syncCompany(ctx: TaskCtx) {
  const companyId = ctx.companyId!;
  const prev = locks.get(companyId) || Promise.resolve();
  const mine = prev.then(() => syncCompanyNow(ctx), () => syncCompanyNow(ctx));
  locks.set(companyId, mine.catch(() => {}));
  return mine;
}

async function syncCompanyNow(ctx: TaskCtx) {
  const companyId = ctx.companyId!;
  const snap = snapshot(companyId);
  const rec = get<any>("SELECT * FROM crm_records WHERE company_id=?", [companyId]);
  const crm = crmAdapter();
  if (!rec) run("INSERT INTO crm_records (company_id, provider) VALUES (?, ?)", [companyId, activeCrm()]);
  let extCompany = rec?.external_company_id || null;
  let extContact = rec?.external_contact_id || null;
  if (crm) {
    try {
      // A stored id is reused only if it came from the same CRM.
      extCompany = await crm.upsertCompany({ name: snap.name, domain: snap.domain, description: snap.icp.summary, status: STATUSES[snap.status as Status] }, rec?.provider === crm.name ? extCompany : null);
      // A record that is new in the CRM starts with a summary, since earlier activity isn't replayed.
      if (extCompany !== (rec?.provider === crm.name ? rec?.external_company_id : null)) {
        const icp = snap.icp.score != null ? `ICP score ${snap.icp.score}/100 (${snap.icp.decision}). ` : "";
        await crm.addNote(extCompany!, null, `[Sprinto Growth Ops] ${snap.name} (https://${snap.domain}), ${snap.funding_stage || "stage unknown"}. Stage: ${STATUSES[snap.status as Status]}. ${icp}${snap.icp.summary || ""}`.trim(), new Date().toISOString());
      }
      if (snap.contact?.email) extContact = await crm.upsertContact({ email: snap.contact.email, firstName: snap.contact.name?.split(" ")[0], lastName: snap.contact.name?.split(" ").slice(1).join(" "), title: snap.contact.title, companyName: snap.name, website: `https://${snap.domain}` }, extCompany!);
      const pending = all<any>("SELECT * FROM crm_activities WHERE company_id=? AND synced=0 ORDER BY id", [companyId]);
      for (const a of pending) {
        // Claim the row first so a crash between write and mark cannot double-post.
        const claimed = run("UPDATE crm_activities SET synced=2 WHERE id=? AND synced=0", [a.id]).changes;
        if (!claimed) continue;
        try {
          const noteId = await crm.addNote(extCompany!, extContact, `[Sprinto Growth Ops] ${a.type}: ${a.summary}`, a.created_at.replace(" ", "T") + "Z");
          update("crm_activities", a.id, { synced: 1, external_id: noteId, error: null });
        } catch (e: any) {
          update("crm_activities", a.id, { synced: 0, error: e.message });
          throw e;
        }
      }
    } catch (e: any) {
      // update_crm, under the failure table: transient → retried by the queue (3 tries) then escalated;
      // refused → escalated at once. Escalating never touches the prospect's stage: the update is
      // flagged on the CRM page for the Growth Lead to log by hand (or retry).
      const kind = classify(e) === "transient" ? "transient" : "permanent";
      const lastTry = ctx.task.attempts >= ctx.task.max_attempts;
      if (kind === "permanent" || lastTry) {
        const why = `${kind === "transient" ? `HighLevel unreachable after ${ctx.task.attempts} tries` : "HighLevel refused the update"}: ${String(e.message).slice(0, 200)}`;
        run("UPDATE crm_records SET last_error=? WHERE company_id=?", [`Needs you: log it by hand or retry. ${why}`, companyId]);
        throw new NeedsHuman(`${rule("update_crm", kind).does} ${why}`);
      }
      run("UPDATE crm_records SET last_error=? WHERE company_id=?", [e.message, companyId]);
      throw e;
    }
  } else {
    run("UPDATE crm_activities SET synced=1 WHERE company_id=? AND synced=0", [companyId]);
  }
  run("UPDATE crm_records SET stage=?, payload=?, external_company_id=?, external_contact_id=?, synced_at=datetime('now'), last_error=NULL, provider=? WHERE company_id=?", [
    snap.status, JSON.stringify(snap), extCompany, extContact, activeCrm(), companyId,
  ]);
  return { stage: snap.status, provider: activeCrm() };
}

registerAgent("crm_agent", syncCompany);

export function crmView() {
  const records = all<any>("SELECT r.*, c.name, c.domain FROM crm_records r JOIN companies c ON c.id=r.company_id ORDER BY r.synced_at DESC").map((r) => ({ ...r, payload: parseJSON(r.payload, null) }));
  const activities = all<any>("SELECT a.*, c.name FROM crm_activities a JOIN companies c ON c.id=a.company_id ORDER BY a.id DESC LIMIT 300");
  return { provider: activeCrm(), records, activities };
}
