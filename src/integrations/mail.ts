// Email: SMTP send + IMAP poll when configured; otherwise a local outbox (nothing leaves the machine).
import { deliveryTarget, isProspectAddress, ALL_MAIL_TO } from "../guardrails.ts";
import nodemailer from "nodemailer";
import { randomUUID } from "node:crypto";
import { env } from "../config.ts";
import { get, run } from "../db.ts";

export type OutgoingEmail = {
  to: string;
  subject: string;
  body: string;
  inReplyTo?: string | null;
  references?: string[];
  ics?: { filename: string; content: string; method: "REQUEST" | "CANCEL" };
  /** The conversation this email belongs to: its replies come back to a +t<id> address that names it. */
  threadId?: number | null;
};

/** you@gmail.com + thread 12 → you+t12@gmail.com. Gmail (and most mail services) deliver it to the same inbox,
 *  and the address tells us the conversation even when the sending service replaces our Message-ID (Resend does). */
export function threadReplyTo(base: string, threadId?: number | null): string {
  const m = base.match(/^([^@+\s]+)(?:\+[^@]*)?@(.+)$/);
  return m && threadId ? `${m[1]}+t${threadId}@${m[2]}` : base;
}
/** The thread id named in a +t<id> reply address among these addresses, if any. */
export function threadIdFromAddresses(addrs: (string | null | undefined)[]): number | null {
  for (const a of addrs) {
    const m = String(a || "").match(/^[^@+\s]+\+t(\d+)@/i);
    if (m) return Number(m[1]);
  }
  return null;
}

let transport: nodemailer.Transporter | null = null;

export function newMessageId() {
  const host = (env.fromEmail.split("@")[1] || "sprinto-growth-ops.local").replace(/[^a-z0-9.-]/gi, "");
  return `<${randomUUID()}@${host}>`;
}

/** Every email leaves through here. Prospects are never emailed directly: the To is always ALL_MAIL_TO,
 *  except the inbox test conversation's own address. `to` in the result is where it really went. */
export async function sendEmail(msg: OutgoingEmail, messageId = newMessageId()): Promise<{ messageId: string; delivery: "smtp" | "local"; to: string }> {
  const target = deliveryTarget(msg.to);
  if (target.redirected) msg = { ...msg, to: target.to, subject: `[TEST → ${target.original}] ${msg.subject}`, body: `(Test mode: this would have gone to ${target.original}.)\n\n${msg.body}` };
  if (msg.to !== ALL_MAIL_TO && isProspectAddress(msg.to)) throw new Error(`Refused: ${msg.to} is a prospect address. Prospect emails go only to ${ALL_MAIL_TO}.`);
  if (!env.smtp) return { messageId, delivery: "local", to: msg.to };
  if (!transport) {
    transport = nodemailer.createTransport({ host: env.smtp.host, port: env.smtp.port, secure: env.smtp.secure, auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined });
  }
  await transport.sendMail({
    from: `"${env.fromName}" <${env.fromEmail}>`,
    replyTo: env.replyTo ? threadReplyTo(env.replyTo, msg.threadId) : undefined,
    to: msg.to,
    subject: msg.subject,
    text: msg.body,
    messageId,
    inReplyTo: msg.inReplyTo || undefined,
    references: msg.references?.length ? msg.references : undefined,
    icalEvent: msg.ics ? { filename: msg.ics.filename, method: msg.ics.method, content: msg.ics.content } : undefined,
  });
  return { messageId, delivery: "smtp", to: msg.to };
}

export type IncomingEmail = { from: string; to: string; toAll?: string[]; subject: string; text: string; messageId: string; inReplyTo: string | null; references: string[]; date: string; extra?: string };

/** A delivery-failure notice from a mail server (the original's headers come back attached to it). */
const BOUNCE_SENDER = /^(mailer-daemon|postmaster|mail-daemon)@/i;

/** What's known about a message from its headers alone, before deciding to download it. */
export type MailHeaders = { from: string; subject: string; inReplyTo: string | null; references: string[]; to?: string[] };

type ImapClient = {
  connect(): Promise<void>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  search(q: any, o: any): Promise<number[] | false>;
  fetch(range: string | number[], q: any, o: any): AsyncIterable<any>;
  logout(): Promise<void>;
  mailbox?: any;
};
let makeClient = async (): Promise<ImapClient> => {
  const { ImapFlow } = await import("imapflow");
  return new ImapFlow({ host: env.imap!.host, port: env.imap!.port, secure: env.imap!.secure, auth: { user: env.imap!.user, pass: env.imap!.pass }, logger: false }) as any;
};
/** For tests: a fake IMAP client. */
export function setImapClientFactory(f: () => Promise<ImapClient>) {
  makeClient = f;
}

const ids = (v: any): string[] => (Array.isArray(v) ? v : v ? String(v).split(/\s+/) : []).map((x) => String(x).trim()).filter(Boolean);

