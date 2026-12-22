// Zoho CRM + Zoho Calendar: OAuth refresh, find-then-update Accounts, Contacts upsert, Notes,
// free/busy and event creation. Network is mocked; nothing reaches Zoho.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync, readFileSync } from "node:fs";

const DB = `/tmp/sgo-zoho-test-${process.pid}.db`;
const ENVF = `/tmp/sgo-zoho-env-${process.pid}`;
process.env.DB_PATH = DB;
process.env.ENV_FILE = ENVF;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
process.env.CRM_PROVIDER = "zoho";
process.env.CALENDAR_PROVIDER = "zoho";
process.env.ZOHO_DC = "in";
process.env.ZOHO_CLIENT_ID = "1000.CLIENTID";
process.env.ZOHO_CLIENT_SECRET = "client-secret-test";
process.env.ZOHO_REFRESH_TOKEN = "1000.refresh.test";
process.env.ZOHO_CALENDAR_EMAIL = "lead@sprinto.example";
const zoho = await import("../src/integrations/zoho.ts");
const zcrm = await import("../src/integrations/zohoCrm.ts");
const cal = await import("../src/integrations/calendar.ts");
const { crmAdapter } = await import("../src/integrations/crm.ts");
const { integrationStatus, saveSettings, env } = await import("../src/config.ts");
process.on("exit", () => { rmSync(DB, { force: true }); rmSync(ENVF, { force: true }); });

type Call = { url: string; init: any };
function mock(handler: (u: URL, init: any) => any) {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const u = new URL(url);
    if (u.host === "accounts.zoho.in" && u.pathname === "/oauth/v2/token") {
      const p = new URLSearchParams(init.body);
      if (p.get("grant_type") === "authorization_code") return Response.json(p.get("code") === "1000.good.code" ? { access_token: "tok2", refresh_token: "1000.new.refresh", api_domain: "https://www.zohoapis.in", expires_in: 3600, scope: "ZohoCRM.modules.accounts.ALL" } : { error: "invalid_code" });
      return Response.json({ access_token: "tok", api_domain: "https://www.zohoapis.in", expires_in: 3600 });
    }
    const r = handler(u, init);
    if (r === 204) return new Response(null, { status: 204 });
    return r instanceof Response ? r : Response.json(r);
  }) as any;
  return { calls, restore: () => (globalThis.fetch = real), api: () => calls.filter((c) => !c.url.includes("accounts.zoho.in")) };
}
const ok = (id: string) => ({ data: [{ code: "SUCCESS", status: "success", details: { id } }] });

test("Zoho is the active CRM and calendar once configured", () => {
  const st = integrationStatus() as any;
  assert.equal(st.crm.mode, "zoho");
  assert.equal(st.calendar.mode, "zoho");
  assert.equal(crmAdapter()?.name, "zoho");
  assert.equal(cal.externalCalendar()?.name, "zoho");
});

test("sign-in: refresh token grant on the account's data centre, token cached, sent as Zoho-oauthtoken", async () => {
  zoho.resetZohoToken();
  const m = mock(() => 204);
  try {
    await zoho.zohoFetch("https://www.zohoapis.in/crm/v8/Accounts/search", { query: { criteria: "(Website:equals:a.example)" } });
    await zoho.zohoFetch("https://www.zohoapis.in/crm/v8/Accounts/search", { query: { criteria: "(Website:equals:b.example)" } });
    const tokenCalls = m.calls.filter((c) => c.url === "https://accounts.zoho.in/oauth/v2/token");
    assert.equal(tokenCalls.length, 1, "token reused");
    const p = new URLSearchParams(tokenCalls[0].init.body);
    assert.equal(p.get("grant_type"), "refresh_token");
    assert.equal(p.get("refresh_token"), "1000.refresh.test");
    assert.equal(m.api()[0].init.headers.authorization, "Zoho-oauthtoken tok");
    assert.ok(!m.api()[0].url.includes("tok"), "token never in the URL");
  } finally {
    m.restore();
  }
});

