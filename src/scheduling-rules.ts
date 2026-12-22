// Hard scheduling constraints, enforced in code (not left to a prompt):
// 30-minute calls, weekdays only, within the HighLevel calendar's hours (13:30–22:30 IST), never back-to-back, no conflicts.
import type { Busy } from "./integrations/calendar.ts";

const IST_OFFSET_MIN = 330; // India has no DST

export type SchedCfg = { durationMinutes: number; dayStart: string; dayEnd: string; minGapMinutes: number; slotStepMinutes: number; minLeadHours: number; maxOffersPerDay: number; holidays?: string[] };

/** IST calendar date as YYYY-MM-DD. */
export function istDate(d: Date): string {
  const p = istParts(d);
  return `${p.y}-${String(p.m + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

export function istParts(d: Date) {
  const t = new Date(d.getTime() + IST_OFFSET_MIN * 60000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), wd: t.getUTCDay(), hh: t.getUTCHours(), mm: t.getUTCMinutes() };
}
export function fromIst(y: number, m: number, d: number, hh: number, mm: number): Date {
  return new Date(Date.UTC(y, m, d, hh, mm) - IST_OFFSET_MIN * 60000);
}
const hm = (s: string) => {
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
};

export function formatIst(iso: string, durationMinutes = 30): string {
  const s = new Date(iso);
  const e = new Date(s.getTime() + durationMinutes * 60000);
  const day = s.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
  const t = (x: Date) => x.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
  return `${day}, ${t(s)}–${t(e)} IST`;
}

export type Check = { ok: boolean; problems: string[] };

/**
 * Is [start, start+duration) bookable? `busy` holds calendar events and held slots;
 * items with kind 'intro_call' must also keep `minGapMinutes` of space around them.
 */
export function validateSlot(startIso: string, busy: Busy[], cfg: SchedCfg, opts: { now?: Date; minLeadHours?: number } = {}): Check {
  const problems: string[] = [];
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) return { ok: false, problems: ["not a valid time"] };
  const end = new Date(start.getTime() + cfg.durationMinutes * 60000);
  const p = istParts(start);
  const pe = istParts(end);
  if (p.wd === 0 || p.wd === 6) problems.push("falls on a weekend (weekdays only)");
  else if (cfg.holidays?.includes(istDate(start))) problems.push("falls on a holiday");
  const sMin = p.hh * 60 + p.mm;
  const eMin = pe.d === p.d ? pe.hh * 60 + pe.mm : 24 * 60 + pe.hh * 60 + pe.mm;
  if (sMin < hm(cfg.dayStart) || eMin > hm(cfg.dayEnd)) problems.push(`outside ${cfg.dayStart}–${cfg.dayEnd} IST`);
  const now = opts.now ?? new Date();
  const lead = opts.minLeadHours ?? cfg.minLeadHours;
  if (start.getTime() < now.getTime() + lead * 3600000) problems.push(lead > 0 ? `less than ${lead}h from now` : "in the past");
  for (const b of busy) {
    const bs = Date.parse(b.start);
    const be = Date.parse(b.end);
    if (bs < end.getTime() && be > start.getTime()) {
      problems.push(b.kind === "closed" ? `not open on the HighLevel calendar (${formatIst(b.start, (be - bs) / 60000)})` : `conflicts with ${b.kind === "intro_call" ? "another intro call" : "a calendar event"} (${formatIst(b.start, (be - bs) / 60000)})`);
      continue;
    }
    if (b.kind === "intro_call") {
      const gap = cfg.minGapMinutes * 60000;
      if (bs < end.getTime() + gap && be > start.getTime() - gap) problems.push(`would be back-to-back with another intro call (${formatIst(b.start, (be - bs) / 60000)}); ${cfg.minGapMinutes} min gap required`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Offerable slots, earliest first, at most `maxOffersPerDay` per day so options are spread out. */
export function findSlots(busy: Busy[], cfg: SchedCfg, count: number, opts: { now?: Date; notBefore?: Date; days?: number } = {}): string[] {
  const now = opts.now ?? new Date();
  const from = opts.notBefore && opts.notBefore > now ? opts.notBefore : now;
  const out: string[] = [];
  const startP = istParts(from);
  for (let dayOffset = 0; dayOffset < (opts.days ?? 21) && out.length < count; dayOffset++) {
    const base = fromIst(startP.y, startP.m, startP.d + dayOffset, 0, 0);
    const bp = istParts(base);
    if (bp.wd === 0 || bp.wd === 6 || cfg.holidays?.includes(istDate(base))) continue;
    let perDay = 0;
    // Prefer late morning and mid-afternoon before edge-of-day times.
    const minutes: number[] = [];
    for (let m = hm(cfg.dayStart); m + cfg.durationMinutes <= hm(cfg.dayEnd); m += cfg.slotStepMinutes) minutes.push(m);
    const pref = hm(cfg.dayStart) + 120; // two hours into the working day first, then outwards
    minutes.sort((a, b) => Math.abs(a - pref) - Math.abs(b - pref));
    for (const m of minutes) {
      if (perDay >= cfg.maxOffersPerDay || out.length >= count) break;
      const s = fromIst(bp.y, bp.m, bp.d, Math.floor(m / 60), m % 60);
      if (s < from) continue;
      const offeredSoFar: Busy[] = out.map((o) => ({ start: o, end: new Date(Date.parse(o) + cfg.durationMinutes * 60000).toISOString(), kind: "intro_call" }));
      if (validateSlot(s.toISOString(), [...busy, ...offeredSoFar], cfg, { now }).ok) {
        out.push(s.toISOString());
        perDay++;
      }
    }
  }
  return out.sort();
}
