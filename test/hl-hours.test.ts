// The app only offers times the HighLevel calendar itself lists as free.
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.DISABLE_CRON = "1";
process.env.HIGHLEVEL_TOKEN ||= "pit-test";
process.env.HIGHLEVEL_LOCATION_ID ||= "loc-test";
process.env.HIGHLEVEL_CALENDAR_ID ||= "cal-test";
const { highlevelClosed } = await import("../src/integrations/highlevel.ts");
const { validateSlot } = await import("../src/scheduling-rules.ts");
const { getSettings } = await import("../src/config.ts");

test("times HighLevel doesn't list are closed; listed ones stay bookable", async () => {
  const real = globalThis.fetch;
  // Monday 2027-03-08: HighLevel offers 13:30–15:00 IST only.
  const day = "2027-03-08";
  const slots = ["13:30", "14:00", "14:30"].map((t) => `${day}T${t}:00+05:30`);
  globalThis.fetch = (async (u: any) => {
    const url = new URL(String(u));
    if (url.pathname.endsWith("/free-slots")) return new Response(JSON.stringify({ [day]: { slots } }), { status: 200 });
    return new Response(JSON.stringify({ events: [] }), { status: 200 });
  }) as any;
  try {
    const from = new Date(`${day}T00:00:00+05:30`).toISOString(), to = new Date(`${day}T23:59:00+05:30`).toISOString();
    const closed = await highlevelClosed(from, to);
    const cfg = { ...getSettings().scheduling, holidays: [] };
    const now = new Date(`${day}T00:00:00+05:30`);
    assert.equal(validateSlot(`${day}T14:00:00+05:30`, closed, cfg, { now, minLeadHours: 0 }).ok, true);
    const late = validateSlot(`${day}T16:00:00+05:30`, closed, cfg, { now, minLeadHours: 0 });
    assert.equal(late.ok, false);
    assert.match(late.problems.join(" "), /not open on the HighLevel calendar/);
    assert.equal(validateSlot(`${day}T10:00:00+05:30`, closed, cfg, { now, minLeadHours: 0 }).problems.some((p) => /outside 13:30–22:30/.test(p)), true);
  } finally {
    globalThis.fetch = real;
  }
});
