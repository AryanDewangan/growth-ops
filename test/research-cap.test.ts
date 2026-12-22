// The research agent's Groq requests stay under 7,400 tokens however much page text there is.
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.DISABLE_CRON = "1";
const { fitSources, estimateTokens, RESEARCH_TOKEN_CAP } = await import("../src/agents/research.ts");

test("sources are trimmed to fit the token budget, longest first", () => {
  const big = (n: number, i: number) => ({ idx: i, url: `https://x.example/${i}`, title: `Page ${i}`, type: "website", text: "word ".repeat(n) });
  const sources = [big(9000, 0), big(500, 1), big(3000, 2), big(40, 3)];
  const budget = RESEARCH_TOKEN_CAP - 2000;
  fitSources(sources, budget);
  const used = sources.reduce((n, s) => n + estimateTokens(`### [${s.idx}] ${s.type} — ${s.title}\n${s.url}\n${s.text}\n\n`), 0);
  assert.ok(used <= budget, `${used} > ${budget}`);
  assert.equal(sources.find((s) => s.title === "Page 3")?.text.length, 200); // short ones untouched
  assert.deepEqual(sources.map((s) => s.idx), sources.map((_, i) => i));
  assert.equal(RESEARCH_TOKEN_CAP, 7400);
});