test("Accounts: matched by exact domain (Zoho's equals is a contains), updated in place or created", async () => {
  const m = mock((u, init) => {
    if (u.pathname.endsWith("/Accounts/search")) {
      const crit = u.searchParams.get("criteria")!;
      if (crit.includes("acme.example")) return { data: [{ id: "111", Website: "https://notacme.example" }, { id: "222", Website: "https://www.acme.example/" }] };
      return { data: [{ id: "333", Website: "https://bigbeta.example" }] }; // contains-match only
    }
    if (init.method === "PUT") return ok(u.pathname.split("/").pop()!);
    if (init.method === "POST" && u.pathname.endsWith("/Accounts")) return ok("999");
    throw new Error("unexpected " + u);
  });
  try {
    assert.equal(await zcrm.upsertCompany({ name: "Acme", domain: "acme.example", description: "Compliance for lenders", status: "ICP Qualified" }), "222");
    const put = m.api().find((c) => c.init.method === "PUT")!;
    assert.match(put.url, /\/crm\/v8\/Accounts\/222$/);
    assert.deepEqual(JSON.parse(put.init.body).data[0], { Account_Name: "Acme", Website: "https://acme.example", Description: "Compliance for lenders" });
    assert.equal(await zcrm.upsertCompany({ name: "Beta", domain: "beta.example", status: "x" }), "999", "a contains-only match is not the same company");
    assert.equal(zcrm.escapeCriteria("Burns,B (UK)"), "Burns\\,B \\(UK\\)");
  } finally {
    m.restore();
  }
});

test("Contacts upsert by Email linked to the Account; Notes attach to the Account", async () => {
  const m = mock((u) => (u.pathname.endsWith("/Contacts/upsert") ? ok("c1") : u.pathname.endsWith("/Notes") ? ok("n1") : 204));
  try {
    assert.equal(await zcrm.upsertContact({ email: "asha@acme.example", firstName: "Asha", lastName: "Rao", title: "CTO" }, "222"), "c1");
    const body = JSON.parse(m.api()[0].init.body);
    assert.deepEqual(body.duplicate_check_fields, ["Email"]);
    assert.deepEqual(body.data[0], { Email: "asha@acme.example", Last_Name: "Rao", Account_Name: { id: "222" }, First_Name: "Asha", Title: "CTO" });
    await zcrm.upsertContact({ email: "ceo@acme.example", firstName: "Madhu", lastName: null }, "222");
    assert.equal(JSON.parse(m.api()[1].init.body).data[0].Last_Name, "Madhu", "Last_Name is mandatory in Zoho");
    assert.equal(await zcrm.addNote("222", "c1", "[Sprinto Growth Ops] email_sent: intro", "2026-12-21T10:00:00Z"), "n1");
    const note = m.api()[2];
    assert.match(note.url, /\/crm\/v8\/Accounts\/222\/Notes$/);
    assert.deepEqual(JSON.parse(note.init.body).data[0].Parent_Id, { module: { api_name: "Accounts" }, id: "222" });
  } finally {
    m.restore();
  }
});

test("a Zoho error reports Zoho's reason", async () => {
  const m = mock(() => Response.json({ data: [{ code: "MANDATORY_NOT_FOUND", status: "error", message: "required field not found", details: { api_name: "Last_Name" } }] }));
  try {
    await assert.rejects(() => zcrm.upsertContact({ email: "x@acme.example" }, "222"), /MANDATORY_NOT_FOUND/);
  } finally {
    m.restore();
  }
});

