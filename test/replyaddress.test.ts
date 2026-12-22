// Resend replaces our Message-ID, so each conversation gets its own reply address (you+t<id>@gmail.com)
// and replies are matched by it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-replyaddr-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const { insert } = await import("../src/db.ts");
const { threadReplyTo, threadIdFromAddresses } = await import("../src/integrations/mail.ts");
const { threadFor } = await import("../src/agents/replies.ts");
process.on("exit", () => rmSync(DB, { force: true }));

test("each conversation gets its own reply address on the same inbox", () => {
  assert.equal(threadReplyTo("lead@gmail.example", 12), "lead+t12@gmail.example");
  assert.equal(threadReplyTo("lead+old@gmail.example", 7), "lead+t7@gmail.example");
  assert.equal(threadReplyTo("lead@gmail.example", null), "lead@gmail.example");
  assert.equal(threadIdFromAddresses(["someone@x.example", "Lead+t42@gmail.example"]), 42);
  assert.equal(threadIdFromAddresses(["lead@gmail.example"]), null);
});

test("a reply is matched by its +t address even when its In-Reply-To is unknown and the sender differs", () => {
  const co = insert("companies", { name: "Acme", domain: "acme.example", website: "https://acme.example", status: "email_sent" });
  const th = insert("threads", { company_id: co, subject: "Hello", state: "awaiting_reply" });
  const t = threadFor({ from: "someone-else@other.example", subject: "Re: anything", inReplyTo: "<0100abc@email.amazonses.com>", references: [], to: [`lead+t${th}@gmail.example`] });
  assert.equal(t?.id, th);
  assert.equal(threadFor({ from: "x@y.example", subject: "Hi", inReplyTo: null, references: [], to: ["lead@gmail.example"] }), null);
});
