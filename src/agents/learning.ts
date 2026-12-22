// Agent 10 — Feedback & Learning. Turns the Growth Lead's edits into writing preferences,
// separating recurring preferences from company-specific and one-off corrections.
import { z } from "zod";
import { all, get, insert, run, update, parseJSON } from "../db.ts";
import { getSettings } from "../config.ts";
import { log } from "../orchestrator.ts";
import { llmEnabled, structured } from "../llm.ts";
import { editRatio, splitSentences, wordCount, normalizeName } from "../util/text.ts";
import { situationFor, changedParts } from "./corrections.ts";

export const GENERIC_OPENING = /\b(hope (this|you|all)[^.?!]{0,30}(well|good|great)|I came across|my name is|I wanted to reach out|I'm reaching out|I am reaching out|just wanted to|quick (note|question) to introduce|allow me to introduce|I'm writing to|I am writing to|trust this (email|message) finds)\b/i;

// ---------- email anatomy ----------
const GREETING = /^(hi|hello|hey|dear|good (morning|afternoon))\b[^\n]{0,40}[,!]?\s*$/i;
const SIGNOFF = /^(best|thanks|thank you|cheers|regards|kind regards|warm regards|best regards|talk soon|sincerely|-- ?)\b/i;

export function emailParts(body: string) {
  const lines = body.replace(/\r/g, "").split("\n");
  let greeting = "";
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i < lines.length && GREETING.test(lines[i].trim())) greeting = lines[i++].trim();
  let end = lines.length;
  for (let j = i; j < lines.length; j++) {
    if (SIGNOFF.test(lines[j].trim())) {
      end = j;
      break;
    }
  }
  const core = lines.slice(i, end).join("\n");
  const signoff = lines.slice(end).join("\n").trim();
  const sentences = core.split(/\n+/).flatMap((l) => splitSentences(l)).filter((s) => s.trim());
  return { greeting, sentences, signoff, core };
}

export function ctaOf(sentences: string[]): string {
  for (let i = sentences.length - 1; i >= 0; i--) if (/\?\s*$/.test(sentences[i]) || /\b(call|chat|meet|time|worth|open to|interested|let me know)\b/i.test(sentences[i])) return sentences[i];
  return sentences[sentences.length - 1] || "";
}

export function sprintoIndex(sentences: string[]): number {
  return sentences.findIndex((s) => /\bSprinto\b/i.test(s));
}

// ---------- preferences ----------
export type Pref = { id: number; category: string; key: string; rule: string; scope: string; status: string; support_count: number; value: any; source: string; company_id: number | null };

export function listPreferences(): Pref[] {
  return all<any>("SELECT * FROM preferences ORDER BY status='active' DESC, support_count DESC, updated_at DESC").map((p) => ({ ...p, value: parseJSON(p.value, null), edit_ids: parseJSON(p.edit_ids, []) }));
}

/** Preferences the outreach agent must follow for this company. */
export function activePreferences(companyId?: number | null): Pref[] {
  return listPreferences().filter((p) => p.status === "active" && (p.scope === "recurring" || (p.scope === "company_specific" && p.company_id === companyId)));
}

