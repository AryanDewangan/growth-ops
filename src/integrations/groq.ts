// Groq (api.groq.com, OpenAI-compatible chat completions) as a model provider.
// Key in the Authorization header, never in the URL.
// - structured(): response_format json_schema (best-effort mode, which allows optional fields),
//   then validated with the agent's zod schema; one retry on a mismatch.
// - webResearch(): the built-in browser_search tool on GPT-OSS models (Groq runs the search
//   server-side; it can't be combined with structured outputs). Snippets taken from the tool's own
//   search results are page text (verbatim); sources the model lists itself are its own words
//   (verbatim: false, stored as inferred).
import { z } from "zod";
import { env } from "../config.ts";

const BASE = "https://api.groq.com/openai/v1";

export type GroqCitation = { url: string; title: string; cited_text: string; verbatim: boolean };

export class GroqError extends Error {
  status: number | null;
  retryable: boolean;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Seconds from a Retry-After header, capped so a free-tier limit doesn't stall an agent for long. */
function retryAfterMs(res: Response, fallback: number): number {
  const s = Number(res.headers.get("retry-after"));
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, 30000) : fallback;
}

export async function chat(body: any, opts: { attempts?: number; maxWaitMs?: number } = {}): Promise<any> {
  let last: GroqError | null = null;
  let wait = 0;
  for (let attempt = 0; attempt < (opts.attempts ?? 4); attempt++) {
    if (attempt) await sleep(wait || 1500 * 2 ** (attempt - 1));
    wait = 0;
    let res: Response;
    try {
      res = await fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.groqKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180000),
      });
    } catch (e: any) {
      last = new GroqError(`Groq request failed: ${e.message}`, null, true);
      continue;
    }
    const json: any = await res.json().catch(() => ({}));
    if (res.ok) return json;
    const msg = json?.error?.message || res.statusText;
    last = new GroqError(`Groq ${body.model} failed (${res.status}): ${msg}`, res.status, res.status === 429 || res.status >= 500);
    if (res.status === 429) wait = retryAfterMs(res, 5000);
    if (!last.retryable || (opts.maxWaitMs != null && wait > opts.maxWaitMs)) break;
  }
  throw last!;
}

/** The answer text; throws when the model was cut off or stopped for another reason. */
function answerOf(json: any): { text: string; message: any } {
  const ch = json?.choices?.[0];
  if (!ch) throw new GroqError("Groq returned no choices", null, false);
  if (ch.finish_reason === "length") throw new GroqError("Groq output hit the token limit", null, false);
  if (ch.finish_reason && !["stop", "tool_calls"].includes(ch.finish_reason)) throw new GroqError(`Groq stopped early (${ch.finish_reason})`, null, false);
  return { text: String(ch.message?.content ?? ""), message: ch.message || {} };
}

export function usageOf(json: any) {
  const u = json?.usage || {};
  return { input: u.prompt_tokens, output: u.completion_tokens, reasoning: u.completion_tokens_details?.reasoning_tokens, cache_read: u.prompt_tokens_details?.cached_tokens };
}

export function jsonSchemaFor(schema: z.ZodType): any {
  const js: any = z.toJSONSchema(schema, { target: "draft-2020-12" });
  delete js.$schema;
  return js;
}

/** The model sometimes wraps JSON in a code fence; take the object out. */
function parseJsonLoose(text: string): any {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error("not JSON");
  }
}

export async function groqStructured<S extends z.ZodType>(opts: { system: string; prompt: string; schema: S; maxTokens?: number; effort?: "low" | "medium" | "high"; model?: string; fast?: boolean }): Promise<{ value: z.infer<S>; usage: any }> {
  const body: any = {
    model: opts.model || env.groqModel,
    messages: [
      { role: "system", content: `${opts.system}\n\nReply with one JSON object that matches the given schema, and nothing else.` },
      { role: "user", content: opts.prompt },
    ],
    response_format: { type: "json_schema", json_schema: { name: "result", strict: false, schema: jsonSchemaFor(opts.schema) } },
    max_completion_tokens: opts.maxTokens ?? 16000,
  };
  if (/gpt-oss/.test(body.model)) body.reasoning_effort = opts.effort ?? "medium";
  let lastErr: any;
  for (let i = 0; i < 2; i++) {
    let json: any;
    try {
      json = await chat(body, opts.fast ? { attempts: 2, maxWaitMs: 8000 } : {});
    } catch (e: any) {
      // Best-effort mode can 400 when the output fails Groq's own schema check; retry once.
      if (e instanceof GroqError && e.status === 400 && /json|schema|validat/i.test(e.message) && i === 0) {
        lastErr = e;
        continue;
      }
      throw e;
    }
    const { text } = answerOf(json);
    try {
      return { value: opts.schema.parse(parseJsonLoose(text)), usage: usageOf(json) };
    } catch (e: any) {
      lastErr = e;
    }
  }
  throw new GroqError(`Groq returned JSON that doesn't match the schema: ${String(lastErr?.message || lastErr).slice(0, 200)}`, null, false);
}

const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};
const onDomains = (host: string, domains: string[]) => !!host && domains.some((d) => host === d || host.endsWith("." + d));

type Hit = { url: string; title: string; content: string };

