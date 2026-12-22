# Sprinto Growth Ops

A multi-agent system for finding, qualifying and contacting companies that need SOC 2 / ISO 27001 / GDPR compliance, and booking intro calls with them. Ten agents share one database and one orchestrator. A dashboard shows what ran automatically, what is waiting for the Growth Lead's approval, and what needs a person.

## Run it

Needs Node 24 or newer (it runs TypeScript directly and uses the built-in `node:sqlite`).

```bash
npm install
cp .env.example .env     # optional: add whatever integrations you have
npm start                # dashboard on http://localhost:4317
```

Other commands:

```bash
npm test                         # unit + agent tests
node src/cli.ts discover         # one discovery run from the terminal
node src/cli.ts intake acme.com example.io   # research specific companies
```

Data lives in `data/growth-ops.db` (SQLite). Delete it to start fresh.

### Groq

Every AI step runs on Groq. Without a key the agents still run on transparent rules, but research is shallower and drafts come from templates. To turn it on, create a key at console.groq.com → API Keys and set `GROQ_API_KEY` in `.env`.

## Hosted: Vercel + Supabase + GitHub Actions

- **Vercel** serves the whole dashboard (every page, the Live page first) behind `LIVE_PASSWORD`.
  `scripts/vercel-build.mjs` writes the static files and one Node function that runs `src/server.ts`.
- **Supabase Postgres** is the one database (`DATABASE_URL`, schema `app`). The app's SQLite SQL is
  translated in `src/sqlpg.ts`; without `DATABASE_URL` the app falls back to `data/growth-ops.db`.
- **GitHub Actions** (`.github/workflows/agent-worker.yml`) runs the agents and scrapers. "Scan for
  companies" opens a one-hour work window and starts the workflow; `src/worker.ts` works until the hour
  ends. Outside that hour nothing runs and no tokens or credits are used.

One-time setup: `DATABASE_URL` in `.env`, then `node --env-file=.env scripts/copy-to-supabase.ts`;
Vercel env vars = your `.env` plus `LIVE_PASSWORD` and `GH_DISPATCH_TOKEN`; GitHub secret `APP_ENV` =
the whole `.env` file.

## Reply eval (MU-AIAS Session 5)

Every reply is read as **interested**, **not interested** or **needs a human** (auto-replies are
"no reply"); the Inbox and Live pages show that reading on each reply. `evals/replies/` holds 29
test cases built from the Session 5 reply table and Demo Day prospects (warm buyers, polite and
sarcastic declines, deferrals, referrals, price questions, prompt injection), each with a severity.
The harness runs the real reply agent on a throwaway database with nothing connected, checks what
it read and what it then did (declines closed and added to the suppression list; unclear replies
routed to a human with nothing sent), and writes `evals/reports/replies-<reader>.md`. One critical
failure means do not ship.

```
npm run eval:replies                    # rules reader, no tokens
npm run eval:replies -- --groq          # the Groq reader (uses Groq tokens)
npm run eval:replies -- --groq --judge  # plus an LLM judge on the soft cases
```

## The agents

| # | Agent | What it does |
|---|---|---|
| 1 | Discovery | On demand, from **Scan for companies** on the dashboard (never automatic): TechCrunch RSS, Google News RSS, Dealroom → Stage 1 (Series A–C, B2B software/SaaS) → up to 10 unique new companies. Every candidate is kept with its sources and the reason it was kept or dropped. |
| 2 | Company research | Company website (security, trust, pricing, careers pages), Greenhouse / Lever / Ashby / Wellfound job boards, G2 / Indeed / Wellfound via Groq browser search. Stores quoted evidence with its URL, marked *verified* (quote found in the source) or *inferred*. |
| 3 | ICP qualification | Stage 2 rubric: security, compliance, enterprise and hiring signals, 0–3 each. Decides qualified / needs review / not a fit and writes the explanation. |
| 4 | Contact discovery | Follows the hierarchy CCO → Head of Compliance → Security Officer → Head of Security → CTO → CEO. Separates real roles from keyword matches. Emails come only from Hunter.io and are never guessed. |
| 5 | Database & memory | One record per company (dedupe by domain and normalized name), full status history. |
| 6 | Outreach | Personalized drafts built from verified evidence and learned preferences, checked for a specific opening, a late pitch, a short CTA and unsupported claims. **No first email is sent without the Growth Lead's approval.** |
| 7 | Reply management | Interested / not interested / OOO / one-word / referral / product question, read against the whole thread. Product questions are answered only from `knowledge/sprinto-product.md`, otherwise escalated. Follow-ups at configurable business-day intervals. |
| 8 | Scheduling | 30-minute calls, weekdays, 10:00–18:00 IST, never back-to-back, no conflicts. Enforced in code and re-checked at booking time. A suggested time is never treated as confirmed. |
| 9 | CRM operations | Every status change and email becomes a CRM activity with an idempotency key, synced to HighLevel (or Zoho / HubSpot) when configured. |
| 10 | Feedback & learning | Compares each draft with what the Growth Lead sent, sorts changes into recurring / company-specific / one-off, and promotes recurring ones to active preferences (editable on the Learning page). |

