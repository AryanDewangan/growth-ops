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

/** An address you typed for "Send test email": a contact of the internal test record. Only test conversations use it.
 *  An address that belongs to any real prospect is never a test address. */
export function isTestAddress(email: string): boolean {
  const e = email.trim().toLowerCase();
  if (isProspectAddress(e)) return false;
  return Boolean(get("SELECT 1 FROM contacts ct JOIN companies c ON c.id=ct.company_id WHERE c.origin='loop_test' AND lower(ct.email)=?", [e]));
}

/** True when a real prospect's contact (any company that isn't the internal test record) has this address. */
export function isProspectAddress(email: string): boolean {
  return Boolean(get("SELECT 1 FROM contacts ct JOIN companies c ON c.id=ct.company_id WHERE c.origin IS NOT 'loop_test' AND lower(ct.email)=?", [email.trim().toLowerCase()]));
}

/** Where an email or invite really goes: always ALL_MAIL_TO, except the test conversation, which goes
 *  to the address you typed for it. `original` is who it was meant for. */
/** Qualified companies can be emailed with no contact email: every prospect email goes to ALL_MAIL_TO anyway. */
export const FIXED_RECIPIENT_STATUSES = ["icp_qualified", "contact_identified", "contact_unavailable", "outreach_pending_approval"];
export function sendableWithoutContact(companyStatus: string | null | undefined): boolean {
  return FIXED_RECIPIENT_STATUSES.includes(String(companyStatus));
}

export function deliveryTarget(to: string): { to: string; redirected: boolean; original: string } {
  const t = String(to || "").trim().toLowerCase();
  let test = false;
  try {
    test = Boolean(t) && t !== ALL_MAIL_TO && isTestAddress(t);
  } catch {
    test = false; // fail closed: if the check can't run, the email goes to ALL_MAIL_TO
  }
  if (test) return { to: t, redirected: false, original: to };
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
