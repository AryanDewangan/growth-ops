// Fixed rules that hold every time and are never learned from past records (MU-AIAS S3 p44):
// existing Sprinto customers are never researched or emailed, and in test mode every outgoing
// email and invite goes to one fixed address (ALL_MAIL_TO) instead of the prospect.
import { getSettings } from "./config.ts";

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
export const ALL_MAIL_TO = "blacklistgamers05@gmail.com";

/** Where an email or invite really goes: always ALL_MAIL_TO. `original` is who it was meant for. */
export function deliveryTarget(to: string): { to: string; redirected: boolean; original: string } {
  const redirected = to.trim().toLowerCase() !== ALL_MAIL_TO;
  return { to: ALL_MAIL_TO, redirected, original: to };
}
