// Runs in a worker thread: holds the one Postgres connection and answers queries from the
// main thread, which waits on a shared flag (see db.ts). This keeps the app's database
// calls synchronous, as they were with SQLite, while the data lives in Supabase.
import { workerData } from "node:worker_threads";

const { sab, port, url, schema } = workerData;
const flag = new Int32Array(sab);

/** @type {{ query(sql: string, values?: any[]): Promise<{ rows: any[]; rowCount: number }>, exec(sql: string): Promise<void> } | null} */
let client = null;

async function connect(attempt = 0) {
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
  try {
    await c.connect();
  } catch (e) {
    // Supabase's pooler allows a fixed number of clients: when it's full, wait and try again (a new client each time).
    if (attempt >= 5 || !/max clients|too many|EMAXCONN/i.test(e.message || "")) throw e;
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    return connect(attempt + 1);
  }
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
    end: () => c.end().catch(() => {}),
  };
}

// Close the connection after a short idle spell, so many app copies (Vercel instances, the
// worker, a laptop) never hold all of Supabase's pooler slots while doing nothing.
const IDLE_MS = 10000;
let idleTimer = null;
function closeWhenIdle() {
  clearTimeout(idleTimer);
  if (!client?.end) return; // in-memory test database: keep it
  idleTimer = setTimeout(() => {
    const c = client;
    client = null;
    c?.end?.();
  }, IDLE_MS);
  idleTimer.unref?.();
}

port.on("message", async (m) => {
  clearTimeout(idleTimer); // never close the connection while a query runs
  let reply;
  try {
    if (m.close) {
      // End of a Vercel request: hand the pooler slot back before the instance is paused.
      const c = client;
      if (c?.end) {
        client = null;
        await c.end();
      }
      reply = { rows: [], rowCount: 0 };
    } else {
      if (!client) client = await connect();
      if (m.exec) {
        await client.exec(m.sql);
        reply = { rows: [], rowCount: 0 };
      } else reply = await client.query(m.sql, m.values);
    }
  } catch (e) {
    if (/terminat|ECONNRESET|Connection|closed/i.test(e.message || "")) {
      client?.end?.();
      client = null;
    }
    reply = { error: e.message, code: e.code, detail: e.detail };
  }
  closeWhenIdle();
  port.postMessage(reply);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