/** Search results from the tool calls Groq ran (shape varies by tool; read defensively). */
export function toolHits(message: any): Hit[] {
  const hits: Hit[] = [];
  for (const t of message?.executed_tools || []) {
    const sr = t?.search_results?.results || t?.search_results || [];
    if (Array.isArray(sr)) for (const r of sr) if (r?.url) hits.push({ url: String(r.url), title: String(r.title || ""), content: String(r.content || r.snippet || "") });
    // browser_search writes results as text, e.g. "【0†Title†https://…】" followed by page lines.
    const out = typeof t?.output === "string" ? t.output : "";
    const re = /【\d+†([^†】]*)†(https?:\/\/[^\s】]+)】([\s\S]*?)(?=【\d+†|$)/g;
    for (let m; (m = re.exec(out)); ) hits.push({ url: m[2], title: m[1].trim(), content: m[3] });
  }
  // The same page appears once from the search (title only) and again when the model opened it
  // (full text): keep one entry per URL with the longest text.
  const byUrl = new Map<string, Hit>();
  for (const h of hits) {
    const content = pageText(h.content);
    const prev = byUrl.get(h.url);
    if (!prev) byUrl.set(h.url, { ...h, content });
    else if (content.length > prev.content.length) byUrl.set(h.url, { ...prev, content, title: prev.title || h.title });
  }
  return [...byUrl.values()];
}

/** Browser text comes as numbered, wrapped lines ("L12: …"); rejoin it so quotes match word for word. */
export function pageText(raw: string): string {
  return raw
    .replace(/^L\d+:\s?/gm, "")
    .replace(/^URL: \S+\n/m, "")
    .replace(/\\([|*_#\[\]()`])/g, "$1")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 12000);
}

/** "SOURCES" block the model is asked to end with: one JSON line per source. */
function listedSources(text: string): { url: string; title: string; quote: string }[] {
  const i = text.lastIndexOf("SOURCES");
  if (i < 0) return [];
  const out: { url: string; title: string; quote: string }[] = [];
  for (const line of text.slice(i).split("\n")) {
    const l = line.trim().replace(/^[-*]\s*/, "");
    if (!l.startsWith("{")) continue;
    try {
      const o = JSON.parse(l);
      if (o?.url) out.push({ url: String(o.url), title: String(o.title || ""), quote: String(o.quote || "") });
    } catch {}
  }
  return out;
}

export async function groqWebResearch(opts: { question: string; allowedDomains: string[] }): Promise<{ text: string; citations: GroqCitation[]; results: { url: string; title: string }[]; usage: any }> {
  const prompt = `${opts.question}

Search only these sites: ${opts.allowedDomains.map((d) => `site:${d}`).join(" OR ")}. Ignore anything from other sites.
After your answer, write a line "SOURCES" and then one JSON object per line for each page you used: {"url": "...", "title": "...", "quote": "<a sentence copied exactly from that page>"}.`;
  const body: any = {
    model: env.groqWebModel,
    messages: [{ role: "user", content: prompt }],
    tools: [{ type: "browser_search" }],
    tool_choice: "required",
    reasoning_effort: "low", // Groq's advice: higher effort makes much longer browsing sessions
    max_completion_tokens: 8000,
    search_settings: { include_domains: opts.allowedDomains },
  };
  let json: any;
  try {
    json = await chat(body);
  } catch (e: any) {
    // If this tool doesn't take domain settings, go on without them (the prompt and filter still apply).
    if (!(e instanceof GroqError && e.status === 400 && /search_settings|include_domains/i.test(e.message))) throw e;
    delete body.search_settings;
    json = await chat(body);
  }
  const { text, message } = answerOf(json);
  const answer = text.lastIndexOf("SOURCES") >= 0 ? text.slice(0, text.lastIndexOf("SOURCES")).trim() : text;
  const hits = toolHits(message).filter((h) => onDomains(hostOf(h.url), opts.allowedDomains));
  const citations: GroqCitation[] = [];
  for (const h of hits) if (h.content) citations.push({ url: h.url, title: h.title, cited_text: h.content, verbatim: true });
  // Sources the model listed itself: its quote is unchecked, so it counts as inferred.
  for (const s of listedSources(text)) {
    if (!onDomains(hostOf(s.url), opts.allowedDomains) || !s.quote) continue;
    if (citations.some((c) => c.url === s.url && c.cited_text.includes(s.quote))) continue;
    citations.push({ url: s.url, title: s.title, cited_text: s.quote, verbatim: false });
  }
  const results = [...new Map([...hits.map((h) => [h.url, { url: h.url, title: h.title }] as const), ...citations.map((c) => [c.url, { url: c.url, title: c.title }] as const)]).values()];
  return { text: answer, citations, results, usage: usageOf(json) };
}

/** Models this key can call (free). */
export async function listGroqModels(): Promise<string[]> {
  const res = await fetch(`${BASE}/models`, { headers: { authorization: `Bearer ${env.groqKey}` }, signal: AbortSignal.timeout(15000) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new GroqError(`Groq model list failed (${res.status}): ${json?.error?.message || res.statusText}`, res.status, false);
  return (json.data || []).filter((m: any) => m.active !== false).map((m: any) => String(m.id));
}
