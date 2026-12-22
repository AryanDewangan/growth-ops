# Sprinto Growth Ops vs the MU-AIAS course (Sessions 1–4)

The course follows one case: Sprinto's Growth Lead turning a list of companies into booked calls. This app is built on that same case. This page maps the course's decisions and templates to what the app does. It covers what matched already, what was added on 21 Dec 2026 to close gaps, and where the app deliberately differs. Session 5 ("How do we know it works?") wasn't in the material reviewed.

## Verdict: on track

Every stage of the course's whole-journey map (S1 p24) is in the app:

- ICP shortlist
- Deep research from free sources, paid sources and scraping
- PoC and email via Hunter.io
- Draft
- Human review and edit
- Send
- Reply branch
- Scheduling branch
- Booking
- CRM update
- Feedback loop

The brief's core rule is "Nothing sends without a yes" (S3 p3). The app enforces it in code: the first email can only be sent by the Growth Lead.

## What was added to match the course

| Course requirement | Where | What the app does now |
|---|---|---|
| Rubric 2: six signals worth 100 points; 70+ qualifies, 40–69 goes to review, under 40 is dropped (S2 p5) | `src/agents/qualification.ts` | Weights 25/25/15/15/10/10, editable in Settings. Every point traces to a quoted piece of evidence or a stated fact. Under 40 is dropped before any contact discovery runs. |
| Evidence Map short-circuit: already certified means disqualify and stop (S2 p36) | same | If the company's own site says "SOC 2 / ISO 27001 certified", the company is disqualified with that quote. "Working towards SOC 2" counts as active compliance intent instead. Inferred quotes and privacy-page boilerplate never disqualify. |
| Evidence Map: if the certification question can't be answered, treat as not certified and flag (S2 p36) | same | When the website can't be read, the company is scored as not certified and held for review. |
| Cloud-native stack signal (S2 p5) | `src/agents/signals.ts`, `research.ts`, `icpScan.ts` | New evidence comes from site text ("hosted on AWS"), job descriptions (AWS, Kubernetes, Terraform) and Hunter's technology list. |
| Hard rules that never come from past records, e.g. never email an existing customer (S3 p44) | `src/guardrails.ts` | A customer domain list in Settings applies at every point: discovery, manual intake, the ICP Scanner (no Hunter credits are spent), qualification, and a final block at send. |
| Safe delivery path to an isolated test inbox (S3 Build 3) | `src/guardrails.ts`, `mail.ts`, `calendar.ts` | When **Test inbox** is set, every email and calendar invite goes there instead, with "[TEST → prospect]" in the subject. |
| A correction is draft + sent + context, kept together (S3 p23–26) | `src/agents/corrections.ts` | Each edit stores company, stage, segment, contact role, the evidence the email opened on, and whether the hook, body, CTA or subject changed. |
| Retrieve the top 5 relevant pairs with a score floor, and apply them in the drafting prompt (S3 p18, p29–32) | same, `outreach.ts` | Retrieval mixes 60% exact match on segment, stage, role and trigger (so Series B ≠ Series C) with 40% keyword overlap, both on a 0–1 scale, and weights recent corrections higher. It returns the top 5 above a floor of 0.35, or nothing at all. Each draft records which corrections it used. |
| Disagreement score per role per week; show after N; flag above a level; also edit frequency, edit size and rejection rate; track replies (S3 p36–39, p44) | `learning.ts`, Learning page | Approved untouched = 0, edited = % changed, rejected = 100. Shown once a group has 5 drafts and flagged above 30. Reply rate is shown per group, and for edited vs untouched emails. |
| Don't re-propose times the prospect turned down (S4 p34) | `scheduling.ts` | Each meeting keeps `rejected_slots`. A new round never offers them again. |
| Iteration cap decided before the build; hand off at the cap (S2 p33, S4 p42) | same | After 3 rounds of times without agreement, the Growth Lead takes over. She can still offer times by hand. |
| Goes silent → hand off to the Growth Lead (S4 p5) | `replies.ts` | After one nudge and the hold window, the meeting expires and the company goes to Needs Human Review with a note. It used to expire silently. |
| Every agent attempt recorded (S2 p38, "records the reasoning behind every decision") | `orchestrator.ts`, `task_attempts` | One row per execution, retries included, mirrored to Supabase in near real time. |
| Store corrections in Supabase (S1 p24) | `src/sync/supabase.ts` | Supabase holds a live copy of edits, preferences, drafts, company data and agent attempts. |

## The course templates, filled in

### Evidence Map (S2 p35–36)

| Question | Data that answers it | Where it lives | Sufficient when | Limit | If unanswered | Short-circuit |
|---|---|---|---|---|---|---|
| Already certified? | "SOC 2 / ISO 27001 certified" claim | Homepage footer, /security, /trust, trust.<domain> | Any named certification claim, in the company's own words | Site crawl cap (10 pages; 4 via Firecrawl) | Treat as not certified, flag for review | **Yes → disqualify and stop** |
| B2B SaaS? | Who it sells to | Homepage hero, /about, /product, Hunter industry | The description names a business buyer | Stage 1 | Manual review | **No → disqualify and stop** |
| Right stage? | Series A–C, funding date, open roles, enterprise tier | Funding news, Hunter funding rounds, job boards, /pricing | Funding stage named, or 5+ open roles, or an enterprise tier | Stage 1 + research | Qualify at lower confidence, flagged | – |
| Worth emailing? | The six Rubric 2 signals | Site, job boards, G2/Indeed/Wellfound via web search, Hunter | Score ≥ 70 | – | 40–69 → Growth Lead | Under 40 → drop before contact discovery |

