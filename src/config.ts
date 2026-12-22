// Environment (secrets, integration endpoints) + editable settings stored in the DB.
import { get, run, parseJSON } from "./db.ts";

/** Send through the Gmail inbox the app reads (SEND_VIA=gmail). Also chosen automatically when
 *  the only other way out is Resend's test sender (onboarding@resend.dev), which delivers to no one
 *  but the Resend account owner, and the inbox is a Google one. SEND_VIA=smtp keeps SMTP_* as set. */
export function gmailSend(e: Record<string, string | undefined> = process.env) {
  const via = (e.SEND_VIA || "").trim().toLowerCase();
  const signIn = /@/.test(e.IMAP_USER || "") && Boolean((e.IMAP_PASS || "").trim());
  if (!signIn || via === "smtp" || via === "resend") return false;
  if (via === "gmail") return true;
  const resendTestSender = /@resend\.dev\s*$/i.test(e.FROM_EMAIL || "") || !e.SMTP_HOST;
  return resendTestSender && /(^|\.)gmail\.com$/i.test((e.IMAP_HOST || "").trim());
}

export const env = {
  port: Number(process.env.PORT || 4317),
  groqKey: (process.env.GROQ_API_KEY || "").trim(),
  groqModel: (process.env.GROQ_MODEL || "openai/gpt-oss-120b").trim(),
  // Web research needs a model with Groq's built-in browser_search (GPT-OSS).
  groqWebModel: (process.env.GROQ_WEB_MODEL || process.env.GROQ_MODEL || "openai/gpt-oss-120b").trim(),
  groqConfigured: process.env.DISABLE_LLM === "1" ? false : Boolean((process.env.GROQ_API_KEY || "").trim()),
  hunterKey: process.env.HUNTER_API_KEY || "",
  firecrawlKey: process.env.FIRECRAWL_API_KEY || "",
  // Supabase live copy (server-side key: the service_role or a secret key; never the anon key).
  supabaseUrl: (process.env.SUPABASE_URL || "").replace(/\/+$/, ""),
  supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "",
  dealroomKey: process.env.DEALROOM_API_KEY || "",
  // SEND_VIA=gmail: send through the same Gmail inbox the app reads replies from (its IMAP
  // sign-in, smtp.gmail.com), so emails come from and replies return to one address.
  smtp: gmailSend()
    ? { host: "smtp.gmail.com", port: 465, user: (process.env.IMAP_USER || "").trim(), pass: (process.env.IMAP_PASS || "").replace(/\s+/g, ""), secure: true }
    : process.env.SMTP_HOST
    ? { host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), user: process.env.SMTP_USER || "", pass: process.env.SMTP_PASS || "", secure: process.env.SMTP_SECURE === "true" }
    : null,
  imap: (process.env.IMAP_HOST || "").trim() && (process.env.IMAP_USER || "").trim() && (process.env.IMAP_PASS || "").trim()
    ? { host: (process.env.IMAP_HOST || "").trim(), port: Number(process.env.IMAP_PORT || 993), user: (process.env.IMAP_USER || "").trim(), pass: (process.env.IMAP_PASS || "").replace(/\s+/g, ""), secure: process.env.IMAP_SECURE !== "false" }
    : null,
  fromEmail: (gmailSend() ? (process.env.IMAP_USER || "").trim() : process.env.FROM_EMAIL) || "growth@sprinto.example",
  fromName: process.env.FROM_NAME || "Sprinto Growth",
  // Where replies should go: REPLY_TO_EMAIL, else the IMAP mailbox the app reads (if it's an address).
  replyTo: (process.env.REPLY_TO_EMAIL || (/@/.test(process.env.IMAP_USER || "") ? process.env.IMAP_USER : "") || "").trim(),
  google: process.env.GOOGLE_REFRESH_TOKEN
    ? { clientId: process.env.GOOGLE_CLIENT_ID || "", clientSecret: process.env.GOOGLE_CLIENT_SECRET || "", refreshToken: process.env.GOOGLE_REFRESH_TOKEN, calendarId: process.env.GOOGLE_CALENDAR_ID || "primary" }
    : null,
  hubspotToken: process.env.HUBSPOT_TOKEN || "",
  hubspotStatusProperty: process.env.HUBSPOT_STATUS_PROPERTY || "",
  // Zoho (CRM + Calendar) through one Self Client: client id/secret plus a refresh token.
  zoho: {
    clientId: (process.env.ZOHO_CLIENT_ID || "").trim(),
    clientSecret: (process.env.ZOHO_CLIENT_SECRET || "").trim(),
    refreshToken: (process.env.ZOHO_REFRESH_TOKEN || "").trim(),
    dc: (process.env.ZOHO_DC || "com").trim().replace(/^\.+/, ""), // com, in, eu, com.au, jp, ca, sa, uk, com.cn
    calendarUid: (process.env.ZOHO_CALENDAR_UID || "").trim(),
    calendarEmail: (process.env.ZOHO_CALENDAR_EMAIL || "").trim(),
    statusField: (process.env.ZOHO_STATUS_FIELD || "").trim(),
  },
  // HighLevel (CRM + Calendar) through one sub-account Private Integration token.
  highlevel: {
    token: (process.env.HIGHLEVEL_TOKEN || "").trim(),
    locationId: (process.env.HIGHLEVEL_LOCATION_ID || "").trim(),
    calendarId: (process.env.HIGHLEVEL_CALENDAR_ID || "").trim(),
    userId: (process.env.HIGHLEVEL_USER_ID || "").trim(), // optional: the calendar's host is used otherwise
    version: (process.env.HIGHLEVEL_API_VERSION || "v3").trim(),
  },
  crmProvider: (["highlevel", "zoho", "hubspot", "local"].includes(String(process.env.CRM_PROVIDER || "").trim().toLowerCase())
    ? String(process.env.CRM_PROVIDER).trim().toLowerCase()
    : process.env.HUBSPOT_TOKEN ? "hubspot" : "local") as "highlevel" | "zoho" | "hubspot" | "local",
  calendarProvider: (["highlevel", "zoho", "google", "local"].includes(String(process.env.CALENDAR_PROVIDER || "").trim().toLowerCase())
    ? String(process.env.CALENDAR_PROVIDER).trim().toLowerCase()
    : process.env.GOOGLE_REFRESH_TOKEN ? "google" : "local") as "highlevel" | "zoho" | "google" | "local",
  userAgent: process.env.CRAWLER_USER_AGENT || "SprintoGrowthOps/1.0 (prospect research; respects robots.txt)",
  disableCron: process.env.DISABLE_CRON === "1",
};

