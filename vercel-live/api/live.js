// GET /api/live — the Live page's data, read from the Supabase copy. Needs the viewer password.
// Environment variables (set in Vercel → Project → Settings → Environment Variables):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (server-side only, never sent to the browser), LIVE_PASSWORD.
import { createHash, timingSafeEqual } from "node:crypto";
import { buildLive } from "./_core.js";

const QUERIES = {
  companies: "companies?select=id,name,domain,icp_score,icp_decision,status,funding_stage,funding_amount,icp_summary,origin",
  evidence: "evidence?select=id,company_id,signal,quote,source_type,url,verification,strength",
  contacts: "contacts?select=id,company_id,full_name,title,email,verification_status,is_primary,role_rank",
  drafts: "drafts?select=id,company_id,contact_id,kind,subject,body,body_original,status,lint,meta,approved_at,created_at&status=in.(pending_approval,approved,sent,rejected)",
  edits: "edits?select=draft_id,edit_ratio",
  threads: "threads?select=id,company_id,subject,state,followups_sent",
  messages: "messages?select=id,thread_id,direction,from_addr,to_addr,subject,body,at,intent,needs_human,handled,handled_note,analysis&order=id.desc&limit=400",
  meetings: "meetings?select=id,company_id,contact_id,status,start_utc,updated_at,proposed_slots,invite_sent",
  agent_log: "agent_log?select=id,agent,level,message,data,at,company_id&level=neq.debug&order=id.desc&limit=80",
};

const digest = (s) => createHash("sha256").update(String(s)).digest();
function passwordOk(given) {
  const want = process.env.LIVE_PASSWORD;
  if (!want || !given) return false;
  return timingSafeEqual(digest(given), digest(want));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "GET only" });
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url || !key || !process.env.LIVE_PASSWORD) return res.status(503).json({ error: "Not set up yet: add SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and LIVE_PASSWORD in Vercel's environment variables, then redeploy." });
  if (!passwordOk(req.headers["x-live-password"])) return res.status(401).json({ error: "Wrong password" });
  try {
    const entries = await Promise.all(Object.entries(QUERIES).map(async ([name, q]) => {
      const r = await fetch(`${url}/rest/v1/${q}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
      if (!r.ok) throw new Error(`${name}: Supabase answered ${r.status}`);
      return [name, await r.json()];
    }));
    return res.status(200).json(buildLive(Object.fromEntries(entries)));
  } catch (e) {
    return res.status(502).json({ error: `Couldn't read Supabase (${e.message}).` });
  }
}