Answer to "two of three answered, one unknown": **qualify and flag**. Unknown stage is flagged. An unreadable site is held for review.

### Rubric 3: decision-maker ladder (S2 p6)

The app's ladder runs Chief Compliance Officer → Head of Compliance → CISO / security officer → Head of Security → CTO → CEO. Junior titles (analyst, engineer, assistant, intern) are rejected. If nobody fits the ladder, the company goes to Contact Unavailable for a human to handle. The course's "under ~50 people go straight to CTO or Founder" rule isn't applied, because the app doesn't know headcount for companies found through news. It only knows it in the ICP Scanner, from Hunter.

### Prompting a feedback loop (S3 p39)

| Part | This app |
|---|---|
| Act | Draft the first email; it waits for approval. |
| Signal | The Growth Lead approves, edits inline or rejects (three actions). |
| Capture | Before and after, plus the situation (stage, segment, role, trigger evidence), plus what changed (hook, body, CTA, subject), plus the rule that was learned. |
| Store | The `edits` table locally, with a live copy in Supabase. Stage, segment and role are filterable fields. |
| Retrieve | Structured match + keyword overlap on a 0–1 scale, recency-weighted, top 5, floor 0.35. |
| Apply | The top 5 pairs go into the drafting prompt as examples. Learned preferences go in as rules. |
| Measure | Disagreement score per contact role per week, minimum 5 drafts, flagged above 30, with reply rate alongside. |
| Rules | Fixed in code, never learned: no unapproved first emails; no existing customers; no facts that aren't in the evidence; no Sprinto claims outside the knowledge base. |

### State object for Sequence 2 (S4 p24)

| Course field | Where it lives |
|---|---|
| reply_status | `messages.intent` on the latest inbound message (interested / not_interested / …), and the company status |
| calendar_checked | Every slot offer is validated against the calendar first (`busyFor`). It's never skipped, so it isn't stored as a flag. |
| times_proposed | `meetings.proposed_slots` |
| reply_round | `meetings.offer_round` (new). Turned-down times are in `meetings.rejected_slots` (new). |
| meeting_status | `meetings.status`: proposing → awaiting_prospect → confirming → booked / expired / cancelled |
| crm_logged | `crm_activities.synced`, keyed by idempotency key |

### Retry, escalate or abort (S4 p39–41)

What the app does today:

- **Every agent task:** transient failures retry 3 times with backoff (15 s, then 30 s), then the task fails and shows up on Today. A permanent failure stops at once. A "needs human" result waits for the Growth Lead.
- **send_email and book_meeting:** these run once per idempotency key, so a retry after a crash never sends or books twice. If book_meeting fails after the confirmation email was sent, only book_meeting reruns.
- **check_calendar:** a Google freeBusy failure makes the task retry, then fail visibly. Times are never offered without a calendar check.
- **update_crm:** a failure is recorded on the company's CRM record, and the task retries. It never blocks sending or booking.

The course's grid sets these per tool and per downstream need. The app implements the cells that matter for safety (never double-send, never offer unchecked times, never book without agreement) through generic task retries, not through a per-tool table.

### Five decisions, one prompt (S4 p43)

1. **Tools:** send_email (approval-gated), check_calendar, book_meeting, update_crm, plus propose_time (a draft of 2–3 checked slots).
2. **State:** the table above.
3. **Edges:**
   - interested → offer times
   - an offered time is accepted → book, then confirm
   - a counter-proposal that passes the rules → confirm on send
   - a counter-proposal that fails the rules → new times
   - silence → one nudge, then hand off
   - not interested or unsubscribe → close
4. **Retry table:** above.
5. **Framework:** hand-written orchestrator and branches. See the deviations below.

## Deliberate differences from the course

- **Groq instead of the Gemini API.** The course's components map names Gemini for the AI steps. The app uses Groq (`openai/gpt-oss-120b`, with Groq browser search for G2/Indeed research) and falls back to transparent rules when no model is configured.
- **No LangGraph for Sequence 2.** The course suggests LangGraph once there are more than 4–5 state values, more than 2–3 branches and retries with memory. The scheduling loop now has all three, but they're covered by a durable task queue plus explicit meeting state in SQLite. That's the course's "simple loop, written yourself" route, at the cost of one more framework-free state machine to maintain.
- **Multi-agent orchestrator.** Session 4 warns against agent complexity "because it feels more powerful". Here most steps are pipelines (discovery, Stage 1, research, scoring, contact lookup). The model only makes judgment calls inside them: extracting evidence, drafting, reading replies. The "agents" are pipeline stages on a durable queue, so they can retry and resume.
- **No segment automation.** The course explains when the reviewer can be removed for segments that have converged, with a tripwire and permanent sampling. The app's own rule is stricter: no first email is ever sent without the Growth Lead's approval. The disagreement score is shown for learning, not to switch review off.
- **SMTP or a local outbox instead of Gmail OAuth.** The course recommends sending from the Growth Lead's Gmail through OAuth, and using Resend or SendGrid only for internal alerts. The app sends through any SMTP server, including Gmail, and keeps emails in a local outbox when none is set. Gmail OAuth sending and internal "drafts waiting" alerts aren't built.
- **Keyword + structured retrieval instead of embeddings.** This avoids an embedding provider and treats Series B and Series C as different, which the course notes semantic search gets wrong. With hundreds of corrections, adding embeddings as a third score would help.

## Not built yet

- Gmail OAuth sending, and internal alerts (Resend) for drafts waiting for review
- The under-50-people rule on the contact ladder (needs headcount for every company)
- An alert when output quality drops, e.g. the share of unreadable sites or the disagreement score rising week over week
- A per-tool retry/escalate/abort table in code (today: generic retries plus idempotent actions)