export const DEFAULT_SETTINGS = {
  growthLeadName: "Growth Lead",
  growthLeadEmail: "growth@sprinto.example",
  discovery: {
    shortlistSize: 3,
    lookbackDays: 14,
    stages: ["Series A", "Series B", "Series C"],
    googleNewsQueries: [
      '"Series A" SaaS raises',
      '"Series B" SaaS raises',
      '"Series C" B2B software raises',
      '"Series B" B2B platform funding',
    ],
  },
  research: {
    freshnessDays: 14, maxPagesPerSite: 10, useWebSearch: true,
    // Firecrawl free plan (about 1,000 credits a month): only used when our own fetcher can't read a page.
    firecrawl: { enabled: true, monthlyCreditBudget: 900, maxPagesPerSite: 4 },
  },
  icp: {
    // Course rubric (MU-AIAS Session 2): six signals, 100 points. Each signal earns its weight
    // times the strength of its best evidence (strong = full, moderate = 2/3, weak = 1/3;
    // inferred evidence counts half).
    weights: { enterprise_pressure: 25, compliance_intent: 25, growth_momentum: 15, certification_gap: 15, security_buyers: 10, cloud_native: 10 },
    qualifyAt: 70,
    reviewAt: 40,
    // Evidence Map short-circuit: already holding one of these means there is nothing to sell.
    disqualifyIfCertified: true,
    disqualifyCertifications: ["SOC 2", "ISO 27001"],
    // Hard rule, never learned: existing Sprinto customers are never researched or emailed.
    existingCustomerDomains: [] as string[],
  },
  scanner: {
    // Hunter Company Enrichment costs 0.2 credit per company. Turn off to scan websites only.
    useHunterEnrichment: true,
    maxCompaniesPerSearch: 10,
    headcountMin: 20,
    headcountMax: 1000,
    excludeCompanyTypes: ["public company", "non profit", "government agency", "educational", "educational institution"],
    // Filters sent to Hunter Discover (free). Funding needs a paid Hunter plan; a free plan ignores it.
    hunter: {
      industries: ["Software Development", "Technology, Information and Internet", "IT Services and IT Consulting", "Data Infrastructure and Analytics", "Data Security Software Products", "Computer and Network Security"],
      headcount: ["11-50", "51-200", "201-500", "501-1000"],
      keywords: ["SaaS", "B2B"],
      keywordsMatch: "any" as "any" | "all",
      fundingSeries: ["series_a", "series_b", "series_c+"],
      fundedWithinDays: 365,
      countries: [] as string[],   // ISO codes, e.g. ["US", "GB", "IN"]; empty = anywhere
      excludeTracked: true,        // leave out domains already in the database
    },
  },
  contact: { minEmailConfidence: 70, allowAcceptAll: true, hunterMonthlyCreditCap: 40 },
  // testInbox: when set, every email and calendar invite goes there instead of the prospect (Build 3: "isolated test inbox").
  outreach: { maxWords: 130, maxCtaWords: 15, pitchNotBeforeSentence: 3, testInbox: "" },
  followups: { intervalsBusinessDays: [3, 5], maxFollowups: 2, finalWaitBusinessDays: 5, requireApproval: true },
  scheduling: {
    // Iteration cap decided before the build (Session 4): after this many slot offers in one
    // conversation, the Growth Lead takes over instead of the agent proposing again.
    maxProposalRounds: 3,
    timezone: "Asia/Kolkata",
    durationMinutes: 30,
    // Matches the HighLevel "Outbound Reach" calendar's bookable hours (weekdays 13:30–22:30 IST);
    // HighLevel's own free slots are also checked before any time is offered or booked.
    dayStart: "13:30",
    dayEnd: "22:30",
    minGapMinutes: 30,      // no back-to-back intro calls: at least this much free time between two
    slotStepMinutes: 30,
    minLeadHours: 18,
    slotsToOffer: 3,
    maxOffersPerDay: 1,
    holdDays: 3,            // offered slots are held for this long so two prospects aren't offered the same time
    silenceFollowupBusinessDays: 2,
    // false: once a prospect replies, the agent sends its answer itself (times + booking link for
    // interested, KB-only answers, confirmations). First emails always need your approval.
    requireApproval: false,
    // No intro calls on these IST dates (national holidays and the year-end break). Edit in Settings.
    holidays: ["2026-12-25", "2026-12-31", "2027-01-01", "2027-01-26", "2027-03-22", "2027-08-15", "2027-10-02", "2027-10-29", "2027-12-24", "2027-12-25", "2027-12-31"] as string[],
  },
  learning: {
    promoteAfter: 2,
    // Retrieval (Session 3): top K past corrections above a relevance floor; recent ones weigh more.
    retrieveTopK: 5, retrievalFloor: 0.35, recencyHalfLifeDays: 90,
    // Disagreement score (0 = approved untouched, edit share, 100 = rejected), per contact role per week.
    disagreementMinN: 5, disagreementFlagAt: 30,
  },
};
export type Settings = typeof DEFAULT_SETTINGS;

