# Sprinto Growth Ops · Live (Vercel)

A read-only, password-protected copy of the app's **Live** page: the 8 panels (ICP-fit companies, review and send,
counters, conversations, the agent's reading, the action log, meetings, the disagreement score). It refreshes every 5 seconds.

- `index.html`, `live.js`, `styles.css`, `vendor/`: the page (no build step).
- `api/live.js`: the one function. It checks the viewer password, reads Supabase with the service key (server-side only)
  and builds the panels with `api/_core.js` (the same rules as `src/live.ts` in the app).
- `dev.mjs`: local preview only, not deployed. From the app folder: `node --env-file=.env vercel-live/dev.mjs`, then
  open http://localhost:4320 (password `local-dev`).

## Where the data comes from

The app on your laptop does the work (scans, drafts, sending, replies) and copies every change to Supabase within seconds.
This page reads Supabase, so it shows the latest state while the app is running. Nothing on this page can send,
edit or scan.

## Environment variables (Vercel → Project → Settings → Environment Variables)

| Name | Value |
|---|---|
| `SUPABASE_URL` | the same value as in the app's `.env` |
| `SUPABASE_SERVICE_ROLE_KEY` | the same value as in the app's `.env` (stays on the server; never sent to the browser) |
| `LIVE_PASSWORD` | a password you choose for viewers (judges) |

After adding or changing them, redeploy (Deployments → ⋯ → Redeploy, or `vercel deploy --prod` again).

## Deploy

From this folder: `vercel deploy --prod`. The first run asks to create the project.

## Keeping it in step with the app

`styles.css` and `vendor/` are copies from the app. If the app's styles change, copy `public/styles.css` here again and
re-add the "hosted read-only Live page" block at the end. If `src/live.ts` changes, mirror it in `api/_core.js`.