export function prefNumber(prefs: Pref[], key: string): number | null {
  const p = prefs.find((x) => x.key === key);
  const vals: number[] = p?.value?.values || [];
  if (!vals.length) return null;
  const s = [...vals].slice(-5).sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function seedPreferences() {
  const seeds = [
    { category: "opening", key: "opening:avoid_generic", rule: "Open with a specific, verifiable observation about the prospect's company. No pleasantries or self-introductions.", value: null },
    { category: "pitch_placement", key: "pitch:later", rule: "Do not mention Sprinto in the first two sentences; describe their likely challenge first.", value: { values: [3] } },
    { category: "cta", key: "cta:max_words", rule: "End with one short call to action (about 10 words or fewer).", value: { values: [10] } },
  ];
  for (const s of seeds) {
    // UNIQUE(key, scope, company_id) can't catch duplicates when company_id is NULL, so check first.
    if (get("SELECT 1 FROM preferences WHERE key=? AND scope='recurring' AND company_id IS NULL", [s.key])) continue;
    run("INSERT OR IGNORE INTO preferences (category, key, rule, scope, status, support_count, value, source, company_id) VALUES (?,?,?, 'recurring', 'active', 1, ?, 'seed', NULL)", [s.category, s.key, s.rule, s.value ? JSON.stringify(s.value) : null]);
  }
}

type Obs = { category: string; key: string; rule: string; scope: "recurring" | "company_specific" | "one_off"; value?: number | string | null; snippet?: string };

function upsertPreference(o: Obs, editId: number, companyId: number | null) {
  const promoteAfter = getSettings().learning.promoteAfter;
  const cid = o.scope === "recurring" ? null : companyId;
  const existing = get<any>("SELECT * FROM preferences WHERE key=? AND scope=? AND company_id IS ?", [o.key, o.scope, cid]);
  if (existing) {
    const ids = parseJSON<number[]>(existing.edit_ids, []);
    if (ids.includes(editId)) return;
    const value = parseJSON<any>(existing.value, null) || {};
    if (typeof o.value === "number") value.values = [...(value.values || []), o.value];
    else if (typeof o.value === "string") value.text = o.value;
    const support = existing.support_count + 1;
    // Recurring preferences become active after enough independent edits, unless the Growth Lead disabled them.
    const status = existing.status === "disabled" ? "disabled" : o.scope === "recurring" && support >= promoteAfter ? "active" : existing.status;
    update("preferences", existing.id, { support_count: support, edit_ids: [...ids, editId], value, rule: existing.source === "manual" ? existing.rule : o.rule, status, updated_at: new Date().toISOString() });
  } else {
    const value = typeof o.value === "number" ? { values: [o.value] } : typeof o.value === "string" ? { text: o.value } : null;
    insert("preferences", { category: o.category, key: o.key, rule: o.rule, scope: o.scope, status: o.scope === "recurring" && promoteAfter <= 1 ? "active" : "candidate", support_count: 1, value, source: "learned", edit_ids: [editId], company_id: cid });
  }
}

/** Deterministic diff analysis (always runs; the model's analysis is added when configured). */
export function analyzeRules(before: string, after: string, companyName: string): Obs[] {
  const b = emailParts(before);
  const a = emailParts(after);
  const obs: Obs[] = [];
  const companyTok = normalizeName(companyName);
  const mentionsCompany = (s: string) => normalizeName(s).includes(companyTok);

  if (b.sentences[0] && a.sentences[0] && editRatio(b.sentences[0], a.sentences[0]) > 0.4) {
    const generic = b.sentences[0].match(GENERIC_OPENING);
    if (generic || (!mentionsCompany(b.sentences[0]) && mentionsCompany(a.sentences[0]))) {
      obs.push({ category: "opening", key: "opening:avoid_generic", rule: "Open with a specific, verifiable observation about the prospect's company. No pleasantries or self-introductions.", scope: "recurring", snippet: `${b.sentences[0]} → ${a.sentences[0]}` });
    }
    if (generic) obs.push({ category: "avoid_phrase", key: `avoid:${generic[0].toLowerCase()}`, rule: `Never use the phrase “${generic[0]}”.`, scope: "recurring", value: generic[0] });
  }
  const bi = sprintoIndex(b.sentences);
  const ai = sprintoIndex(a.sentences);
  if (bi >= 0 && ai > bi) obs.push({ category: "pitch_placement", key: "pitch:later", rule: `Mention Sprinto no earlier than sentence ${ai + 1}; lead with their situation.`, scope: "recurring", value: ai + 1 });
  if (bi >= 0 && ai < 0) obs.push({ category: "pitch_placement", key: "pitch:minimal", rule: "Keep the product mention minimal; the first email can work without naming Sprinto's features.", scope: "recurring" });

  const bc = ctaOf(b.sentences);
  const ac = ctaOf(a.sentences);
  if (bc && ac && wordCount(ac) < wordCount(bc) * 0.75) obs.push({ category: "cta", key: "cta:max_words", rule: `Keep the call to action to about ${wordCount(ac)} words, e.g. “${ac}”.`, scope: "recurring", value: wordCount(ac) });

  const bw = wordCount(b.core);
  const aw = wordCount(a.core);
  if (aw < bw * 0.8) obs.push({ category: "length", key: "length:max_words", rule: `Keep the email body under about ${Math.ceil(aw / 10) * 10} words.`, scope: "recurring", value: Math.ceil(aw / 10) * 10 });

  if (b.signoff && a.signoff && b.signoff !== a.signoff) obs.push({ category: "structure", key: "signoff", rule: `Sign off as: “${a.signoff.split("\n")[0]}”.`, scope: "recurring", value: a.signoff });

  // Whole sentences removed (excluding opening/CTA, handled above).
  for (const s of b.sentences.slice(1)) {
    if (s === bc) continue;
    // A sentence that was reworded (most of its words survive) was kept, not removed.
    const words = (x: string) => new Set(x.toLowerCase().match(/[a-z0-9']+/g) || []);
    const sw = words(s);
    const overlap = (x: string) => { const xw = words(x); let n = 0; for (const w of sw) if (xw.has(w)) n++; return sw.size ? n / sw.size : 0; };
    const kept = a.sentences.some((x) => editRatio(s, x) < 0.5 || overlap(x) >= 0.5);
    if (kept) continue;
    if (mentionsCompany(s)) obs.push({ category: "other", key: `fact:${normalizeName(s).slice(0, 40)}`, rule: `Removed a company-specific statement: “${s}”. Check facts about ${companyName} before reusing.`, scope: "company_specific", snippet: s });
    else if (/\b(leverage|synerg|cutting-edge|game-?chang|revolutioni|seamless|robust|world-class|best-in-class)\w*/i.test(s)) {
      const w = s.match(/\b(leverage|synerg\w*|cutting-edge|game-?chang\w*|revolutioni\w*|seamless\w*|robust|world-class|best-in-class)/i)![0].toLowerCase();
      obs.push({ category: "tone", key: `avoid:${w}`, rule: `Avoid buzzwords such as “${w}”.`, scope: "recurring", value: w });
    } else obs.push({ category: "other", key: `removed:${normalizeName(s).slice(0, 40)}`, rule: `Removed: “${s}”.`, scope: "one_off", snippet: s });
  }
  return obs;
}

async function analyzeLLM(before: string, after: string, companyName: string, existing: Pref[]): Promise<Obs[]> {
  const Schema = z.object({
    observations: z.array(z.object({
      category: z.enum(["opening", "pitch_placement", "cta", "length", "tone", "avoid_phrase", "structure", "other"]),
      key: z.string().describe("Reuse an existing key when it is the same preference; otherwise a new short snake_case key prefixed with the category"),
      rule: z.string().describe("Instruction for future emails, imperative, one sentence"),
      scope: z.enum(["recurring", "company_specific", "one_off"]),
      value: z.number().nullable().describe("A number when the rule has one (e.g. max words), else null"),
    })),
  });
  const r = await structured({
    agent: "learning_agent",
    effort: "medium",
    system:
      "You study how a sales Growth Lead edits outreach drafts, to learn her writing preferences. Compare BEFORE and AFTER. Report only real, generalisable preferences as 'recurring' (style, structure, tone, length, phrases to avoid). Mark corrections that only make sense for this company (facts, names, their product) as 'company_specific', and isolated fixes (typos, a single word choice with no pattern) as 'one_off'. Do not invent preferences the edit does not show.",
    prompt: `Company: ${companyName}\n\nExisting preference keys:\n${existing.map((p) => `- ${p.key}: ${p.rule}`).join("\n") || "(none)"}\n\nBEFORE:\n${before}\n\nAFTER:\n${after}`,
    schema: Schema,
  });
  return r.observations.map((o) => ({ ...o, value: o.value ?? undefined }));
}

/** Called when the Growth Lead approves a draft. Records the edit with its situation and updates preferences. */
export async function captureEdit(draft: { id: number; company_id: number; contact_id?: number | null; rationale?: string | null; subject: string | null; body: string; kind: string }, finalSubject: string, finalBody: string, companyName: string) {
  const changed = finalBody.trim() !== draft.body.trim() || (finalSubject || "") !== (draft.subject || "");
  insert("approved_examples", { draft_id: draft.id, company_id: draft.company_id, kind: draft.kind, subject: finalSubject, body: finalBody, was_edited: changed ? 1 : 0 });
  if (!changed) return { edited: false };
  const ratio = editRatio(draft.body, finalBody);
  const context = situationFor({ company_id: draft.company_id, contact_id: draft.contact_id, kind: draft.kind, rationale: draft.rationale });
  const parts = changedParts({ subject: draft.subject, body: draft.body }, { subject: finalSubject, body: finalBody });
  const editId = insert("edits", { draft_id: draft.id, company_id: draft.company_id, before_subject: draft.subject, after_subject: finalSubject, before_body: draft.body, after_body: finalBody, edit_ratio: ratio, context, parts });
  let obs = analyzeRules(draft.body, finalBody, companyName);
  let by = "rules";
  if (llmEnabled()) {
    try {
      const llm = await analyzeLLM(draft.body, finalBody, companyName, listPreferences());
      // The model's reading wins on keys it covers; rules fill in numeric details it may miss.
      const keys = new Set(llm.map((o) => o.key));
      obs = [...llm, ...obs.filter((o) => !keys.has(o.key))];
      by = "llm+rules";
    } catch (e: any) {
      log("learning_agent", `Groq edit analysis failed, using rules: ${e.message}`, { level: "warn" });
    }
  }
  for (const o of obs) upsertPreference(o, editId, draft.company_id);
  update("edits", editId, { observations: obs, analyzed_by: by });
  log("learning_agent", `Learned from edit to draft #${draft.id}: ${obs.filter((o) => o.scope === "recurring").length} recurring, ${obs.filter((o) => o.scope === "company_specific").length} company-specific, ${obs.filter((o) => o.scope === "one_off").length} one-off`, { companyId: draft.company_id, data: { ratio, keys: obs.map((o) => o.key) } });
  return { edited: true, ratio, observations: obs };
}

export function learningMetrics() {
  const rows = all<{ created_at: string; was_edited: number; draft_id: number }>("SELECT created_at, was_edited, draft_id FROM approved_examples WHERE kind='initial' ORDER BY id");
  const edits = all<{ draft_id: number; edit_ratio: number }>("SELECT draft_id, edit_ratio FROM edits");
  const ratio = new Map(edits.map((e) => [e.draft_id, e.edit_ratio]));
  const series = rows.map((r, i) => ({ n: i + 1, at: r.created_at, edit_ratio: r.was_edited ? ratio.get(r.draft_id) ?? 0 : 0 }));
  const last = series.slice(-10);
  const first = series.slice(0, 10);
  const avg = (a: typeof series) => (a.length ? Math.round((a.reduce((s, x) => s + x.edit_ratio, 0) / a.length) * 1000) / 1000 : null);
  return { approved: rows.length, unedited: rows.filter((r) => !r.was_edited).length, avgFirst10: avg(first), avgLast10: avg(last), series };
}

// ---------- measurement (MU-AIAS Session 3: "You need a disagreement score") ----------
/** ISO week label, e.g. "2026-W51". */
export function isoWeek(iso: string): string {
  const d = new Date(Date.parse(iso.includes("T") ? iso : iso.replace(" ", "T") + "Z"));
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  const w = Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
  return `${y}-W${String(w).padStart(2, "0")}`;
}

/**
 * One number per contact role per week, 0–100: approved untouched = 0, edited = share of text
 * changed, rejected = 100; the score is the average. Shown only once a group has N outputs, and
 * flagged above a set level. Also reports edit frequency, edit size and rejection rate, plus
 * replies, so the loop learns what buyers answer and not only what the reviewer likes.
 */
export function disagreementMetrics() {
  const cfg = getSettings().learning;
  const rows = all<any>(`
    SELECT d.id, d.status, d.created_at, d.approved_at, COALESCE(c.role_label, 'Unknown role') role, e.edit_ratio,
           (SELECT 1 FROM messages m WHERE m.thread_id=d.thread_id AND m.direction='in' LIMIT 1) replied
    FROM drafts d LEFT JOIN contacts c ON c.id=d.contact_id LEFT JOIN edits e ON e.draft_id=d.id
    WHERE d.kind='initial' AND d.status IN ('approved','sent','rejected')`);
  type Acc = { n: number; sum: number; edited: number; editSum: number; rejected: number; sent: number; replied: number };
  const blank = (): Acc => ({ n: 0, sum: 0, edited: 0, editSum: 0, rejected: 0, sent: 0, replied: 0 });
  const groups = new Map<string, Acc & { role: string; week: string }>();
  const weeks = new Map<string, Acc>();
  const outcome = { edited: { sent: 0, replied: 0 }, untouched: { sent: 0, replied: 0 } };
  for (const r of rows) {
    const rejected = r.status === "rejected";
    const ratio = Math.min(1, Number(r.edit_ratio) || 0);
    const score = rejected ? 100 : Math.round(ratio * 100);
    const week = isoWeek(r.approved_at || r.created_at);
    const key = `${r.role}|${week}`;
    const g = groups.get(key) || { ...blank(), role: r.role, week };
    const w = weeks.get(week) || blank();
    for (const a of [g, w]) {
      a.n++; a.sum += score;
      if (rejected) a.rejected++;
      else if (ratio > 0) { a.edited++; a.editSum += ratio; }
      if (r.status === "sent") { a.sent++; if (r.replied) a.replied++; }
    }
    groups.set(key, g); weeks.set(week, w);
    if (r.status === "sent") { const o = ratio > 0 ? outcome.edited : outcome.untouched; o.sent++; if (r.replied) o.replied++; }
  }
  const view = (a: Acc) => ({
    n: a.n,
    score: a.n >= cfg.disagreementMinN ? Math.round(a.sum / a.n) : null,
    editRate: a.n ? Math.round((a.edited / a.n) * 100) : null,
    avgEditSize: a.edited ? Math.round((a.editSum / a.edited) * 100) : null,
    rejectionRate: a.n ? Math.round((a.rejected / a.n) * 100) : null,
    replyRate: a.sent ? Math.round((a.replied / a.sent) * 100) : null,
  });
  const byRoleWeek = [...groups.values()].map((g) => ({ role: g.role, week: g.week, ...view(g) }))
    .map((g) => ({ ...g, flagged: g.score != null && g.score > cfg.disagreementFlagAt }))
    .sort((a, b) => b.week.localeCompare(a.week) || a.role.localeCompare(b.role));
  const weekly = [...weeks.entries()].map(([week, a]) => ({ week, ...view(a) })).sort((a, b) => a.week.localeCompare(b.week));
  return { minN: cfg.disagreementMinN, flagAt: cfg.disagreementFlagAt, weekly, byRoleWeek, outcome };
}