The orchestrator is a durable SQLite task queue with retries and backoff, human checkpoints (`waiting_human`), heartbeats, so a crashed process's tasks are picked up again without double-running a live one, and an idempotency ledger for every external action (sends, invites, CRM writes).

## Integrations and their fallbacks

| Integration | Env | Without it |
|---|---|---|
| Groq | `GROQ_API_KEY` | Rule-based extraction, scoring, drafting and reply reading; no G2/Indeed research |
| Hunter.io | `HUNTER_API_KEY` | No email lookups; contacts are marked *Contact Unavailable* for manual entry |
| Dealroom | `DEALROOM_API_KEY` | Skipped; TechCrunch + Google News only |
| SMTP | `SMTP_*`, `FROM_EMAIL` | Approved emails go to a local outbox (not delivered) |
| IMAP (e.g. Gmail with an App Password) | `IMAP_*`, `REPLY_TO_EMAIL` | Paste replies on the Inbox page |
| HighLevel, Zoho or Google calendar | `CALENDAR_PROVIDER` + `HIGHLEVEL_*` / `ZOHO_*` / `GOOGLE_*` | Local calendar + `.ics` invites by email |
| HighLevel, Zoho or HubSpot CRM | `CRM_PROVIDER` + `HIGHLEVEL_*` / `ZOHO_*` / `HUBSPOT_TOKEN` | Local CRM ledger |

## How the model is used

All AI steps go through `src/llm.ts`, which calls Groq. Structured answers use `openai/gpt-oss-120b` with Groq's JSON-schema output (best-effort mode), checked against each agent's schema and retried once. G2/Indeed research uses Groq's built-in `browser_search` tool on the same model: text from the search results counts as the page's own words, and quotes the model writes itself are stored as inferred. Groq retired its Compound web-search models in September 2026, so browser search is the web route. The free tier has low per-minute token limits; the client waits and retries on 429s.

## Reading replies (IMAP)

Every 5 minutes the inbox poller reads only the headers of new messages. A message is downloaded only when its headers tie it to one of our conversations: one of our message ids in In-Reply-To/References, a known contact's address, or (when exactly one conversation fits) a "Re:" of a subject we sent in the last 60 days. Other mail in the mailbox is never downloaded, stored or logged. Outgoing emails carry `REPLY_TO_EMAIL` (default `IMAP_USER`) as Reply-To, so replies reach the mailbox the app reads even while sending from Resend's test address. For Gmail use `imap.gmail.com` and an App Password.

**One address for sending and replies:** set `SEND_VIA=gmail` and the app sends through `smtp.gmail.com` with the same Gmail sign-in it reads replies with (`IMAP_USER` / `IMAP_PASS`), so emails come from that Gmail address and replies return to it. `SMTP_*` and `FROM_EMAIL` are then ignored. This is also chosen automatically when the inbox is a Google one and the only sender set up is Resend's test address; `SEND_VIA=smtp` keeps `SMTP_*`. Resend's test sender (`onboarding@resend.dev`) only delivers to the Resend account's own address; to send to anyone else through Resend, verify a domain there.

## HighLevel CRM and calendar

`CRM_PROVIDER=highlevel` syncs everything to HighLevel **Contacts**: one Contact per company (tagged `sprinto prospect` and `stage: …`), which takes the point of contact's name and email once they are found, and each activity as a **Note** on that Contact. The stored contact id keeps retries from creating duplicates. `CALENDAR_PROVIDER=highlevel` reads the host's appointments and blocked time before offering slots, and books the agreed intro call as an appointment on `HIGHLEVEL_CALENDAR_ID`. HighLevel's own notifications are switched off for that appointment (they would email the real prospect and skip the test inbox); the app emails the .ics invite itself.

Setup: in the sub-account, Settings → Private Integrations → Create new Integration with the scopes shown in Settings → **HighLevel CRM & Calendar**; put the token in `HIGHLEVEL_TOKEN` and the Location ID in `HIGHLEVEL_LOCATION_ID`; restart; copy a calendar id from that Settings card into `HIGHLEVEL_CALENDAR_ID`.

## Zoho CRM and Zoho Calendar

`CRM_PROVIDER=zoho` syncs companies to Zoho CRM **Accounts** (matched by website domain, so retries never duplicate), the point of contact to **Contacts** (upserted by email, linked to the Account) and each activity as a **Note** on the Account. `CALENDAR_PROVIDER=zoho` reads the Growth Lead's free/busy from Zoho Calendar before offering slots and books the agreed intro call there; Zoho sends the invitations. Until the Zoho settings are complete both fall back to the local ledger and .ics invites.

Setup (Settings → **Zoho CRM & Calendar** walks through it): set `ZOHO_DC` to your Zoho data centre; create a **Self Client** in `api-console.zoho.<dc>` and put its id and secret in `.env`; restart; generate a code there with the scopes shown in Settings and paste it into Settings → **Connect Zoho**. The app exchanges it and writes `ZOHO_REFRESH_TOKEN` into `.env` itself. Set `ZOHO_CALENDAR_EMAIL` to the Zoho Calendar user.