/** Header lines (from a HEADER.FIELDS fetch) → In-Reply-To and References message ids. */
function parseHeaderIds(raw: string): { inReplyTo: string | null; references: string[] } {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  const get = (name: string) => unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, "im"))?.[1]?.trim() || "";
  const irt = get("In-Reply-To").match(/<[^>]+>/)?.[0] || null;
  return { inReplyTo: irt, references: get("References").match(/<[^>]+>/g) || [] };
}

/**
 * New messages since the last seen IMAP UID. Only headers are fetched for every message; the full
 * message is downloaded only when accept() says it belongs to one of our conversations, so other
 * mail in the mailbox is never read.
 */
export async function pollInbox(accept: (h: MailHeaders) => boolean = () => true): Promise<IncomingEmail[]> {
  if (!env.imap) return [];
  const { simpleParser } = await import("mailparser");
  const client = await makeClient();
  const lastUid = Number(get<{ value: string }>("SELECT value FROM settings WHERE key='imap_last_uid'")?.value || 0);
  const out: IncomingEmail[] = [];
  let maxUid = lastUid;
  await client.connect();
  const lock = await client.getMailboxLock("INBOX");
  try {
    // First run: the last 14 days only. Later runs: everything after the last UID seen.
    const target: string | number[] = lastUid ? `${lastUid + 1}:*` : ((await client.search({ since: new Date(Date.now() - 14 * 86400000) }, { uid: true })) || []);
    const wanted: number[] = [];
    if (typeof target === "string" || target.length) {
      for await (const m of client.fetch(target, { uid: true, envelope: true, headers: ["in-reply-to", "references"] }, { uid: true })) {
        if (m.uid <= lastUid) continue;
        maxUid = Math.max(maxUid, m.uid);
        const h = parseHeaderIds(Buffer.isBuffer(m.headers) ? m.headers.toString("utf8") : String(m.headers || ""));
        const from = m.envelope?.from?.[0]?.address || "";
        const to = [...(m.envelope?.to || []), ...(m.envelope?.cc || [])].map((a: any) => a?.address || "").filter(Boolean);
        if (accept({ from, subject: m.envelope?.subject || "", to, ...h })) wanted.push(m.uid);
      }
    }
    if (wanted.length) {
      for await (const m of client.fetch(wanted, { uid: true, source: true }, { uid: true })) {
        const p: any = await simpleParser(m.source as Buffer);
        out.push({
          from: p.from?.value?.[0]?.address || "",
          to: p.to?.value?.[0]?.address || "",
          toAll: [...(p.to?.value || []), ...(p.cc?.value || [])].map((a: any) => a?.address || "").filter(Boolean),
          subject: p.subject || "",
          text: p.text || "",
          messageId: p.messageId || `<imap-${m.uid}@local>`,
          inReplyTo: p.inReplyTo || null,
          references: ids(p.references),
          date: (p.date || new Date()).toISOString(),
          // Bounces only: the delivery report and returned headers say which address and message failed.
          extra: BOUNCE_SENDER.test(p.from?.value?.[0]?.address || "")
            ? [
                p.headers?.get?.("x-failed-recipients") ? `X-Failed-Recipients: ${p.headers.get("x-failed-recipients")}` : "",
                ...(p.attachments || []).filter((a: any) => /^message\/|rfc822|delivery-status/i.test(a.contentType || "")).map((a: any) => Buffer.from(a.content || "").toString("utf8")),
              ].join("\n").slice(0, 20000)
            : undefined,
        });
      }
    }
  } finally {
    lock.release();
    await client.logout();
  }
  run("INSERT INTO settings (key, value) VALUES ('imap_last_uid', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [String(maxUid)]);
  return out;
}

/** Sign in and open INBOX without reading any message (for the Settings check). */
export async function checkInbox(): Promise<{ ok: true; messages: number } | { ok: false; error: string }> {
  if (!env.imap) return { ok: false, error: "IMAP is not configured" };
  let client: ImapClient | null = null;
  try {
    client = await makeClient();
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    const n = Number(client.mailbox?.exists ?? 0);
    lock.release();
    await client.logout();
    return { ok: true, messages: n };
  } catch (e: any) {
    const msg = String(e?.responseText || e?.message || e);
    const hint = /auth|credential|password|login/i.test(msg) ? " (for Gmail, IMAP_PASS must be a 16-character App Password, not your normal password)" : "";
    try { await client?.logout(); } catch {}
    return { ok: false, error: msg.slice(0, 200) + hint };
  }
}

/** Strip quoted history so the reply agent reads what the prospect actually wrote. */
export function stripQuoted(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const l of lines) {
    if (/^On .+wrote:\s*$/.test(l) || /^-{2,}\s*Original Message/i.test(l) || /^From: .+/.test(l)) break;
    if (l.startsWith(">")) continue;
    out.push(l);
  }
  return out.join("\n").trim();
}
