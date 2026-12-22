// Runs in a worker thread: holds the one Postgres connection and answers queries from the
// main thread, which waits on a shared flag (see db.ts). This keeps the app's database
// calls synchronous, as they were with SQLite, while the data lives in Supabase.
import { workerData } from "node:worker_threads";

const { sab, port, url, schema } = workerData;
const flag = new Int32Array(sab);

/** @type {{ query(sql: string, values?: any[]): Promise<{ rows: any[]; rowCount: number }>, exec(sql: string): Promise<void> } | null} */
let client = null;

async function connect() {
  if (url.startsWith("pglite:")) {
    // In-memory Postgres for the test suite.
    const { PGlite } = await import("@electric-sql/pglite");
    const parsers = { 20: (v) => Number(v), 1700: (v) => Number(v) };
    const pg = new PGlite({ parsers });
    await pg.exec(`CREATE SCHEMA IF NOT EXISTS ${schema}; SET search_path TO ${schema}, public; SET TIME ZONE 'UTC';`);
    return {
      query: async (sql, values) => {
        const r = await pg.query(sql, values ?? [], { parsers });
        return { rows: r.rows, rowCount: r.affectedRows ?? 0 };
      },
      exec: async (sql) => {
        await pg.exec(sql);
      },
    };
  }
  const pg = (await import("pg")).default;
  pg.types.setTypeParser(20, (v) => Number(v)); // bigint → number (ids, counts)
  pg.types.setTypeParser(1700, (v) => Number(v)); // numeric → number
  const c = new pg.Client({ connectionString: url, ssl: url.includes("sslmode=disable") ? false : { rejectUnauthorized: false }, statement_timeout: 60000 });
  c.on("error", () => {
    client = null; // dropped connection: reconnect on the next query
  });
  await c.connect();
  await c.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await c.query(`SET search_path TO ${schema}, public`);
  await c.query(`SET TIME ZONE 'UTC'`);
  return {
    query: async (sql, values) => {
      const r = await c.query(sql, values);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    },
    exec: async (sql) => {
      await c.query(sql);
    },
  };
}

port.on("message", async (m) => {
  let reply;
  try {
    if (!client) client = await connect();
    if (m.exec) {
      await client.exec(m.sql);
      reply = { rows: [], rowCount: 0 };
    } else reply = await client.query(m.sql, m.values);
  } catch (e) {
    if (/terminat|ECONNRESET|Connection|closed/i.test(e.message || "")) client = null;
    reply = { error: e.message, code: e.code, detail: e.detail };
  }
  port.postMessage(reply);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