## Known limits

- **G2 and Indeed block automated access** (HTTP 403). The crawler identifies itself honestly and respects robots.txt, so those two are read only through Groq browser search.
- **Not yet tested against live accounts:** Dealroom (request field names follow its public docs but were not checked against a real key), Hunter, SMTP, IMAP, Google Calendar and HubSpot. Each adapter reports its errors on the Agents page.
- Discovery in rules mode depends on headlines naming the funding stage. Companies whose news doesn't name it are listed under *rejected* with that reason and can be promoted by hand.
- Google News rate-limits frequent runs (HTTP 429); the error is shown on the run page.

## ICP Scanner (`#/scanner`)

Checks whether companies fit the ICP before they enter the pipeline.

- **Find companies with Hunter.io**: searches Hunter's company database (Discover API, free) with the filters on the page: industries, headcount, keywords, HQ countries, and funding series and date (funding needs a paid Hunter plan; free plans ignore it, and the scan says so). Companies already in the database are skipped.
- **Scan websites**: paste up to 50 sites.
- For each company the scanner reads Hunter's firmographics (Company Enrichment, 0.2 credit per company; turn it off in Settings), then scrapes the website, job boards (Greenhouse, Lever, Ashby, Wellfound, Indeed) and G2 with the research agent's evidence gatherer.
- Checks: funding stage (Series A–C, from Hunter or funding news), B2B software/SaaS, headcount range, company type (public companies, non-profits, government and education are excluded), plus the four Stage 2 signals on the same rubric as qualification.
- Verdict: **ICP fit**, **Review** or **Not a fit**, with every check's source and the quoted evidence. A failed check means not a fit. If the signals qualify but the funding stage or B2B status can't be confirmed, the company goes to review instead of being guessed.
- **Add to pipeline** creates the company with the scan's evidence and runs qualification, without scraping again. Results export to CSV.

Needs `HUNTER_API_KEY` in `.env` for the Hunter search and firmographics. The key is sent in the `X-API-KEY` header. Website scanning works without it.

## Firecrawl fallback (free plan)

The app reads company websites with its own fetcher (Node `fetch` + Cheerio, respecting robots.txt). When a page can't be read that way, it falls back to [Firecrawl](https://www.firecrawl.dev) on the free plan (about 1,000 credits a month, no card):

- Used only when our fetcher is **blocked or errors out**, or the homepage is a **JavaScript shell** with almost no text.
- Only for the homepage and pages the site itself links to. Guessed paths that don't exist never cost a credit.
- robots.txt is checked by the app first; disallowed pages are never sent to Firecrawl.
- Capped per company (4 pages) and per month (900 credits, under the free allowance). Both caps, and an on/off switch, are in Settings → Research, along with this month's usage and the account's remaining credits.
- Pages read this way are marked "via Firecrawl" in each company's research coverage and in scan results.

Setup: sign up at firecrawl.dev, then put the key (starts with `fc-`) in `.env` as `FIRECRAWL_API_KEY` and restart.

## Supabase live copy

The app runs on its local SQLite database. With Supabase configured, it keeps a live copy there of:

- **Company data:** companies, sources, evidence, source checks, contacts, status history, discovery candidates, ICP scans
- **Learning loop:** drafts, Growth Lead edits, learned preferences, approved examples
- **Agent attempts:** runs, tasks, `task_attempts` (one row for every execution of every agent task, with status, error, duration and worker), and the agent log

How it works: SQLite triggers write each insert, update and delete to a local outbox, and a background worker pushes those changes to Supabase within about two seconds. If Supabase can't be reached, changes wait in the outbox and go out once it's back, so nothing is lost. Supabase Realtime is enabled on the four agent tables, so you can watch agents work live. The copy runs one way, from the app to Supabase: edits made directly in Supabase are not read back.

Setup:
1. Create a Supabase project (the free plan is enough).
2. In SQL Editor, run the schema from **Settings → Supabase live copy → Schema SQL** (`/api/sync/schema.sql`). It's generated from the app's tables and is safe to run again after an update.
3. Add `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (or an `sb_secret_` key) to `.env`, then restart. Existing data is copied over on first start.

Row Level Security is on with no policies, so only the server key can read or write. Add read policies if you want a browser client or a Realtime subscriber with the anon key to see the data. Settings, the side-effect ledger and the outbox stay local.

## Course alignment (MU-AIAS Sessions 1–4)

Qualification uses the course rubric: six signals worth 100 points, with 70+ qualifying, 40–69 going to the Growth Lead, and under 40 dropped. A company that is already SOC 2 or ISO 27001 certified is disqualified. Other course items in the app:

- A never-email-customers list
- A test-inbox mode
- Correction records with context, with the top 5 relevant ones retrieved into new drafts
- A disagreement score per contact role per week
- A scheduling loop that never re-offers turned-down times and hands off after 3 rounds or on silence

See [docs/COURSE-ALIGNMENT.md](docs/COURSE-ALIGNMENT.md) for the filled-in course templates (Evidence Map, feedback loop, state object, retry table, five decisions) and the deliberate differences from the course.
