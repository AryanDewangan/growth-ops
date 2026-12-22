// Zoho OAuth shared by Zoho CRM and Zoho Calendar. One Self Client (api-console.zoho.<dc>) gives a
// client id and secret; a one-time grant code is exchanged for a refresh token, which this module
// turns into short-lived access tokens. Tokens go in the Authorization header ("Zoho-oauthtoken").
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { env } from "../config.ts";
import { ROOT } from "../db.ts";

/** Scopes the Self Client grant code must include (comma-separated in the Zoho console). */
export const ZOHO_SCOPES = [
  "ZohoCRM.modules.accounts.ALL",
  "ZohoCRM.modules.contacts.ALL",
  "ZohoCRM.modules.notes.ALL",
  "ZohoSearch.securesearch.READ",
  "ZohoCalendar.calendar.READ",
  "ZohoCalendar.event.ALL",
  "ZohoCalendar.freebusy.READ",
];

export const accountsUrl = () => `https://accounts.zoho.${env.zoho.dc}`;
export const calendarApi = () => `https://calendar.zoho.${env.zoho.dc}/api/v1`;

export class ZohoError extends Error {
  status: number | null;
  code: string | null;
  constructor(message: string, status: number | null = null, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let token: { value: string; exp: number; apiDomain: string } | null = null;

/** A valid access token and the CRM API domain for this account's data centre. */
export async function zohoToken(): Promise<{ token: string; apiDomain: string }> {
  if (token && token.exp > Date.now() + 60000) return { token: token.value, apiDomain: token.apiDomain };
  const z = env.zoho;
  if (!z.clientId || !z.clientSecret || !z.refreshToken) throw new ZohoError("Zoho is not configured (ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN are needed)");
  const res = await fetch(`${accountsUrl()}/oauth/v2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: z.refreshToken, client_id: z.clientId, client_secret: z.clientSecret, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(20000),
  });
  const d: any = await res.json().catch(() => ({}));
  if (!res.ok || !d.access_token) {
    const why = d.error === "invalid_client" ? `invalid_client: check ZOHO_DC (now "${z.dc}") matches the data centre your Zoho account is in, and the client id/secret` : d.error || res.status;
    throw new ZohoError(`Zoho sign-in failed: ${why}`, res.status, d.error ?? null);
  }
  token = { value: d.access_token, exp: Date.now() + Number(d.expires_in || 3600) * 1000, apiDomain: d.api_domain || `https://www.zohoapis.${z.dc}` };
  return { token: token.value, apiDomain: token.apiDomain };
}

/** For tests: forget the cached token. */
export function resetZohoToken() {
  token = null;
}

/** Authorised JSON request to a Zoho API. 204 (nothing found) returns null. */
export async function zohoFetch(url: string, init: { method?: string; body?: any; query?: Record<string, string> } = {}): Promise<any> {
  const { token: t } = await zohoToken();
  const u = new URL(url);
  for (const [k, v] of Object.entries(init.query || {})) u.searchParams.set(k, v);
  const res = await fetch(u.toString(), {
    method: init.method || "GET",
    headers: { authorization: `Zoho-oauthtoken ${t}`, ...(init.body ? { "content-type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let d: any = {};
  try {
    d = text ? JSON.parse(text) : {};
  } catch {
    d = { message: text.slice(0, 200) };
  }
  if (!res.ok) {
    if (res.status === 401) token = null;
    const e0 = Array.isArray(d.data) ? d.data[0] : d;
    throw new ZohoError(`Zoho ${init.method || "GET"} ${u.pathname} → ${res.status}: ${e0?.code || ""} ${e0?.message || d.message || ""}`.trim(), res.status, e0?.code ?? null);
  }
  return d;
}

/**
 * Exchange a one-time Self Client grant code for a refresh token and save it as
 * ZOHO_REFRESH_TOKEN in the project's .env (the token never leaves this machine).
 */
export async function exchangeGrantCode(code: string): Promise<{ saved: boolean; apiDomain: string | null; scope: string | null }> {
  const z = env.zoho;
  if (!z.clientId || !z.clientSecret) throw new ZohoError("Add ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET to .env and restart first");
  const res = await fetch(`${accountsUrl()}/oauth/v2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: code.trim(), client_id: z.clientId, client_secret: z.clientSecret, grant_type: "authorization_code" }),
    signal: AbortSignal.timeout(20000),
  });
  const d: any = await res.json().catch(() => ({}));
  if (!res.ok || !d.refresh_token) {
    const why = d.error === "invalid_code" ? "invalid_code: the code is wrong or expired (they last a few minutes); generate a new one" : d.error === "invalid_client" ? `invalid_client: check ZOHO_DC (now "${z.dc}") and the client id/secret` : d.error || (d.access_token ? "no refresh token returned" : res.status);
    throw new ZohoError(`Zoho code exchange failed: ${why}`, res.status, d.error ?? null);
  }
  writeEnvVar("ZOHO_REFRESH_TOKEN", d.refresh_token);
  z.refreshToken = d.refresh_token; // live at once; .env keeps it for restarts
  token = d.access_token ? { value: d.access_token, exp: Date.now() + Number(d.expires_in || 3600) * 1000, apiDomain: d.api_domain || `https://www.zohoapis.${z.dc}` } : null;
  return { saved: true, apiDomain: d.api_domain ?? null, scope: d.scope ?? null };
}

/** Set KEY=value in .env, replacing an existing line or appending one. */
export function writeEnvVar(key: string, value: string, file = process.env.ENV_FILE || path.join(ROOT, ".env")) {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (i >= 0) lines[i] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  writeFileSync(file, lines.join("\n"), { mode: 0o600 });
}
