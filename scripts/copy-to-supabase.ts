// One-time copy of the laptop database (data/growth-ops.db) into the Supabase Postgres
// database the hosted app uses (schema "app"). Keeps every id, so links between records stay.
// Refuses to run if Supabase already holds companies, unless --force (which replaces them).
// Usage: node --env-file=.env scripts/copy-to-supabase.ts [--force]
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { existsSync } from "node:fs";

if (!process.env.DATABASE_URL) {
  console.error("Add DATABASE_URL (Supabase → Connect → Session pooler) to .env first.");
  process.exit(1);
}
const root = path.resolve(import.meta.dirname, "..");
const file = process.env.DB_PATH || path.join(root, "data", "growth-ops.db");
if (!existsSync(file)) {
  console.error(`No local database at ${file}`);
  process.exit(1);
}
const { all, get, execSql } = await import("../src/db.ts"); // connects to Supabase and creates the schema
const local = new DatabaseSync(file, { readOnly: true });

// Parents before children (foreign keys). The old copy-to-Supabase bookkeeping isn't needed.
const TABLES = [
  "settings", "runs", "tasks", "task_attempts", "agent_log", "candidates", "companies", "company_sources", "evidence",
  "source_checks", "contacts", "threads", "meetings", "drafts", "messages", "calendar_events", "crm_records", "crm_activities",
  "status_history", "edits", "preferences", "approved_examples", "icp_scans", "scraper_usage", "actions", "suppressions",
];
const force = process.argv.includes("--force");
const existing = get<{ n: number }>("SELECT COUNT(*) n FROM companies")!.n;
if (existing && !force) {
  console.error(`Supabase already has ${existing} companies. Run with --force to replace everything there with the laptop's data.`);
  process.exit(1);
}
const q = (v: any) => (v === null || v === undefined ? "NULL" : typeof v === "number" || typeof v === "bigint" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const pgCols = (t: string) => new Set(all<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?", [t]).map((c) => c.column_name));

execSql(`BEGIN; TRUNCATE ${[...TABLES].reverse().join(", ")} RESTART IDENTITY CASCADE;`);
try {
  for (const t of TABLES) {
    const rows = local.prepare(`SELECT * FROM ${t}`).all() as Record<string, any>[];
    if (!rows.length) {
      console.log(`${t.padEnd(18)} 0`);
      continue;
    }
    const target = pgCols(t);
    const cols = Object.keys(rows[0]).filter((c) => target.has(c));
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      execSql(`INSERT INTO ${t} (${cols.join(",")}) VALUES ${chunk.map((r) => `(${cols.map((c) => q(r[c])).join(",")})`).join(",")}`);
    }
    if (target.has("id")) execSql(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM ${t}), false)`);
    console.log(`${t.padEnd(18)} ${rows.length}`);
  }
  execSql("COMMIT");
} catch (e) {
  execSql("ROLLBACK");
  throw e;
}
console.log("Done: Supabase now holds the laptop's data.");
process.exit(0);
