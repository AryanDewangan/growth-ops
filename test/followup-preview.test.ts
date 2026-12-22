// The follow-up preview under an intro draft is saved, and becomes the real follow-up when the intro goes out unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

const DB = `/tmp/sgo-fupreview-test-${process.pid}.db`;
process.env.DB_PATH = DB;
process.env.DISABLE_LLM = "1";
process.env.DISABLE_CRON = "1";
const { insert, get, run } = await import("../src/db.ts");
const { previewFollowups, draftFollowup } = await import("../src/agents/outreach.ts");
process.on("exit", () => rmSync(DB, { force: true }));

const co = insert("companies", { name: "Acme", domain: "acme.example", website: "https://acme.example", status: "email_sent" });
const contact = insert("contacts", { company_id: co, full_name: "Asha Rao", first_name: "Asha", title: "CTO", email: "asha@acme.example", verification_status: "valid", is_primary: 1 });
const intro = "Hi Asha,\n\nQuick question about SOC 2?\n\nBest";
const draft = insert("drafts", { company_id: co, contact_id: contact, kind: "initial", subject: "SOC 2", body: intro, body_original: intro, status: "pending_approval" });

test("preview writes follow-up 1 and 2, saves them, and flags edits to the intro", async () => {
  const p = await previewFollowups(draft);
  assert.deepEqual(p.items.map((i) => i.n), [1, 2]);
  assert.equal(p.items[0].subject, "Re: SOC 2");
  assert.match(p.items[0].after, /3 business days after the intro email/);
  assert.match(p.items[1].after, /5 business days after follow-up 1/);
  assert.ok(p.items.every((i) => i.body.length > 20));
  const again = await previewFollowups(draft);
  assert.equal(again.at, p.at); // cached
  assert.equal(again.stale, false);
  run("UPDATE drafts SET body=? WHERE id=?", [intro + " Thanks.", draft]);
  assert.equal((await previewFollowups(draft)).stale, true);
  run("UPDATE drafts SET body=? WHERE id=?", [intro, draft]);
});

test("when the intro was sent unchanged, follow-up 1 uses the previewed text", async () => {
  const p = await previewFollowups(draft);
  const th = insert("threads", { company_id: co, contact_id: contact, subject: "SOC 2", state: "awaiting_reply" });
  run("UPDATE drafts SET status='sent', thread_id=? WHERE id=?", [th, draft]);
  insert("messages", { thread_id: th, direction: "out", subject: "SOC 2", body: intro, message_id: "<m1@x>" });
  const f = get<any>("SELECT * FROM drafts WHERE id=?", [await draftFollowup(th, 1)]);
  assert.equal(f.kind, "followup");
  assert.equal(f.body, p.items[0].body);
  assert.match(f.rationale, /the text you previewed/);
  // An intro that went out edited gets a freshly written follow-up instead.
  const th2 = insert("threads", { company_id: co, contact_id: contact, subject: "SOC 2", state: "awaiting_reply" });
  insert("messages", { thread_id: th2, direction: "out", subject: "SOC 2", body: "Something else entirely", message_id: "<m2@x>" });
  const f2 = get<any>("SELECT * FROM drafts WHERE id=?", [await draftFollowup(th2, 1)]);
  assert.doesNotMatch(f2.rationale, /previewed/);
});
