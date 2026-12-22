// Loads every agent so they register with the orchestrator. Import this once at startup.
import "./agents/crmOps.ts";
import "./agents/discovery.ts";
import "./agents/research.ts";
import "./agents/qualification.ts";
import "./agents/contact.ts";
import "./agents/outreach.ts";
import "./agents/replies.ts";
import "./agents/icpScan.ts";
import { seedPreferences } from "./agents/learning.ts";

seedPreferences();

export const AGENTS = [
  { key: "discovery_agent", n: 1, name: "Discovery Agent", job: "On demand (Scan for companies): TechCrunch, Dealroom, Google News → Stage 1 → up to 3 new companies (Settings)" },
  { key: "manual_intake", n: 1, name: "Discovery Agent (website list)", job: "Stage 1 on websites the Growth Lead pastes in" },
  { key: "icp_discover_agent", n: 1, name: "ICP Scanner (Hunter search)", job: "Hunter.io Discover: companies matching the ICP filters (free)" },
  { key: "icp_scan_agent", n: 3, name: "ICP Scanner", job: "Hunter firmographics + website, job boards, G2 → fit verdict with evidence" },
  { key: "research_agent", n: 2, name: "Company Research Agent", job: "Website, G2, Indeed, Wellfound, Greenhouse/Lever/Ashby → quoted evidence" },
  { key: "qualification_agent", n: 3, name: "ICP Qualification Agent", job: "Stage 2 rubric over the evidence, with an explanation" },
  { key: "contact_agent", n: 4, name: "Contact Discovery Agent", job: "POC hierarchy + Hunter.io email finder/verifier" },
  { key: "memory_agent", n: 5, name: "Database & Memory Agent", job: "Company records, dedupe, history, shared context for every agent" },
  { key: "outreach_agent", n: 6, name: "Outreach Agent", job: "Personalised drafts using learned preferences; sends only after approval" },
  { key: "reply_agent", n: 7, name: "Reply Management Agent", job: "Classifies replies in thread context, follow-ups, escalations" },
  { key: "followup_agent", n: 7, name: "Reply Management Agent (follow-ups)", job: "Follow-up timing and stop rules" },
  { key: "inbox_poller", n: 7, name: "Reply Management Agent (inbox)", job: "IMAP polling" },
  { key: "scheduling_agent", n: 8, name: "Scheduling Agent", job: "Valid slots, interpreting answers, booking + invites" },
  { key: "crm_agent", n: 9, name: "CRM Operations Agent", job: "Idempotent CRM upserts and activity log" },
  { key: "learning_agent", n: 10, name: "Feedback & Learning Agent", job: "Learns writing preferences from edits" },
];
