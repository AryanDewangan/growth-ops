// Zoho CRM v8 adapter: Accounts (companies), Contacts and Notes, with the same contract as the
// HubSpot adapter. Find-then-update keeps retries from creating duplicates.
import { env } from "../config.ts";
import { zohoFetch, zohoToken, ZohoError } from "./zoho.ts";
import { domainOf } from "../util/text.ts";

const base = async () => `${(await zohoToken()).apiDomain}/crm/v8`;

/** Search values need ( ) , and \ escaped (Zoho search criteria syntax). */
export const escapeCriteria = (v: string) => v.replace(/([\\(),])/g, "\\$1");

/** First result of a write call, or a thrown error with Zoho's reason. */
function firstOk(d: any, what: string): string {
  const r = d?.data?.[0];
  if (!r || r.status !== "success" || !r.details?.id) throw new ZohoError(`Zoho CRM ${what} failed: ${r?.code || ""} ${r?.message || JSON.stringify(r?.details || {})}`.trim(), null, r?.code ?? null);
  return String(r.details.id);
}

/** The Account whose Website is this domain. Zoho's "equals" behaves like "contains", so check exactly here. */
async function findAccount(domain: string): Promise<string | null> {
  const d = await zohoFetch(`${await base()}/Accounts/search`, { query: { criteria: `(Website:equals:${escapeCriteria(domain)})`, fields: "id,Website,Account_Name" } });
  const hit = (d?.data || []).find((a: any) => a.Website && domainOf(a.Website) === domain);
  return hit ? String(hit.id) : null;
}

export async function upsertCompany(c: { name: string; domain: string; description?: string | null; status: string }): Promise<string> {
  const rec: Record<string, any> = { Account_Name: c.name, Website: `https://${c.domain}` };
  if (c.description) rec.Description = c.description.slice(0, 2000);
  if (env.zoho.statusField) rec[env.zoho.statusField] = c.status;
  const id = await findAccount(c.domain);
  if (id) {
    firstOk(await zohoFetch(`${await base()}/Accounts/${id}`, { method: "PUT", body: { data: [rec] } }), "account update");
    return id;
  }
  return firstOk(await zohoFetch(`${await base()}/Accounts`, { method: "POST", body: { data: [rec] } }), "account create");
}

/** Upsert by Email (Zoho's built-in duplicate check field for Contacts), linked to the Account. */
export async function upsertContact(p: { email: string; firstName?: string | null; lastName?: string | null; title?: string | null }, accountId: string): Promise<string> {
  const rec: Record<string, any> = {
    Email: p.email,
    Last_Name: p.lastName || p.firstName || p.email.split("@")[0], // Last_Name is mandatory in Zoho
    Account_Name: { id: accountId },
  };
  if (p.firstName && p.lastName) rec.First_Name = p.firstName;
  if (p.title) rec.Title = p.title;
  return firstOk(await zohoFetch(`${await base()}/Contacts/upsert`, { method: "POST", body: { data: [rec], duplicate_check_fields: ["Email"] } }), "contact upsert");
}

export async function addNote(accountId: string, _contactId: string | null, body: string, _at: string): Promise<string> {
  const d = await zohoFetch(`${await base()}/Accounts/${accountId}/Notes`, {
    method: "POST",
    body: { data: [{ Note_Title: "Sprinto Growth Ops", Note_Content: body, Parent_Id: { module: { api_name: "Accounts" }, id: accountId } }] },
  });
  return firstOk(d, "note create");
}
