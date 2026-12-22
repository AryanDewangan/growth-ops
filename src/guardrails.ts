// Fixed rules that hold every time and are never learned from past records (MU-AIAS S3 p44):
// existing Sprinto customers are never researched or emailed, and in test mode every outgoing
// email and invite goes to one fixed address (ALL_MAIL_TO) instead of the prospect.
import { getSettings } from "./config.ts";
import { get, run } from "./db.ts";

const hostOf = (v: string) => v.trim().toLowerCase().replace(/^mailto:/, "").replace(/^.*@/, "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/:].*$/, "");

/** The customer domain this domain, URL or email belongs to, or null. Subdomains match. */
export function existingCustomer(domainOrEmail: string | null | undefined): string | null {
  if (!domainOrEmail) return null;
  const h = hostOf(domainOrEmail);
  for (const d of getSettings().icp.existingCustomerDomains || []) {
    const c = hostOf(d);
    if (c && (h === c || h.endsWith("." + c))) return c;
  }
  return null;
}
export const customerReason = (d: string) => `${d} is an existing Sprinto customer. Hard rule: customers are never researched or emailed.`;

/** Hard rule: every email, follow-up and calendar invite goes to this one address, whoever the prospect is.
 *  It is the Resend account owner's address: Resend's test sender (onboarding@resend.dev) delivers only there.
 *  Not a setting: change it only here, in code. */
export const ALL_MAIL_TO = "info@dayoneconsulting.in";

/** The one extra address you chose for "Send test email" (only the test conversation uses it). */
export function testRecipient(): string | null {
  return get<{ value: string }>("SELECT value FROM settings WHERE key='test_recipient'")?.value || null;
}

/** Where an email or invite really goes: always ALL_MAIL_TO, except the test conversation, which goes
 *  to the address you typed for it. `original` is who it was meant for. */
export function deliveryTarget(to: string): { to: string; redirected: boolean; original: string } {
  const t = to.trim().toLowerCase();
  if (t && t === testRecipient()) return { to: t, redirected: false, original: to };
  const redirected = t !== ALL_MAIL_TO;
  return { to: ALL_MAIL_TO, redirected, original: to };
}

/** Suppression list (MU-AIAS S5 p17): an address that declined or opted out is never emailed again. */
export function suppress(email: string, companyId: number | null, reason: string) {
  // The inbox test writes to your own inbox: a "no" there must not block it.
  if (companyId && get<{ origin: string }>("SELECT origin FROM companies WHERE id=?", [companyId])?.origin === "loop_test") return;
  run("INSERT OR IGNORE INTO suppressions (email, company_id, reason) VALUES (?,?,?)", [email.trim().toLowerCase(), companyId, reason]);
}
export function suppressed(email: string | null | undefined): string | null {
  if (!email) return null;
  return get<{ reason: string }>("SELECT reason FROM suppressions WHERE email=?", [email.trim().toLowerCase()])?.reason ?? null;
}