test("free/busy: Zoho times parsed, window padded for Zoho's zone-less dates and clipped back", async () => {
  assert.equal(cal.zohoTime("2026-12-22T04:30:00.000Z"), "20261222T043000Z");
  assert.equal(cal.zohoTime("2026-12-22T04:30:00.000Z", false), "20261222T043000");
  assert.equal(cal.fromZohoTime("20261222T043000Z"), "2026-12-22T04:30:00.000Z");
  const m = mock((u) => {
    assert.equal(u.pathname, "/api/v1/calendars/freebusy");
    assert.equal(u.searchParams.get("uemail"), "lead@sprinto.example");
    assert.equal(u.searchParams.get("sdate"), "20261221T043000"); // one day before
    assert.equal(u.searchParams.get("edate"), "20261223T123000"); // one day after
    return { freebusy: [
      { startTime: "20261222T050000Z", endTime: "20261222T053000Z", fbtype: "busy" },
      { startTime: "20261221T050000Z", endTime: "20261221T060000Z", fbtype: "busy" }, // outside the real window
      { startTime: "20261222T070000Z", endTime: "20261222T080000Z", fbtype: "free" },
    ] };
  });
  try {
    const busy = await cal.busyBetween("2026-12-22T04:30:00.000Z", "2026-12-22T12:30:00.000Z");
    assert.deepEqual(busy.map((b) => [b.start, b.end, b.kind]), [["2026-12-22T05:00:00.000Z", "2026-12-22T05:30:00.000Z", "busy"]]);
    assert.ok(m.api()[0].url.startsWith("https://calendar.zoho.in/api/v1/"));
  } finally {
    m.restore();
  }
});

test("booking: event on the default calendar in Zoho's GMT format, invite to the attendee (test inbox honoured)", async () => {
  saveSettings({ outreach: { testInbox: "me@test.example" } } as any);
  const m = mock((u, init) => {
    if (u.pathname === "/api/v1/calendars") return { calendars: [{ uid: "cal-other", name: "Team", isdefault: false }, { uid: "cal-main", name: "My Calendar", isdefault: true }] };
    if (u.pathname === "/api/v1/calendars/cal-main/events" && init.method === "POST") return { events: [{ uid: "evt-123" }] };
    throw new Error("unexpected " + u);
  });
  try {
    const uid = await cal.createZohoEvent({ meetingId: 7, title: "Sprinto x Acme", startUtc: "2026-12-22T05:30:00.000Z", endUtc: "2026-12-22T06:00:00.000Z", attendees: ["asha@acme.example"], description: "Intro call" });
    assert.equal(uid, "evt-123");
    const post = m.api().find((c) => c.init.method === "POST")!;
    const ev = JSON.parse(new URL(post.url).searchParams.get("eventdata")!);
    assert.deepEqual(ev.dateandtime, { timezone: "Asia/Kolkata", start: "20261222T053000Z", end: "20261222T060000Z" });
    assert.deepEqual(ev.attendees, [{ email: "blacklistgamers05@gmail.com", permission: 1, attendance: 1 }]);
    assert.equal(ev.notify_attendee, 2);
    assert.match(ev.description, /\[sgo-meeting-7\]/);
  } finally {
    m.restore();
    saveSettings({ outreach: { testInbox: "" } } as any);
  }
});

test("connect: a one-time code becomes a refresh token saved to .env and live at once", async () => {
  writeFileSync(ENVF, "ZOHO_DC=in\nZOHO_REFRESH_TOKEN=\nOTHER=keep\n");
  const m = mock(() => 204);
  try {
    await assert.rejects(() => zoho.exchangeGrantCode("1000.bad.code"), /invalid_code: the code is wrong or expired/);
    const r = await zoho.exchangeGrantCode("1000.good.code");
    assert.equal(r.saved, true);
    const saved = readFileSync(ENVF, "utf8");
    assert.match(saved, /^ZOHO_REFRESH_TOKEN=1000\.new\.refresh$/m);
    assert.match(saved, /^OTHER=keep$/m);
    assert.equal(env.zoho.refreshToken, "1000.new.refresh");
  } finally {
    m.restore();
  }
});
