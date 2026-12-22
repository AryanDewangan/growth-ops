// HubSpot CRM v3 adapter (companies, contacts, notes). The local ledger in crm_* tables is always written.
import { env } from "../config.ts";

const HS = "https://api.hubapi.com";

export function hubspotEnabled() {
  return Boolean(env.hubspotToken);
}

async function hs(method: string, path: string, body?: any): Promise<any> {
  const res = await fetch(HS + path, {
    method,
    headers: { authorization: `Bearer ${env.hubspotToken}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  const d = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const err: any = new Error(`HubSpot ${method} ${path} → ${res.status}: ${d.message || text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return d;
}

async function searchOne(object: "companies" | "contacts", prop: string, value: string): Promise<string | null> {
  const d = await hs("POST", `/crm/v3/objects/${object}/search`, { filterGroups: [{ filters: [{ propertyName: prop, operator: "EQ", value }] }], limit: 1 });
  return d.results?.[0]?.id ?? null;
}

/** Upsert by domain/email so retries never create duplicates. */
export async function upsertCompany(c: { name: string; domain: string; description?: string | null; status: string }): Promise<string> {
  const props: Record<string, string> = { name: c.name, domain: c.domain };
  if (c.description) props.description = c.description.slice(0, 1000);
  if (env.hubspotStatusProperty) props[env.hubspotStatusProperty] = c.status;
  const id = await searchOne("companies", "domain", c.domain);
  if (id) {
    await hs("PATCH", `/crm/v3/objects/companies/${id}`, { properties: props });
    return id;
  }
  return (await hs("POST", "/crm/v3/objects/companies", { properties: props })).id;
}

export async function upsertContact(p: { email: string; firstName?: string | null; lastName?: string | null; title?: string | null }, companyId: string): Promise<string> {
  const props: Record<string, string> = { email: p.email };
  if (p.firstName) props.firstname = p.firstName;
  if (p.lastName) props.lastname = p.lastName;
  if (p.title) props.jobtitle = p.title;
  let id = await searchOne("contacts", "email", p.email);
  if (id) await hs("PATCH", `/crm/v3/objects/contacts/${id}`, { properties: props });
  else id = (await hs("POST", "/crm/v3/objects/contacts", { properties: props })).id;
  await hs("PUT", `/crm/v4/objects/contacts/${id}/associations/default/companies/${companyId}`);
  return id!;
}

export async function addNote(companyId: string, contactId: string | null, body: string, at: string): Promise<string> {
  const associations: any[] = [{ to: { id: companyId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 190 }] }];
  if (contactId) associations.push({ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] });
  const d = await hs("POST", "/crm/v3/objects/notes", { properties: { hs_timestamp: at, hs_note_body: body }, associations });
  return d.id;
}

// ---------- provider switch ----------
import { activeCrm } from "../config.ts";
import * as zohoCrm from "./zohoCrm.ts";
import * as highlevel from "./highlevel.ts";

export type CrmAdapter = {
  name: "hubspot" | "zoho" | "highlevel";
  upsertCompany: (c: { name: string; domain: string; description?: string | null; status: string }, knownId?: string | null) => Promise<string>;
  upsertContact: (p: { email: string; firstName?: string | null; lastName?: string | null; title?: string | null; companyName?: string | null; website?: string | null }, companyId: string) => Promise<string>;
  addNote: typeof addNote;
};

/** The CRM in use (CRM_PROVIDER), or null for the local ledger only. */
export function crmAdapter(): CrmAdapter | null {
  const a = activeCrm();
  if (a === "highlevel") return { name: "highlevel", upsertCompany: highlevel.upsertCompany, upsertContact: highlevel.upsertContact, addNote: highlevel.addNote };
  if (a === "zoho") return { name: "zoho", upsertCompany: zohoCrm.upsertCompany, upsertContact: zohoCrm.upsertContact, addNote: zohoCrm.addNote };
  if (a === "hubspot") return { name: "hubspot", upsertCompany, upsertContact, addNote };
  return null;
}
