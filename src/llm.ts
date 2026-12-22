// Model access for all agents: structured JSON outputs and cited web research, both on Groq.
// When GROQ_API_KEY isn't set (or DISABLE_LLM=1), llmEnabled() is false and every agent uses its
// transparent rule-based logic instead.
import type { z } from "zod";
import { env } from "./config.ts";
import { insert } from "./db.ts";
import { groqStructured, groqWebResearch } from "./integrations/groq.ts";

export function llmEnabled(): boolean {
  return env.groqConfigured;
}

export class LLMUnavailable extends Error {}

function recordUsage(agent: string, model: string, usage: any, extra: any = {}) {
  try {
    insert("agent_log", { agent, level: "debug", message: "groq usage", data: { model, ...usage, ...extra } });
  } catch {}
}

/** One model call that must return JSON matching `schema` (validated, one retry on a mismatch). */
export async function structured<S extends z.ZodType>(opts: {
  agent: string;
  system: string;
  prompt: string;
  schema: S;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
  /** Another Groq model (it has its own free daily allowance). */
  model?: string;
  /** Fail within seconds instead of waiting out rate limits (for interactive use). */
  fast?: boolean;
}): Promise<z.infer<S>> {
  if (!llmEnabled()) throw new LLMUnavailable("Groq is not configured");
  const r = await groqStructured({ system: opts.system, prompt: opts.prompt, schema: opts.schema, maxTokens: opts.maxTokens, effort: opts.effort, model: opts.model, fast: opts.fast });
  recordUsage(opts.agent, opts.model || env.groqModel, r.usage);
  return r.value;
}

/** verbatim: false when the cited text is the model's own quote, not text taken from the page. */
export type Citation = { url: string; title: string; cited_text: string; verbatim?: boolean };

/**
 * Web research with Groq's server-side browser search, limited to given domains.
 * Returns the answer text plus citations (page text or the model's quotes, with URLs),
 * which the research agent stores as evidence.
 */
export async function webResearch(opts: { agent: string; question: string; allowedDomains: string[]; maxUses?: number }): Promise<{ text: string; citations: Citation[]; results: { url: string; title: string }[] }> {
  if (!llmEnabled()) throw new LLMUnavailable("Groq is not configured");
  const r = await groqWebResearch({ question: opts.question, allowedDomains: opts.allowedDomains });
  recordUsage(opts.agent, env.groqWebModel, r.usage, { web_searches: 1, citations: r.citations.length, page_text_citations: r.citations.filter((c) => c.verbatim).length });
  return { text: r.text, citations: r.citations, results: r.results };
}
