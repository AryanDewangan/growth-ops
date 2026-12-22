// Groq provider: request shape, key handling, schema validation, truncation, browser-search
// citations and the domain filter. Network is mocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { z } from "zod";

const DB = `/tmp/sgo-groq-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_CRON = "1";
process.env.GROQ_API_KEY = "gsk_test_key";
const { structured, webResearch, llmEnabled } = await import("../src/llm.ts");
const { integrationStatus } = await import("../src/config.ts");
const { toolHits } = await import("../src/integrations/groq.ts");
process.on("exit", () => rmSync(DB, { force: true }));

function mock(replies: any[]) {
  const calls: any[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null });
    const r = replies.shift();
    return r instanceof Response ? r : Response.json(r);
  }) as any;
  return { calls, restore: () => (globalThis.fetch = real) };
}
const reply = (content: string, extra: any = {}, finish = "stop") => ({ choices: [{ finish_reason: finish, message: { role: "assistant", content, ...extra } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });

test("Groq is the only model provider", () => {
  assert.equal(llmEnabled(), true);
  const st = integrationStatus() as any;
  assert.equal(st.groq.configured, true);
  assert.equal(st.claude, undefined);
  assert.equal(st.gemini, undefined);
});

test("structured: json_schema request with the key in the header, validated by the zod schema", async () => {
  const schema = z.object({ verdict: z.enum(["fit", "not_fit"]), why: z.string() });
  const m = mock([reply('```json\n{"verdict":"fit","why":"SOC 2 asks from enterprise buyers"}\n```')]);
  try {
    const v = await structured({ agent: "test", system: "Judge fit.", prompt: "Acme", schema });
    assert.deepEqual(v, { verdict: "fit", why: "SOC 2 asks from enterprise buyers" });
    const c = m.calls[0];
    assert.equal(c.url, "https://api.groq.com/openai/v1/chat/completions");
    assert.equal(c.init.headers.authorization, "Bearer gsk_test_key");
    assert.ok(!c.url.includes("gsk_"));
    assert.equal(c.body.model, "openai/gpt-oss-120b");
    assert.equal(c.body.response_format.type, "json_schema");
    assert.equal(c.body.response_format.json_schema.strict, false);
    assert.deepEqual(c.body.response_format.json_schema.schema.properties.verdict.enum, ["fit", "not_fit"]);
    assert.equal(c.body.reasoning_effort, "medium");
  } finally {
    m.restore();
  }
});

test("structured: one retry on a schema mismatch; token-limit cut-off is an error", async () => {
  const schema = z.object({ n: z.number() });
  let m = mock([reply('{"n":"seven"}'), reply('{"n":7}')]);
  try {
    assert.deepEqual(await structured({ agent: "t", system: "s", prompt: "p", schema }), { n: 7 });
    assert.equal(m.calls.length, 2);
  } finally {
    m.restore();
  }
  m = mock([reply('{"n":', {}, "length")]);
  try {
    await assert.rejects(() => structured({ agent: "t", system: "s", prompt: "p", schema }), /token limit/);
  } finally {
    m.restore();
  }
});

test("browser search results are read from Groq's tool output", () => {
  const hits = toolHits({ executed_tools: [
    { type: "browser_search", output: "【0†Acme Reviews 2026 | G2†https://www.g2.com/products/acme/reviews】\nL0: Acme is great for audits.\nL1: Our enterprise buyers asked for SOC 2.\n【1†Acme jobs†https://example.org/acme】\nL0: unrelated" },
    { type: "search", search_results: { results: [{ title: "Acme on Indeed", url: "https://in.indeed.com/cmp/acme", content: "Hiring a compliance analyst." }] } },
  ] });
  assert.deepEqual(hits.map((h) => h.url), ["https://www.g2.com/products/acme/reviews", "https://example.org/acme", "https://in.indeed.com/cmp/acme"]);
  assert.equal(hits[2].content, "Hiring a compliance analyst.");
  assert.equal(hits[0].content, "Acme is great for audits. Our enterprise buyers asked for SOC 2.");
});

test("an opened page's text replaces the empty search entry, with wrapped lines rejoined", () => {
  const url = "https://www.g2.com/products/acme/reviews";
  const hits = toolHits({ executed_tools: [
    { type: "browser_search", search_results: { results: [{ title: "Acme Reviews | G2", url, content: "", score: 0 }] } },
    { type: "browser.open", search_results: { results: [{ title: "www.g2.com - viewing lines [0 - 9] of 9", url, content: "L0: \nL1: URL: https://www.g2.com/products/acme/reviews\nL2: Acme Reviews \\| G2\nL3: \nL4: Our enterprise buyers kept asking\nL5: for SOC 2 before signing.\nL6: \nL7: Setup took two weeks." }] } },
  ] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, "Acme Reviews | G2");
  assert.equal(hits[0].content, "Acme Reviews | G2\nOur enterprise buyers kept asking for SOC 2 before signing.\nSetup took two weeks.");
});

test("web research: browser_search with domain settings; page text is verbatim, model quotes are inferred, other sites dropped", async () => {
  const m = mock([
    reply(
      'Acme reviewers mention audits.\n\nSOURCES\n{"url":"https://www.g2.com/products/acme/reviews","title":"G2","quote":"Our enterprise buyers asked for SOC 2."}\n{"url":"https://www.g2.com/products/acme/pricing","title":"G2 pricing","quote":"Acme needs ISO 27001 soon."}\n{"url":"https://blog.example.com/x","title":"Blog","quote":"off-site"}',
      { executed_tools: [{ type: "browser_search", output: "【0†Acme Reviews | G2†https://www.g2.com/products/acme/reviews】\nL0: Our enterprise buyers asked for SOC 2.\n【1†Blog†https://blog.example.com/x】\nL0: off-site text" }] },
    ),
  ]);
  try {
    const r = await webResearch({ agent: "research_agent", question: "What do G2 reviews say about Acme?", allowedDomains: ["g2.com"] });
    const b = m.calls[0].body;
    assert.deepEqual(b.tools, [{ type: "browser_search" }]);
    assert.equal(b.tool_choice, "required");
    assert.equal(b.reasoning_effort, "low");
    assert.deepEqual(b.search_settings, { include_domains: ["g2.com"] });
    assert.equal(r.text, "Acme reviewers mention audits.");
    assert.deepEqual(r.citations.map((c) => [c.url, c.verbatim]), [
      ["https://www.g2.com/products/acme/reviews", true],
      ["https://www.g2.com/products/acme/pricing", false],
    ]);
    assert.ok(r.results.every((x) => x.url.includes("g2.com")));
  } finally {
    m.restore();
  }
});

test("web research retries without domain settings if Groq rejects them", async () => {
  const m = mock([Response.json({ error: { message: "search_settings is not supported for this tool" } }, { status: 400 }), reply("Nothing found.")]);
  try {
    const r = await webResearch({ agent: "t", question: "q", allowedDomains: ["indeed.com"] });
    assert.equal(r.text, "Nothing found.");
    assert.equal(m.calls.length, 2);
    assert.equal(m.calls[1].body.search_settings, undefined);
  } finally {
    m.restore();
  }
});
