import { test } from "node:test";
import assert from "node:assert/strict";
import { validateSlot, findSlots, fromIst, istParts, type SchedCfg } from "../src/scheduling-rules.ts";

const cfg: SchedCfg = { durationMinutes: 30, dayStart: "10:00", dayEnd: "18:00", minGapMinutes: 30, slotStepMinutes: 30, minLeadHours: 18, maxOffersPerDay: 1 };
// Monday 21 Dec 2026, 09:00 IST
const now = fromIst(2026, 11, 21, 9, 0);
const ist = (d: number, h: number, m = 0) => fromIst(2026, 11, d, h, m).toISOString();

test("accepts a weekday slot inside 10:00–18:00 IST", () => {
  assert.equal(validateSlot(ist(22, 11, 0), [], cfg, { now }).ok, true);
});

test("rejects weekends", () => {
  const r = validateSlot(ist(26, 11, 0), [], cfg, { now }); // Saturday
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /weekend/);
});

test("rejects slots that start before 10:00 or end after 18:00 IST", () => {
  assert.equal(validateSlot(ist(22, 9, 30), [], cfg, { now }).ok, false);
  assert.equal(validateSlot(ist(22, 17, 45), [], cfg, { now }).ok, false);
  assert.equal(validateSlot(ist(22, 17, 30), [], cfg, { now }).ok, true); // ends exactly 18:00
});

test("rejects conflicts with busy events", () => {
  const busy = [{ start: ist(22, 11, 0), end: ist(22, 12, 0), kind: "busy" as const }];
  assert.equal(validateSlot(ist(22, 11, 30), busy, cfg, { now }).ok, false);
  assert.equal(validateSlot(ist(22, 12, 0), busy, cfg, { now }).ok, true); // other meetings may be adjacent
});

test("never books two intro calls back-to-back", () => {
  const intro = [{ start: ist(22, 11, 0), end: ist(22, 11, 30), kind: "intro_call" as const }];
  const r = validateSlot(ist(22, 11, 30), intro, cfg, { now });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /back-to-back/);
  assert.equal(validateSlot(ist(22, 10, 30), intro, cfg, { now }).ok, false);
  assert.equal(validateSlot(ist(22, 12, 0), intro, cfg, { now }).ok, true); // 30 min gap
});

test("respects minimum lead time", () => {
  assert.equal(validateSlot(ist(21, 14, 0), [], cfg, { now }).ok, false);
  assert.equal(validateSlot(ist(21, 14, 0), [], cfg, { now, minLeadHours: 2 }).ok, true);
});

test("findSlots offers valid, spread-out weekday slots", () => {
  const slots = findSlots([], cfg, 3, { now });
  assert.equal(slots.length, 3);
  const days = new Set(slots.map((s) => istParts(new Date(s)).d));
  assert.equal(days.size, 3, "one offer per day");
  for (const s of slots) assert.equal(validateSlot(s, [], cfg, { now }).ok, true);
});

test("findSlots avoids busy time and other intro calls", () => {
  const busy = [
    { start: ist(22, 10, 0), end: ist(22, 18, 0), kind: "busy" as const },
    { start: ist(23, 11, 30), end: ist(23, 12, 0), kind: "intro_call" as const },
  ];
  const slots = findSlots(busy, cfg, 2, { now });
  for (const s of slots) {
    assert.equal(validateSlot(s, busy, cfg, { now }).ok, true);
    assert.notEqual(istParts(new Date(s)).d, 22);
  }
});