function deepMerge(base: any, over: any): any {
  if (Array.isArray(base) || typeof base !== "object" || base === null) return over === undefined ? base : over;
  const out: any = { ...base };
  for (const k of Object.keys(over || {})) out[k] = k in base ? deepMerge(base[k], over[k]) : over[k];
  return out;
}

export function getSettings(): Settings {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key='app'");
  return deepMerge(DEFAULT_SETTINGS, parseJSON(row?.value, {}));
}
export function saveSettings(patch: Partial<Settings>): Settings {
  const merged = deepMerge(getSettings(), patch);
  run("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify(merged)]);
  return merged;
}

export function integrationStatus() {
  return {
    groq: { configured: env.groqConfigured, model: env.groqModel, note: env.groqConfigured ? `Agents use ${env.groqModel} on Groq for extraction, drafting and classification; G2/Indeed research uses Groq browser search on ${env.groqWebModel} (page text counts as the page's words; the model's own quotes are stored as inferred).` : "Not configured: agents use transparent rule-based logic and G2/Indeed web research is skipped. Set GROQ_API_KEY to turn the model on." },
    hunter: { configured: Boolean(env.hunterKey), note: env.hunterKey ? "Hunter.io company search (Discover), company enrichment, domain search, email finder and verifier enabled." : "Not configured: no company search or enrichment, and no emails are looked up (never guessed). Contacts are marked for manual research." },
    supabase: { configured: Boolean(env.supabaseUrl && env.supabaseKey), note: env.supabaseUrl && env.supabaseKey ? "Live copy on: company data, learning data, emails, meetings, CRM records and every agent attempt are copied to Supabase within seconds (Realtime on runs, tasks, attempts and the agent log)." : "Not configured: data stays in the local database only. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to keep a live copy in Supabase." },
    firecrawl: { configured: Boolean(env.firecrawlKey), note: env.firecrawlKey ? "Firecrawl (free plan) reads company pages that block our fetcher or need JavaScript. Capped by the monthly credit budget in Settings." : "Not configured: pages that block plain fetching or need JavaScript are reported as unreadable. Set FIRECRAWL_API_KEY to use Firecrawl's free plan as a fallback." },
    dealroom: { configured: Boolean(env.dealroomKey), note: env.dealroomKey ? "Dealroom API enabled." : "Not configured: Dealroom source is skipped and shown as such." },
    techcrunch: { configured: true, note: "Public RSS feeds." },
    googleNews: { configured: true, note: "Public Google News RSS search." },
    email: { configured: Boolean(env.smtp), mode: env.smtp ? "smtp" : "local", note: env.smtp ? `Sends via SMTP ${env.smtp.host} as ${env.fromEmail}.` : "Local outbox: approved emails are recorded but not delivered. Set SMTP_* to deliver." },
    inbox: { configured: Boolean(env.imap), mode: env.imap ? "imap" : "local", note: env.imap ? `Checks ${env.imap.host} every 5 minutes. Only replies to emails this app sent are downloaded; other mail is skipped by its headers and never read.${env.replyTo ? " Outgoing emails carry this mailbox as Reply-To." : " Set REPLY_TO_EMAIL so replies reach this mailbox."}` : "No IMAP: paste or simulate replies from the Inbox page." },
    calendar: calendarStatus(),
    crm: crmStatus(),
  };
}

const hlReady = () => Boolean(env.highlevel.token && env.highlevel.locationId);
const hlMissing = (extra: string[] = []) => [!env.highlevel.token && "HIGHLEVEL_TOKEN", !env.highlevel.locationId && "HIGHLEVEL_LOCATION_ID", ...extra].filter(Boolean).join(", ");
const zohoReady = () => Boolean(env.zoho.clientId && env.zoho.clientSecret && env.zoho.refreshToken);
const zohoMissing = (extra: string[] = []) => [!env.zoho.clientId && "ZOHO_CLIENT_ID", !env.zoho.clientSecret && "ZOHO_CLIENT_SECRET", !env.zoho.refreshToken && "ZOHO_REFRESH_TOKEN", ...extra].filter(Boolean).join(", ");

/** Which calendar is really in use (a provider whose settings are incomplete falls back to local). */
export function activeCalendar(): "highlevel" | "zoho" | "google" | "local" {
  if (env.calendarProvider === "highlevel") return hlReady() && env.highlevel.calendarId ? "highlevel" : "local";
  if (env.calendarProvider === "zoho") return zohoReady() && env.zoho.calendarEmail ? "zoho" : "local";
  if (env.calendarProvider === "google") return env.google ? "google" : "local";
  return "local";
}
export function activeCrm(): "highlevel" | "zoho" | "hubspot" | "local" {
  if (env.crmProvider === "highlevel") return hlReady() ? "highlevel" : "local";
  if (env.crmProvider === "zoho") return zohoReady() ? "zoho" : "local";
  if (env.crmProvider === "hubspot") return env.hubspotToken ? "hubspot" : "local";
  return "local";
}

function calendarStatus() {
  const a = activeCalendar();
  if (a === "highlevel") return { configured: true, mode: "highlevel", note: "HighLevel calendar: the host's appointments and blocked time are checked before offering slots, and the booked call is added as an appointment (HighLevel's own notifications off; the invite goes out by email from this app, so the test inbox applies)." };
  if (env.calendarProvider === "highlevel") return { configured: false, mode: "local", note: `CALENDAR_PROVIDER is highlevel but ${hlMissing(env.highlevel.calendarId ? [] : ["HIGHLEVEL_CALENDAR_ID"])} not set yet: using the local calendar.` };
  if (a === "zoho") return { configured: true, mode: "zoho", note: `Zoho Calendar (zoho.${env.zoho.dc}) for ${env.zoho.calendarEmail}: free/busy checks and events with invites${env.zoho.calendarUid ? "" : "; calendar picked automatically (set ZOHO_CALENDAR_UID to choose)"}.` };
  if (a === "google") return { configured: true, mode: "google", note: "Google Calendar (free/busy + event creation with invites)." };
  if (env.calendarProvider === "zoho") return { configured: false, mode: "local", note: `CALENDAR_PROVIDER is zoho but ${zohoMissing(env.zoho.calendarEmail ? [] : ["ZOHO_CALENDAR_EMAIL"])} not set yet: using the local calendar.` };
  return { configured: false, mode: "local", note: "Local calendar: bookings stored here; invites sent as .ics through the email provider. Set CALENDAR_PROVIDER=highlevel with HIGHLEVEL_CALENDAR_ID to use the HighLevel calendar." };
}
function crmStatus() {
  const a = activeCrm();
  if (a === "highlevel") return { configured: true, mode: "highlevel", note: "HighLevel Contacts: one Contact per company (tagged sprinto prospect + its stage), which becomes the point of contact once found; activities as Notes." };
  if (env.crmProvider === "highlevel") return { configured: false, mode: "local", note: `CRM_PROVIDER is highlevel but ${hlMissing()} not set yet: using the local CRM ledger.` };
  if (a === "zoho") return { configured: true, mode: "zoho", note: `Zoho CRM (zoho.${env.zoho.dc}): Accounts, Contacts and Notes${env.zoho.statusField ? `, status in ${env.zoho.statusField}` : ""}.` };
  if (a === "hubspot") return { configured: true, mode: "hubspot", note: "HubSpot companies, contacts and notes." };
  if (env.crmProvider === "zoho") return { configured: false, mode: "local", note: `CRM_PROVIDER is zoho but ${zohoMissing()} not set yet: using the local CRM ledger.` };
  return { configured: false, mode: "local", note: "Local CRM ledger. Set CRM_PROVIDER=highlevel with HIGHLEVEL_TOKEN and HIGHLEVEL_LOCATION_ID to sync to HighLevel." };
}
