import { h, render } from "preact";
import { useState, useEffect, useCallback, useRef } from "preact/hooks";
import htm from "htm";
const html = htm.bind(h);

// ---------------- infrastructure ----------------
async function api(path, opts = {}) {
  const res = await fetch(path, { method: opts.method || "GET", headers: { "content-type": "application/json" }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  // Hosted app: the session ended (or the password changed), so show the sign-in screen again.
  if (res.status === 401 && path !== "/api/login" && !api.signingOut) {
    api.signingOut = true;
    location.reload();
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
let toastFn = () => {};
const toast = (msg, err = false) => toastFn({ msg, err });

function useData(path, deps = [], pollMs = 0) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => {
    if (!path) return;
    api(path).then((d) => { setData(d); setError(null); }).catch((e) => setError(e.message));
  }, [path]);
  useEffect(() => {
    load();
    if (!pollMs) return;
    const t = setInterval(load, pollMs);
    return () => clearInterval(t);
  }, [load, ...deps]);
  return [data, load, error];
}

function useRoute() {
  const [hash, setHash] = useState(location.hash || "#/");
  useEffect(() => {
    const f = () => setHash(location.hash || "#/");
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  return hash.slice(1).split("?")[0].split("/").filter(Boolean);
}
const hashQuery = () => new URLSearchParams((location.hash.split("?")[1] || ""));
const go = (p) => (location.hash = p);

const STATUS_TONE = {
  discovered: "", researching: "info", icp_qualified: "ok", contact_identified: "ok", outreach_pending_approval: "warn", email_sent: "info", replied: "violet",
  interested: "ok", meeting_scheduling: "violet", meeting_booked: "ok", not_a_fit: "", rejected: "bad", no_response: "", follow_up_due: "warn", contact_unavailable: "warn", needs_human_review: "bad",
};
let STATUSES = {};
const kindLabel = (d) => ({ initial: "intro email", followup: `follow-up${d.meta?.followupNumber ? " " + d.meta.followupNumber : ""}`, scheduling: "meeting times", reply: "reply" }[d.kind] || d.kind);
const Status = ({ s }) => html`<span class=${"badge " + (STATUS_TONE[s] || "")}>${STATUSES[s] || s}</span>`;
const fmt = (s) => (s ? new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z").toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
const ago = (s) => {
  if (!s) return "";
  const t = new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z").getTime();
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };
const path = (u) => { try { return new URL(u).pathname; } catch { return u; } };

function Btn({ onClick, kind = "", children, disabled, sm, title }) {
  const [busy, setBusy] = useState(false);
  return html`<button class=${`btn ${kind} ${sm ? "sm" : ""}`} title=${title} disabled=${disabled || busy} onClick=${async (e) => {
    e.stopPropagation();
    setBusy(true);
    try { await onClick?.(); } catch (err) { toast(err.message, true); } finally { setBusy(false); }
  }}>${busy ? "…" : children}</button>`;
}

function Toast() {
  const [t, setT] = useState(null);
  toastFn = (x) => { setT(x); setTimeout(() => setT(null), x.err ? 7000 : 3500); };
  return t ? html`<div class=${"toast " + (t.err ? "err" : "")}>${t.msg}</div>` : null;
}

function Modal({ title, children, onClose }) {
  return html`<div class="modal-bg" onClick=${onClose}><div class="modal" onClick=${(e) => e.stopPropagation()}><h2>${title}</h2>${children}</div></div>`;
}

const Empty = ({ children }) =>
  children === "Loading…"
    ? html`<div class="skeleton" role="status" aria-label="Loading"><i></i><i></i><i></i></div>`
    : html`<div class="empty"><span class="empty-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg></span><div>${children}</div></div>`;

// ---------------- icons ----------------
const I = (d, extra = "") => html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" dangerouslySetInnerHTML=${{ __html: d + extra }}></svg>`;
const ICON = {
  live: '<circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2"/>',
  today: '<rect x="3" y="3" width="8" height="8" rx="2" fill="currentColor" stroke="none"/><rect x="13" y="3" width="8" height="5" rx="2" fill="currentColor" stroke="none"/><rect x="13" y="10" width="8" height="11" rx="2" fill="currentColor" stroke="none"/><rect x="3" y="13" width="8" height="8" rx="2" fill="currentColor" stroke="none"/>',
  discovery: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/><path d="M11 8v6M8 11h6"/>',
  prospects: '<path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16"/><path d="M16 9h2a2 2 0 0 1 2 2v10"/><path d="M8 7h4M8 11h4M8 15h4M2 21h20"/>',
  outreach: '<path d="M21.5 2.5 10.5 13.5"/><path d="M21.5 2.5 14.5 21.5l-4-8-8-4z"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  meetings: '<rect x="3" y="4" width="18" height="18" rx="3"/><path d="M16 2v4M8 2v4M3 10h18"/><path d="M8 14h3v3H8z"/>',
  crm: '<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 6-7"/>',
  learning: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  agents: '<rect x="5" y="5" width="14" height="14" rx="3"/><path d="M9 9h6v6H9zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  scanner: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><path d="M12 12l6.4-6.4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  chat: '<path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.4A8.5 8.5 0 1 1 21 12z"/><path d="M8 12h.01M12 12h.01M16 12h.01"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5M12 15V3"/>',
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  down: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  news: '<path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M18 14h-8M15 18h-5M10 6h8v4h-8z"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/>',
  chart: '<path d="M3 3v18h18"/><path d="m7 14 4-4 4 4 5-6"/>',
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
};

// ---------------- layout ----------------
function Nav({ route, overview }) {
  const o = overview || {};
  const needs = (o.review?.length || 0) + (o.escalations?.length || 0) + (o.unavailable?.length || 0) + (o.failed?.length || 0);
  const items = [
    ["", "Live", "live"],
    ["today", "Today", "today", needs ? html`<span class="count warn">${needs}</span>` : null],
    ["discovery", "Discovery", "discovery"],
    ["scanner", "ICP Scanner", "scanner"],
    ["prospects", "Prospects", "prospects"],
    ["outreach", "Outreach", "outreach", o.pendingDrafts?.length ? html`<span class="count">${o.pendingDrafts.length}</span>` : null],
    ["inbox", "Inbox", "inbox", o.escalations?.length ? html`<span class="count warn">${o.escalations.length}</span>` : null],
    ["meetings", "Meetings", "meetings"],
    ["crm", "CRM", "crm"],
    ["learning", "Learning", "learning"],
    ["agents", "Agents", "agents"],
    "rule",
    "spacer",
    ["settings", "Settings", "settings"],
  ];
  const cur = route[0] || "";
  return html`<aside class="side">
    <a class="brand" href="#/" title="Sprinto Growth Ops">SG</a>
    <nav class="nav">${items.map((it) => {
      if (it === "rule") return html`<div class="rule"></div>`;
      if (it === "spacer") return html`<div class="spacer"></div>`;
      const [k, label, icon, extra] = it;
      const on = cur === k || (k === "prospects" && cur === "company");
      return html`<a href=${"#/" + k} class=${on ? "on" : ""} aria-label=${label} aria-current=${on ? "page" : undefined}>${I(ICON[icon])}${extra}<span class="tip">${label}</span></a>`;
    })}</nav>
  </aside>`;
}

/** Whether the app is in its one-hour work window (opened by Scan for companies) or paused. */
function WorkStatus() {
  const { data: w } = useData("/api/work-window", [], 30000);
  if (!w) return null;
  const at = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
  return w.open
    ? html`<span class="live-pill" title=${`Working since ${at(w.startedAt)} IST. Stops at ${at(w.until)} IST; click Scan for companies to work again.`}><span class="dot"></span>Working · ${w.minutesLeft} min left</span>`
    : html`<span class="live-pill paused" title="Nothing runs and no tokens or credits are used until you click Scan for companies, which starts one hour of work. Anything you approve meanwhile waits for that hour."><span class="dot"></span>Paused · runs 1 hr after Scan</span>`;
}

function TopBar({ overview, settings }) {
  const [q, setQ] = useState("");
  const o = overview || {};
  const needs = (o.review?.length || 0) + (o.unavailable?.length || 0) + (o.failed?.length || 0);
  const name = settings?.growthLeadName || "Growth Lead";
  const initials = name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return html`<div class="topbar">
    <form class="search" onSubmit=${(e) => { e.preventDefault(); go(`#/prospects?q=${encodeURIComponent(q)}`); }}>
      ${I(ICON.search)}<input placeholder="Search companies…" aria-label="Search companies" value=${q} onInput=${(e) => setQ(e.target.value)} />
    </form>
    <div class="grow"></div>
    <${WorkStatus} />
    <a class="iconbtn" href="#/inbox" title=${o.escalations?.length ? `${o.escalations.length} replies need you` : "Inbox"} aria-label="Inbox">${I(ICON.chat)}${o.escalations?.length ? html`<span class="pip"></span>` : null}</a>
    <a class="iconbtn" href="#/today" title=${needs ? `${needs} items need you` : "Nothing needs you"} aria-label="Needs you">${I(ICON.bell)}${needs ? html`<span class="pip"></span>` : null}</a>
    <a class="avatar" href="#/settings" title="Settings"><i>${initials}</i><span>${name}<small>Growth Lead</small></span></a>
  </div>`;
}

function StartRun({ onDone }) {
  const [open, setOpen] = useState(false);
  const [urls, setUrls] = useState("");
  return html`<div class="row">
    <${Btn} onClick=${() => setOpen(true)}>Add websites…<//>
    <${Btn} kind="primary" onClick=${async () => { const r = await api("/api/runs/discovery", { method: "POST" }); if (r.worker && !r.worker.started) toast(r.worker.detail, true); else toast(r.joined ? `Scan #${r.runId} is already running` : `Scan #${r.runId} started. The app works for the next hour, then pauses until your next scan.`); go(`#/discovery/${r.runId}`); }} title="Scan the news for funded companies, then research, score, find a contact and draft an intro email for each one that qualifies">${I(ICON.discovery)} Scan for companies<//>
    ${open && html`<${Modal} title="Research a list of companies" onClose=${() => setOpen(false)}>
      <p class="muted small">One website per line. Each goes through the same Stage 1 check (Series A–C, B2B software/SaaS); anything that fails is shown with the reason and can be promoted by hand.</p>
      <textarea rows="8" placeholder="acme.com\nhttps://example.io" value=${urls} onInput=${(e) => setUrls(e.target.value)}></textarea>
      <div class="row" style="margin-top:12px;justify-content:flex-end">
        <button class="btn" onClick=${() => setOpen(false)}>Cancel</button>
        <${Btn} kind="primary" onClick=${async () => { const r = await api("/api/runs/manual", { method: "POST", body: { urls } }); setOpen(false); onDone?.(); go(`#/discovery/${r.runId}`); }}>Start research<//>
      </div>
    <//>`}
  </div>`;
}

const Verif = ({ v }) => {
  const tone = { valid: "ok", manual: "info", accept_all: "warn", unknown: "warn", not_checked: "", rejected: "bad", not_found: "bad", invalid: "bad" }[v] || "";
  const label = { valid: "verified (Hunter)", accept_all: "accept-all domain", unknown: "unverified", not_checked: "not checked", manual: "entered manually", rejected: "rejected", not_found: "not found" }[v] || v;
  return v ? html`<span class=${"badge " + tone}>${label}</span>` : null;
};

// ---------------- charts ----------------
function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Monotone cubic path (Fritsch–Carlson): smooth, never overshoots below zero. */
function smoothPath(pts) {
  const n = pts.length;
  if (!n) return "";
  if (n === 1) return `M${pts[0][0]},${pts[0][1]}`;
  const dx = [], dy = [], m = [];
  for (let i = 0; i < n - 1; i++) { dx.push(pts[i + 1][0] - pts[i][0]); dy.push(pts[i + 1][1] - pts[i][1]); m.push(dy[i] / dx[i]); }
  const t = [m[0]];
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]));
  t.push(m[n - 2]);
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += ` C${pts[i][0] + h},${pts[i][1] + t[i] * h} ${pts[i + 1][0] - h},${pts[i + 1][1] - t[i + 1] * h} ${pts[i + 1][0]},${pts[i + 1][1]}`;
  }
  return d;
}
function niceMax(v) {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const s of [1, 2, 2.5, 5, 10]) if (s * p >= v) return s * p;
  return 10 * p;
}
const dayLabel = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
let gradId = 0;

function Spark({ values, dark, style }) {
  const W = 120, H = 44;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => [values.length > 1 ? (i / (values.length - 1)) * W : W / 2, H - 3 - (v / max) * (H - 6)]);
  return html`<svg class="spark" style=${style} viewBox=${`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true"><path d=${smoothPath(pts)} fill="none" stroke=${dark ? "var(--accent-2)" : "var(--accent)"} stroke-width="2" vector-effect="non-scaling-stroke" stroke-linecap="round" /></svg>`;
}

function Delta({ s }) {
  if (!s) return null;
  if (s.change == null) return html`<span class="delta flat">${s.total ? "new this period" : "no activity"}</span>`;
  const dir = s.change > 0 ? "up" : s.change < 0 ? "down" : "flat";
  return html`<span class=${"delta " + dir} title=${`${s.total} vs ${s.prev} in the previous period`}>${dir !== "flat" ? I(ICON[dir]) : null}${Math.abs(s.change)}%<span class="sr-only">${dir === "up" ? " increase" : dir === "down" ? " decrease" : ""} vs previous period</span></span>`;
}

/** The dark hero card: area chart that bleeds to the card edges. */
function HeroArea({ s }) {
  const [ref, w] = useWidth();
  const [hover, setHover] = useState(null);
  const [id] = useState(() => `g${++gradId}`);
  const H = 120;
  const vals = s.points.map((p) => p.n);
  const max = Math.max(1, ...vals) * 1.15;
  const pts = w ? vals.map((v, i) => [(i / Math.max(1, vals.length - 1)) * w, H - 8 - (v / max) * (H - 30)]) : [];
  const peak = vals.indexOf(Math.max(...vals));
  const at = hover ?? (vals[peak] > 0 ? peak : null);
  return html`<div ref=${ref} style="position:relative;margin-top:auto">
    ${w > 0 && html`<svg class="area" viewBox=${`0 0 ${w} ${H}`} role="img" aria-label=${`${s.label} per day: ${vals.join(", ")}`}
      onPointerMove=${(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.max(0, Math.min(vals.length - 1, Math.round(((e.clientX - r.left) / r.width) * (vals.length - 1))))); }}
      onPointerLeave=${() => setHover(null)}>
      <defs><linearGradient id=${id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent-2)" stop-opacity=".55" /><stop offset="1" stop-color="var(--accent)" stop-opacity=".04" /></linearGradient></defs>
      <path d=${`${smoothPath(pts)} L${w},${H} L0,${H} Z`} fill=${`url(#${id})`} />
      <path d=${smoothPath(pts)} fill="none" stroke="var(--accent-2)" stroke-width="2" stroke-linecap="round" />
      ${at != null && html`<circle cx=${pts[at][0]} cy=${pts[at][1]} r="4.5" fill="var(--dark)" stroke="#fff" stroke-width="2" />`}
    </svg>`}
    ${at != null && pts[at] && html`<div class="bubble" style=${`left:${Math.min(w - 40, Math.max(40, pts[at][0]))}px;top:${pts[at][1]}px`}>${vals[at]} · ${dayLabel(s.points[at].d)}</div>`}
  </div>`;
}

const METRICS = [["discovered", "Discovered"], ["qualified", "Qualified"], ["sent", "Emails"], ["replies", "Replies"], ["booked", "Meetings"]];

function ActivityChart({ s }) {
  const [ref, w] = useWidth();
  const [hover, setHover] = useState(null);
  const [id] = useState(() => `g${++gradId}`);
  const H = 250, padL = 34, padR = 10, padT = 18, padB = 30;
  const vals = s.points.map((p) => p.n);
  const top = niceMax(Math.max(...vals));
  const iw = Math.max(1, w - padL - padR), ih = H - padT - padB;
  const step = vals.length > 1 ? iw / (vals.length - 1) : iw;
  const x = (i) => padL + (vals.length > 1 ? i * step : iw / 2);
  const y = (v) => padT + ih - (v / top) * ih;
  const pts = vals.map((v, i) => [x(i), y(v)]);
  const ticks = [0, 1, 2, 3, 4].map((k) => (top / 4) * k);
  const every = Math.ceil(vals.length / Math.max(2, Math.floor(iw / 70)));
  const move = (i) => setHover(Math.max(0, Math.min(vals.length - 1, i)));
  return html`<div class="chart" ref=${ref}>
    ${w > 0 && html`<svg viewBox=${`0 0 ${w} ${H}`} height=${H} tabindex="0" role="img" aria-label=${`${s.label} per day, last ${vals.length} days. Use arrow keys to read values.`}
      onPointerMove=${(e) => { const r = e.currentTarget.getBoundingClientRect(); move(Math.round((e.clientX - r.left - padL) / step)); }}
      onPointerLeave=${() => setHover(null)}
      onKeyDown=${(e) => { if (e.key === "ArrowRight") move((hover ?? -1) + 1); if (e.key === "ArrowLeft") move((hover ?? vals.length) - 1); }}
      onBlur=${() => setHover(null)}>
      <defs>
        <linearGradient id=${id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".16" /><stop offset="1" stop-color="var(--accent)" stop-opacity="0" /></linearGradient>
        <linearGradient id=${id + "b"} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent-2)" stop-opacity=".75" /><stop offset="1" stop-color="var(--accent-2)" stop-opacity=".08" /></linearGradient>
      </defs>
      <g class="axis">${ticks.map((t) => html`<line class="grid-line" x1=${padL} x2=${w - padR} y1=${y(t)} y2=${y(t)} stroke-dasharray=${t ? "3 5" : ""} /><text x="0" y=${y(t) + 4}>${Number.isInteger(t) ? t : t.toFixed(1)}</text>`)}</g>
      <g class="axis">${vals.map((_, i) => (i % every === 0 || i === vals.length - 1) && (i === vals.length - 1 || vals.length - 1 - i >= every / 2) ? html`<text x=${x(i)} y=${H - 8} text-anchor="middle">${dayLabel(s.points[i].d)}</text>` : null)}</g>
      ${hover != null && html`<rect x=${x(hover) - Math.min(9, step / 3)} y=${y(vals[hover])} width=${Math.min(18, (step * 2) / 3)} height=${padT + ih - y(vals[hover])} rx="3" fill=${`url(#${id}b)`} />`}
      <path d=${`${smoothPath(pts)} L${x(vals.length - 1)},${padT + ih} L${x(0)},${padT + ih} Z`} fill=${`url(#${id})`} />
      <path d=${smoothPath(pts)} fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" />
      ${hover != null && html`<circle cx=${x(hover)} cy=${y(vals[hover])} r="5" fill="var(--panel)" stroke="var(--accent)" stroke-width="2.5" />`}
    </svg>`}
    ${hover != null && w > 0 && html`<div class="tip" style=${`left:${Math.min(w - 90, Math.max(90, x(hover)))}px;top:${y(vals[hover])}px`}><b>${vals[hover]}</b>${s.label.toLowerCase()} · ${dayLabel(s.points[hover].d)}</div>`}
  </div>`;
}

/** The six course signals, each as the average share of its points (0–1). One series, values labelled at each axis. */
function SignalRadar({ signals, n }) {
  const [hover, setHover] = useState(null);
  const [id] = useState(() => `g${++gradId}`);
  const W = 400, H = 330, cx = W / 2, cy = H / 2, R = 100;
  const order = signals.map((s) => s.signal);
  const ang = (k) => (-90 + order.indexOf(k) * (360 / order.length)) * (Math.PI / 180);
  const pos = (k, v, r = R) => [cx + Math.cos(ang(k)) * v * r, cy + Math.sin(ang(k)) * v * r];
  const val = Object.fromEntries(signals.map((s) => [s.signal, s.avg]));
  const shape = order.map((k) => pos(k, Math.max(0.03, val[k] || 0)));
  const AXIS = { enterprise_pressure: "Enterprise", compliance_intent: "Compliance", growth_momentum: "Growth", certification_gap: "Cert. gap", security_buyers: "Security", cloud_native: "Cloud" };
  const pct = (k) => Math.round((val[k] ?? 0) * 100);
  return html`<div class="chart">
    <svg viewBox=${`0 0 ${W} ${H}`} role="img" aria-label=${`Average share of points per ICP signal across ${n} scored companies: ${order.map((k) => `${SIG_LABEL[k] || k} ${pct(k)}%`).join(", ")}`}>
      <defs><linearGradient id=${id} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent-2)" stop-opacity=".85" /><stop offset="1" stop-color="var(--accent)" stop-opacity=".75" /></linearGradient></defs>
      ${[1 / 3, 2 / 3, 1].map((r) => html`<path class="grid-line" fill="none" d=${"M" + order.map((k) => pos(k, r).join(",")).join(" L") + " Z"} />`)}
      ${order.map((k) => html`<line class="grid-line" x1=${cx} y1=${cy} x2=${pos(k, 1)[0]} y2=${pos(k, 1)[1]} />`)}
      <path d=${"M" + shape.map((p) => p.join(",")).join(" L") + " Z"} fill=${`url(#${id})`} stroke="var(--panel)" stroke-width="2" stroke-linejoin="round" />
      ${order.map((k) => { const [px, py] = pos(k, Math.max(0.03, val[k] || 0)); return html`<g onPointerEnter=${() => setHover(k)} onPointerLeave=${() => setHover(null)}><title>${SIG_LABEL[k]}: ${pct(k)}% of its points</title><circle cx=${px} cy=${py} r="14" fill="transparent" /><circle cx=${px} cy=${py} r=${hover === k ? 6 : 4} fill="var(--panel)" stroke="var(--accent)" stroke-width="2" /></g>`; })}
      <g class="axis">${order.map((k) => { const [lx, ly] = pos(k, 1, R + 12); const cos = Math.cos(ang(k)); const sin = Math.sin(ang(k)); const anchor = Math.abs(cos) < 0.2 ? "middle" : cos > 0 ? "start" : "end"; const y0 = Math.abs(cos) < 0.2 ? (sin < 0 ? ly - 18 : ly + 12) : ly - 4; return html`<text x=${lx} y=${y0} text-anchor=${anchor} style="fill:var(--ink-2);font-weight:600">${AXIS[k] || SIG_LABEL[k] || k}<tspan x=${lx} dy="15" style="fill:var(--ink-3);font-weight:500">${pct(k)}%</tspan></text>`; })}</g>
    </svg>
  </div>`;
}

function Gauge({ pct }) {
  const r = 26, C = 2 * Math.PI * r;
  const p = pct == null ? 0 : Math.max(0, Math.min(100, pct));
  return html`<svg width="68" height="68" viewBox="0 0 68 68" aria-hidden="true">
    <circle cx="34" cy="34" r=${r} fill="none" stroke="var(--line)" stroke-width="5" />
    ${pct != null && p > 0 && html`<circle cx="34" cy="34" r=${r} fill="none" stroke="var(--accent)" stroke-width="5" stroke-linecap="round" stroke-dasharray=${`${(p / 100) * C} ${C}`} transform="rotate(-90 34 34)" />`}
    <text x="34" y="38" text-anchor="middle" style="font-size:12px;font-weight:650;fill:var(--ink-2)">${pct == null ? "—" : pct + "%"}</text>
  </svg>`;
}

// ---------------- Today ----------------
// ---------------- live (the hero page: the 8 things to show) ----------------
const pretty = (s) => String(s || "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
/** Share of words changed, 0–100 (same measure the server stores for edits). */
function changedPct(a, b) {
  const x = String(a || "").split(/\s+/).filter(Boolean), y = String(b || "").split(/\s+/).filter(Boolean);
  if (!x.length && !y.length) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = cur;
  }
  return Math.round((prev[y.length] / Math.max(x.length, y.length)) * 100);
}
const hrs = (h) => (h == null ? "—" : h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h * 10) / 10} h` : `${Math.round(h / 24)} d`);
const SIGNAL = { enterprise: "Enterprise buyer pressure", compliance: "Active compliance intent", growth: "Growth momentum", gap: "Certification gap", certification_gap: "Certification gap", security: "Security-sensitive buyers", hiring: "Growth momentum (hiring)", cloud: "Cloud-native stack" };
const LivePanel = ({ n, title, sub, children, cls = "", right }) => html`<section class=${"card live-panel " + cls} aria-labelledby=${"lp" + n}>
  <div class="lp-head"><span class="lp-n">${n}</span><div class="lp-title"><h2 id=${"lp" + n}>${title}</h2><div class="small muted">${sub}</div></div>${right || null}</div>
  <div class="lp-body">${children}</div></section>`;

function LiveDraft({ d, open, onToggle, onDone }) {
  const [subject, setSubject] = useState(d.subject || "");
  const [body, setBody] = useState(d.body || "");
  const [confirm, setConfirm] = useState(false);
  const diff = changedPct(d.body_original || d.body, body);
  const label = d.early ? "early draft" : kindLabel({ kind: d.kind, meta: { followupNumber: d.followupNumber } });
  const errors = (d.lint || []).filter((i) => i.severity === "error").length;
  const changed = subject !== (d.subject || "") || body !== d.body;
  return html`<div class=${"ld " + (open ? "open" : "")}>
    <button type="button" class="ld-row" onClick=${onToggle} aria-expanded=${open}>
      <span class=${"badge " + (d.early ? "warn" : d.kind === "followup" ? "info" : "")}>${label}</span>
      <b>${d.company_name}</b><span class="small muted ld-subj">${subject}</span>
      <span class="small muted">${errors ? html`<span style="color:var(--bad)">${errors} issue${errors > 1 ? "s" : ""} · </span>` : ""}${diff}% changed</span>
    </button>
    ${open && html`<div class="ld-edit">
      <div class="small muted">Written for ${d.contact_name ? html`<b>${d.contact_name}</b> (${d.contact_email})` : "no contact yet"} · <span style="color:var(--warn)">delivered only to <span class="mono">${d.deliverTo}</span> (demo)</span></div>
      <label>Subject</label><input value=${subject} onInput=${(e) => setSubject(e.target.value)} />
      <label>Body</label><textarea rows="9" value=${body} onInput=${(e) => setBody(e.target.value)}></textarea>
      ${(d.lint || []).map((i) => html`<div class=${"lint " + i.severity}>${i.message}</div>`)}
      <div class="row" style="justify-content:space-between;margin-top:8px">
        <div class="small muted">Differs from the agent's version by <b>${diff}%</b></div>
        <div class="row">
          <${Btn} sm kind="danger" onClick=${async () => { await api(`/api/drafts/${d.id}/reject`, { method: "POST", body: { reason: prompt("Why reject? (optional)") ?? "" } }); toast("Draft rejected"); onDone(); }}>Reject<//>
          ${changed && html`<${Btn} sm onClick=${async () => { await api(`/api/drafts/${d.id}/save`, { method: "POST", body: { subject, body } }); toast("Saved (not sent)"); }}>Save<//>`}
          ${d.early ? html`<button class="btn sm" disabled title="Qualify the company and find a contact first">Needs a contact to send</button>`
            : html`<button class="btn sm primary" onClick=${() => setConfirm(true)}>Send…</button>`}
        </div>
      </div>
    </div>`}
    ${confirm && html`<${Modal} title="Send this email?" onClose=${() => setConfirm(false)}>
      <p>Delivered to <b class="mono">${d.deliverTo}</b> (demo), not to the prospect. Written for ${d.contact_name} at ${d.company_name}.</p>
      <p class="small muted">Subject: ${subject} · ${diff}% changed from the agent's draft</p>
      <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" onClick=${() => setConfirm(false)}>Cancel</button>
        <${Btn} kind="primary" onClick=${async () => { const r = await api(`/api/drafts/${d.id}/approve`, { method: "POST", body: { subject, body, confirm: true } }); toast(r.delivery === "smtp" ? "Sent" : "Recorded (not sent by SMTP)"); setConfirm(false); onDone(); }}>Send<//></div>
    <//>`}
  </div>`;
}

/** Your call on a reply the agent routed to you. Same three choices everywhere it appears. */
function ReviewButtons({ id, reload }) {
  const act = async (action, msg, note) => { await api(`/api/messages/${id}/resolve`, { method: "POST", body: note ? { action, note } : { action } }); toast(msg); reload(); };
  return html`<div class="review-btns" role="group" aria-label="Your call on this reply">
    <${Btn} sm kind="primary" onClick=${() => act("propose_slots", "Marked interested; times drafted for your approval")}>Interested → offer times<//>
    <${Btn} sm onClick=${() => act("mark_rejected", "Marked not interested; no more emails to them")}>Not interested<//>
    <${Btn} sm onClick=${() => act("resume", "Marked as handled by you", "Handling personally")}>I'll handle it<//>
  </div>`;
}

/** The inbox inside the Live page: one row per conversation; open one to read the whole thread. */
function LiveInbox({ threads, reload }) {
  const [open, setOpen] = useState(null);
  if (!threads.length) return html`<${Empty}>No emails yet. Sent emails and replies appear here the moment they happen.<//>`;
  return html`<div class="conv-list">${threads.map((t) => {
    const last = t.messages[t.messages.length - 1];
    const lastIn = [...t.messages].reverse().find((m) => m.direction === "in");
    const waiting = t.messages.some((m) => m.direction === "in" && m.verdict === "needs_human" && !m.handled);
    const isOpen = open === t.id;
    return html`<div class=${"conv " + (isOpen ? "open" : "")}>
      <button type="button" class="conv-row" aria-expanded=${isOpen} onClick=${() => setOpen(isOpen ? null : t.id)}>
        <span class="row" style="justify-content:space-between;gap:8px">
          <b>${t.company_name}${t.company_origin === "loop_test" ? html` <span class="badge">Test</span>` : null}</b>
          <span>${lastIn ? (lastIn.read ? html`<${ReplyVerdict} v=${lastIn.verdict} />` : html`<span class="badge info">New reply · not read yet</span>`) : html`<span class="badge">Awaiting reply</span>`}</span>
        </span>
        <span class="small">${t.subject}</span>
        <span class="small muted conv-body">${last.direction === "in" ? "← " : "→ "}${last.body}</span>
        <span class="small muted">${t.messages.length} email${t.messages.length === 1 ? "" : "s"} · ${ago(last.at)}${waiting ? " · waiting for your review" : ""}</span>
      </button>
      ${isOpen && html`<div class="conv-thread">
        ${t.messages.map((m) => html`<div class=${"msg " + m.direction}>
          <div class="head"><span>${m.direction === "out" ? `To ${m.to_addr}` : `From ${m.from_addr}`}</span><span>${fmt(m.at)}${m.delivery === "local" ? " · local outbox" : ""}</span></div>
          <div class="body">${m.body}</div>
          ${m.direction === "in" && html`<div class="row small" style="gap:6px;margin-top:6px">${m.read ? html`<${ReplyVerdict} v=${m.verdict} />${m.byYou ? html` <span class="badge">your call</span>` : null} <span class="muted">${pretty(m.intent || "")}</span>` : html`<span class="muted">Not read yet. The agent reads replies while it is working.</span>`}${m.handled_note ? html`<span class="muted">· ${m.handled_note}</span>` : null}</div>`}
          ${m.direction === "in" && m.verdict === "needs_human" && !m.handled && html`<${ReviewButtons} id=${m.id} reload=${reload} />`}
        </div>`)}
        <a class="small" href=${`#/inbox`}>Open in Inbox →</a>
      </div>`}
    </div>`;
  })}</div>`;
}

const READING_TABS = [["all", "All"], ["interested", "Interested"], ["not_interested", "Not interested"], ["needs_human", "Needs human review"], ["no_reply", "Auto-reply"]];
/** Agent's reading, with the tags as filters. */
function LiveReadings({ readings, counts, reload }) {
  const [tab, setTab] = useState("all");
  const tagged = readings.map((r) => ({ ...r, v: verdictFor(r.label, r.needsHuman, r.verdict) }));
  const shown = tab === "all" ? tagged : tagged.filter((r) => r.v === tab);
  const total = (counts.interested || 0) + (counts.not_interested || 0) + (counts.needs_human || 0) + (counts.no_reply || 0);
  return html`
    <div class="chips reading-tabs" role="tablist" aria-label="Filter replies by tag">
      ${READING_TABS.filter(([k]) => k !== "no_reply" || counts.no_reply).map(([k, l]) => html`<button type="button" role="tab" aria-selected=${tab === k} class=${"chip " + (tab === k ? "on" : "")} onClick=${() => setTab(k)}>${l} <b>${k === "all" ? total : counts[k] || 0}</b></button>`)}
    </div>
    ${counts.unread ? html`<div class="small muted" style="margin-bottom:6px">${counts.unread} new repl${counts.unread === 1 ? "y" : "ies"} not read yet: the agent reads them while it is working.</div>` : null}
    ${!readings.length && html`<${Empty}>No replies read yet. Each reply will show its tag, the agent's reason, and the words it based that on.<//>`}
    ${readings.length && !shown.length ? html`<${Empty}>No replies with this tag.<//>` : null}
    ${shown.map((r) => html`<div class="reading">
      <div class="row" style="justify-content:space-between;gap:8px"><span><${ReplyVerdict} v=${r.v} />${r.byYou ? html` <span class="badge">your call</span>` : null} <span class="badge">${pretty(r.label)}</span> <b class="small">${r.company_name}</b>${r.isTest ? html` <span class="badge">Test</span>` : null}</span><span class="small muted">${r.confidence} confidence · ${r.by}</span></div>
      <blockquote>“${r.quote || r.body}”</blockquote>
      <div class="small"><b>Why:</b> ${r.reason}</div>
      <div class="small muted"><b>Did:</b> ${r.needsHuman && !r.handled ? "Waiting for your review" : r.action}</div>
      ${r.v === "needs_human" && !r.handled ? html`<${ReviewButtons} id=${r.id} reload=${reload} />` : null}
    </div>`)}`;
}

function Live() {
  const [v, reload] = useData("/api/live", [], 4000);
  useInboxFetch(reload);
  const [openDraft, setOpenDraft] = useState(null);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  if (!v) return html`<${Empty}>Loading…<//>`;
  const c = v.counters, dz = v.disagreement;
  const fit = v.icp.filter((x) => x.decision === "icp_fit").length;
  const age = Math.max(0, Math.round((Date.now() - Date.parse(v.at)) / 1000));
  return html`
    <div class="top"><div><h1>Live</h1><div class="sub">Everything the agents are doing, on one screen. All emails go only to <span class="mono">${v.deliverTo}</span> (demo).</div></div>
      <div class="live-pill" role="status"><span class="dot"></span>Live · updated ${age < 2 ? "just now" : `${age}s ago`}</div></div>
    <div class="live-grid">
      <${LivePanel} n="1" title="ICP-fit companies" cls="span2" sub=${`${fit} ICP fit · ${v.icp.length - fit} awaiting your review · reasons, sources and contact`}>
        ${!v.icp.length && html`<${Empty}>No qualified companies yet. Click Scan for companies on Today.<//>`}
        <div class="icp-cards">${v.icp.map((co) => html`<div class="icp-card">
          <div class="row" style="justify-content:space-between;gap:8px"><a href=${`#/company/${co.id}`}><b>${co.name}</b></a>
            <span class=${"badge " + (co.decision === "icp_fit" ? "ok" : "warn")}>${co.decision === "icp_fit" ? "ICP fit" : "Needs review"} · ${Math.round(co.score ?? 0)}</span></div>
          <div class="small muted">${co.domain}${co.funding ? ` · ${co.funding}` : ""}</div>
          <ul class="reasons">${co.reasons.map((e) => html`<li><span class="small"><b>${SIGNAL[e.signal] || pretty(e.signal)}:</b> “${e.quote}”</span>
            <span class="small muted"> · ${e.url ? html`<a href=${e.url} target="_blank" rel="noopener">${pretty(e.source_type)}</a>` : pretty(e.source_type)}${e.verification === "verified" ? " · verified" : ""}</span></li>`)}</ul>
          <div class="icp-contact small">${co.contact
            ? html`<span>${co.contact.full_name} · ${co.contact.title || ""} · <span class="mono">${co.contact.email || "no email"}</span></span> <span class="badge warn">Demo only</span>`
            : html`<span class="muted">No contact yet${co.decision === "icp_fit" ? " (none with a work email found)" : ": found once you qualify it"}</span>`}</div>
        </div>`)}</div>
      <//>
      <${LivePanel} n="2" title="Review and send" sub="You check, edit and click Send">
        ${!v.review.length && html`<${Empty}>Nothing waiting for you.<//>`}
        <div class="ld-list">${v.review.map((d) => html`<${LiveDraft} key=${d.id} d=${d} open=${openDraft === d.id} onToggle=${() => setOpenDraft(openDraft === d.id ? null : d.id)} onDone=${() => { setOpenDraft(null); reload(); }} />`)}</div>
      <//>
      <${LivePanel} n="3" title="Counters" sub="Emails, replies, meetings, reply time">
        <div class="ctr-grid">
          <div class="ctr"><div class="stat">${c.emailsSent}</div><div class="stat-label">Emails sent</div></div>
          <div class="ctr"><div class="stat">${c.replies}</div><div class="stat-label">Replies${c.replyRate != null ? ` · ${c.replyRate}%` : ""}</div></div>
          <div class="ctr"><div class="stat">${c.meetingsBooked}</div><div class="stat-label">Meetings booked</div></div>
          <div class="ctr"><div class="stat">${hrs(c.medianReplyHours)}</div><div class="stat-label">Median reply time${c.repliesTimed ? ` (${c.repliesTimed})` : ""}</div></div>
        </div>
        <div class="small muted" style="margin-top:8px">${c.awaitingReview} draft${c.awaitingReview === 1 ? "" : "s"} waiting for your review${c.fromTests && (c.fromTests.emailsSent || c.fromTests.replies) ? ` · includes test conversations: ${c.fromTests.emailsSent} sent, ${c.fromTests.replies} replies` : ""}</div>
      <//>
      <${LivePanel} n="4" title="Conversations" sub=${`Your inbox: every conversation (${v.conversations.length}), updating live`} right=${html`<${Btn} sm onClick=${async () => {
        const to = window.prompt("Send the test email to (only this test conversation uses this address):", v.deliverTo);
        if (to === null) return;
        try { const r = await api("/api/inbox/loop-test", { method: "POST", body: { to: to.trim() } }); toast(r.sent ? `Test email sent to ${r.to}. Reply to it as a prospect would.` : "Test email recorded locally (no mail service connected)."); reload(); }
        catch (e) { toast(`Couldn't send the test email: ${e.message}`, true); }
      }}>Send test email<//>`}>
        <${LiveInbox} threads=${v.conversations} reload=${reload} />
      <//>
      <${LivePanel} n="5" title="Agent's reading" sub="Each reply tagged interested, not interested or needs human review, with the reason and the exact words">
        <${LiveReadings} readings=${v.readings} counts=${v.readingCounts || {}} reload=${reload} />
      <//>
      <${LivePanel} n="6" title="Action log" sub="Including when it chose to stay silent">
        <div class="alog">${v.actions.map((l) => html`<div class=${"alog-row " + (l.silent ? "silent" : "") + (l.level === "error" ? " err" : l.level === "warn" ? " warn" : "")}>
          <span class="small muted mono">${ago(l.at)}</span>
          <span class="small"><b>${pretty(l.agent)}</b>${l.company_name ? html` · <a href=${`#/company/${l.company_id}`}>${l.company_name}</a>` : ""}${l.silent ? html` <span class="badge">silent</span>` : ""}<br />${l.message}</span>
        </div>`)}</div>
      <//>
      <${LivePanel} n="7" title="Meetings" sub="Who, when (IST), invite sent">
        ${!v.meetings.length && html`<${Empty}>No meetings yet. Booked 30-minute calls (weekdays, within the HighLevel calendar's 13:30–22:30 IST) appear here.<//>`}
        ${v.meetings.map((m) => html`<div class="mtg">
          <div class="row" style="justify-content:space-between;gap:8px"><b>${m.company_name}${m.isTest ? html` <span class="badge">Test</span>` : null}</b><span class=${"badge " + (m.status === "booked" ? "ok" : "")}>${pretty(m.status)}</span></div>
          <div class="small">${m.contact_name || "Unknown"} ${m.contact_email ? html`<span class="muted mono">(${m.contact_email})</span>` : ""}</div>
          <div class="small">${m.whenIst || (m.offeredIst.length ? `Offered: ${m.offeredIst.join(" · ")}` : "No time yet")}</div>
          <div class="small ${m.inviteSent || /booking link/.test(m.notes || "") ? "" : "muted"}">${/booking link/.test(m.notes || "") ? "✓ Booked by the prospect on the HighLevel booking page" : m.inviteSent ? `✓ Invite sent (to ${m.deliveredTo})` : "Invite not sent yet"}</div>
        </div>`)}
      <//>
      <${LivePanel} n="8" title="Disagreement score" sub="How much the draft differs from your version">
        <div class="row" style="align-items:baseline;gap:10px"><div class="stat">${dz.score == null ? "—" : `${dz.score}%`}</div>
          <div class="small muted">${dz.n ? `across ${dz.n} reviewed draft${dz.n === 1 ? "" : "s"}${dz.n < 5 ? " (reliable after 5)" : ""}` : "no drafts reviewed yet"}</div></div>
        <div class="small muted" style="margin:4px 0 8px">0% = sent exactly as written · % of words you changed · 100% = rejected</div>
        ${dz.n ? html`<div class="small">${dz.sentAsWritten} as written · ${dz.edited} edited · ${dz.rejected} rejected</div>` : null}
        ${dz.recent.map((r) => html`<div class="dz-row"><span class="small">${r.company_name} · ${kindLabel(r)}</span><span class="dz-bar"><span style=${`width:${r.score}%`}></span></span><span class="small mono">${r.score}%</span></div>`)}
        ${v.review.length ? html`<div class="small muted" style="margin-top:8px">Waiting for review: ${v.review.map((d) => `${d.company_name} ${d.changedPct}%`).join(" · ")}</div>` : null}
      <//>
    </div>
    <p class="small muted" style="margin-top:14px">Everything updates on its own every few seconds. No refresh button.</p>`;
}

function Today({ overview, reload }) {
  const [days, setDays] = useState(14);
  const [metric, setMetric] = useState("discovered");
  const [showTable, setShowTable] = useState(false);
  const [dash] = useData(`/api/dashboard?days=${days}`, [days], 15000);
  const o = overview;
  if (!o || !dash) return html`<${Empty}>Loading…<//>`;
  const S = dash.series;
  const lastRun = o.runs?.[0];
  const kpi = (key, label) => html`<div class="card kpi">
    <div class="stat-label">${label}</div>
    <div class="stat">${S[key].total}</div>
    <div class="spark-row"><${Spark} values=${S[key].points.map((p) => p.n)} /><${Delta} s=${S[key]} /></div>
  </div>`;
  const s = S[metric];
  return html`
    <div class="top">
      <div><h1>Today</h1><div class="sub">Last ${days} days · last run ${lastRun ? `#${lastRun.id} ${ago(lastRun.started_at)} (${lastRun.status})` : "never"} · scans run only when you click Scan for companies</div></div>
      <${StartRun} onDone=${reload} />
    </div>
    <div class="dash">
      <div class="grid">
        <div class="kpis">
          <div class="card dark kpi hero">
            <div class="pad"><div class="stat-label">Companies discovered</div>
              <div class="row" style="align-items:baseline;gap:10px"><div class="stat">${S.discovered.total}</div><${Delta} s=${S.discovered} /></div>
              <div class="small muted">${S.candidates.total} candidates screened</div></div>
            <${HeroArea} s=${S.discovered} />
          </div>
          ${kpi("qualified", "ICP qualified")}
          ${kpi("sent", "Emails sent")}
          ${kpi("booked", "Meetings booked")}
        </div>

        <div class="card">
          <div class="card-head">
            <h2>Pipeline activity</h2>
            <div class="row">
              <div class="seg" role="tablist" aria-label="Metric">${METRICS.map(([k, l]) => html`<button role="tab" aria-selected=${metric === k} class=${metric === k ? "on" : ""} onClick=${() => setMetric(k)}>${l}</button>`)}</div>
              <select style="width:auto;border-radius:12px" value=${days} onChange=${(e) => setDays(Number(e.target.value))} aria-label="Date range">
                ${[7, 14, 30, 90].map((d) => html`<option value=${d}>Last ${d} days</option>`)}
              </select>
              <button class="btn sm" onClick=${() => setShowTable(!showTable)} aria-pressed=${showTable}>${I(showTable ? ICON.chart : ICON.table)}${showTable ? "Chart" : "Table"}</button>
              <a class="btn primary sm" href=${`/api/export/activity.csv?days=${days}`} download>${I(ICON.download)} Download CSV</a>
            </div>
          </div>
          <div class="small muted" style="margin:-4px 0 8px"><b style="color:var(--ink)">${s.total}</b> ${s.label.toLowerCase()} in the last ${days} days <${Delta} s=${s} /></div>
          ${showTable
            ? html`<div class="table-wrap" style="max-height:250px"><table><thead><tr><th>Date (IST)</th>${METRICS.map(([k, l]) => html`<th style="text-align:right">${l}</th>`)}</tr></thead>
                <tbody>${[...s.points].reverse().map((p, i, arr) => html`<tr><td>${dayLabel(p.d)}</td>${METRICS.map(([k]) => html`<td style="text-align:right">${S[k].points[arr.length - 1 - i].n}</td>`)}</tr>`)}</tbody></table></div>`
            : html`<${ActivityChart} s=${s} key=${metric + days} />`}
        </div>

        <div class="card">
          <div class="top-tiles">
            <div style="align-self:center"><h2 style="margin-bottom:6px">Top this period</h2><p class="muted">What fed the pipeline over the last <b style="color:var(--ink)">${days} days</b>.</p></div>
            ${dash.tops.map((t) => html`<div class="tile">
              <span class="ic">${I(ICON[{ source: "news", signal: "shield", role: "user" }[t.key]])}</span>
              <div><div class="t">${t.title}</div><div class="s">${t.sub}</div></div>
              <div class="v">${t.value} <small>/ ${t.unit}</small></div>
            </div>`)}
          </div>
        </div>

        <div class="grid g3">
          <div class="card flush">
            <div class="card-head"><h2 class="lane-title"><span class="dot" style="background:var(--bad)"></span>Needs you</h2></div>
            <div class="list">
              ${o.escalations.map((m) => html`<div class="item click" tabindex="0" onClick=${() => go(`#/inbox`)}><div><span class="badge bad">reply · ${m.intent}</span> <b>${m.name}</b></div><div class="small muted">${m.recommended_action}</div></div>`)}
              ${o.review.map((r) => html`<div class="item click" tabindex="0" onClick=${() => go(`#/company/${r.id}`)}><div><span class="badge bad">review</span> <b>${r.name}</b></div><div class="small muted">${(r.reason || "").slice(0, 140)}</div></div>`)}
              ${o.unavailable.map((r) => html`<div class="item click" tabindex="0" onClick=${() => go(`#/company/${r.id}`)}><div><span class="badge warn">no email</span> <b>${r.name}</b></div><div class="small muted">Contact needs manual research</div></div>`)}
              ${o.failed.map((t) => html`<div class="item click" tabindex="0" onClick=${() => go(`#/agents`)}><div><span class="badge bad">failed</span> <b>${t.agent}</b></div><div class="small muted">${(t.error || "").slice(0, 140)}</div></div>`)}
              ${!o.escalations.length && !o.review.length && !o.unavailable.length && !o.failed.length && html`<${Empty}>Nothing needs you right now.<//>`}
            </div>
          </div>
          <div class="card flush">
            <div class="card-head"><h2 class="lane-title"><span class="dot" style="background:var(--accent)"></span>Awaiting approval</h2></div>
            <div class="list">
              ${o.pendingDrafts.map((d) => html`<div class="item click" tabindex="0" onClick=${() => go(`#/outreach/${d.id}`)}><div><span class="badge violet">${kindLabel(d)}</span> <b>${d.name}</b></div><div class="small muted">${d.subject}</div></div>`)}
              ${!o.pendingDrafts.length && html`<${Empty}>No drafts waiting. Nothing is sent without your approval.<//>`}
            </div>
          </div>
          <div class="card flush">
            <div class="card-head"><h2 class="lane-title"><span class="dot" style="background:var(--ok)"></span>Done automatically</h2></div>
            <div class="list" style="max-height:340px;overflow:auto">
              ${o.active.length ? html`<div class="item small"><b>Working now:</b> ${o.active.map((a) => `${a.agent} (${a.n} ${a.status})`).join(", ")}</div>` : null}
              ${o.automated.slice(0, 10).map((l) => html`<div class="item small"><span class="muted">${ago(l.at)} · ${l.agent}</span><div>${l.message}</div></div>`)}
              ${!o.automated.length && !o.active.length && html`<${Empty}>No agent activity yet.<//>`}
            </div>
          </div>
        </div>

        <div class="card flush">
          <div class="card-head"><h2>Daily record: ICP-fit companies (last 24h)</h2><div class="row"><a class="btn sm" href="/api/export/companies.csv" download>${I(ICON.download)} All prospects CSV</a><a href="#/prospects">All prospects →</a></div></div>
          ${o.today.length ? html`<div class="table-wrap"><table>
            <thead><tr><th>Company</th><th>Point of contact</th><th>Email</th><th>Why it fits</th><th>Status</th></tr></thead>
            <tbody>${o.today.map((r) => html`<tr class="click" tabindex="0" onClick=${() => go(`#/company/${r.id}`)}>
              <td><b>${r.name}</b><div class="small muted">${r.domain} · ${r.funding_stage || "stage ?"} · ${outOf(r.icp_score)}</div></td>
              <td>${r.full_name ? html`${r.full_name}<div class="small muted">${r.title}</div>` : html`<span class="muted">—</span>`}</td>
              <td>${r.email ? html`<span class="mono">${r.email}</span><div><${Verif} v=${r.verification_status} /></div>` : html`<span class="muted">not found</span>`}</td>
              <td class="small" style="max-width:520px">${(r.icp_summary || "").slice(0, 300)}${(r.icp_summary || "").length > 300 ? "…" : ""}</td>
              <td><${Status} s=${r.status} /></td></tr>`)}</tbody></table></div>` : html`<${Empty}>No ICP-fit companies in the last 24 hours. Run discovery or add websites.<//>`}
        </div>
      </div>

      <div class="grid">
        <div class="card">
          <div class="card-head"><h2>ICP signal strength</h2><span class="more" title="Average Stage 2 points per signal">•••</span></div>
          ${dash.scoredCount ? html`<${SignalRadar} signals=${dash.signals} n=${dash.scoredCount} /><p class="small muted" style="text-align:center;margin-top:4px">Average share of each signal’s points across ${dash.scoredCount} scored ${dash.scoredCount === 1 ? "company" : "companies"}</p>` : html`<${Empty}>Appears once companies have been researched.<//>`}
        </div>
        <div class="card">
          <div class="card-head"><h2>Statistics</h2><span class="more">•••</span></div>
          ${dash.stats.map((st) => html`<div class="gauge-card" title=${st.note}>
            <div><b>${st.label}</b><div class="small muted">${st.whole ? `${st.part} of ${st.whole}` : "No data yet"}</div></div>
            <${Gauge} pct=${st.pct} />
            <div class="big">${st.part}</div>
          </div>`)}
          <div class="gauge-card">
            <div><b>Replies received</b><div><${Delta} s=${S.replies} /></div></div>
            <${Spark} values=${S.replies.points.map((p) => p.n)} style="width:80px;height:40px" />
            <div class="big">${S.replies.total}</div>
          </div>
        </div>
        <div class="card"><h2>Upcoming intro calls</h2>
          ${o.meetings.length ? o.meetings.map((m) => html`<div class="row" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--line-2)"><b>${m.name}</b><span class="muted small">${m.when}</span></div>`) : html`<div class="muted">None booked yet.</div>`}
        </div>
        <div class="card"><h2>Integrations</h2>
          ${Object.entries(o.integrations).map(([k, v]) => html`<div class="row small" style="padding:3px 0;flex-wrap:nowrap;align-items:flex-start"><span class=${"badge " + (v.configured ? "ok" : "")}>${v.configured ? "on" : v.mode || "off"}</span><span><b>${k}</b> <span class="muted">${v.note}</span></span></div>`)}
        </div>
      </div>
    </div>`;
}

// ---------------- Discovery ----------------
function Discovery({ runId }) {
  const [runs, reloadRuns] = useData("/api/runs", [], 5000);
  const [run, reloadRun] = useData(runId ? `/api/runs/${runId}` : null, [runId], 4000);
  const [filter, setFilter] = useState("all");
  return html`
    <div class="top"><div><h1>Discovery</h1><div class="sub">TechCrunch · Dealroom · Google News RSS → Stage 1 (Series A–C, B2B software/SaaS) → 10 unique companies</div></div><${StartRun} onDone=${reloadRuns} /></div>
    <div class="split">
      <div class="card flush"><div class="list">
        ${(runs || []).map((r) => html`<div tabindex="0" class=${"item click " + (String(r.id) === runId ? "sel" : "")} onClick=${() => go(`#/discovery/${r.id}`)}>
          <div class="row" style="justify-content:space-between"><b>Run #${r.id} · ${r.type}</b><span class=${"badge " + (r.status === "succeeded" ? "ok" : r.status === "running" ? "info" : "warn")}>${r.status}</span></div>
          <div class="small muted">${r.trigger} · ${fmt(r.started_at)}${r.summary?.shortlisted != null ? ` · ${r.summary.shortlisted} shortlisted` : ""}</div></div>`)}
        ${runs && !runs.length && html`<${Empty}>No runs yet.<//>`}
      </div></div>
      <div>${run ? html`<${RunDetail} run=${run} reload=${reloadRun} filter=${filter} setFilter=${setFilter} />` : html`<div class="card"><${Empty}>Select a run to see every candidate and why it was kept or dropped.<//></div>`}</div>
    </div>`;
}

function RunDetail({ run, reload, filter, setFilter }) {
  const s = run.summary || {};
  const counts = run.candidates.reduce((m, c) => ((m[c.decision] = (m[c.decision] || 0) + 1), m), {});
  const shown = run.candidates.filter((c) => filter === "all" || c.decision === filter);
  return html`<div class="grid">
    <div class="card">
      <div class="card-head"><h2>Run #${run.id} (${run.type}, ${run.trigger})</h2><span class="muted small">${fmt(run.started_at)} → ${run.finished_at ? fmt(run.finished_at) : "running"}</span></div>
      ${s.sourceStats && html`<div class="grid g3 small">
        ${Object.entries(s.sourceStats).map(([k, v]) => html`<div><b>${k}</b><div class="muted">${v.skipped ? `skipped: ${v.skipped}` : `${v.items} items${v.errors ? `, ${v.errors} errors` : ""}`}</div></div>`)}
      </div>`}
      <p class="small" style="margin-top:10px">${s.items != null ? `${s.items} news items → ${s.mentions} funding mentions → ${s.unique} unique companies → ${s.stagePassed} at Series A–C → ${s.shortlisted} shortlisted.` : s.submitted != null ? `${s.submitted} websites submitted → ${s.shortlisted} passed Stage 1.` : ""}</p>
      ${s.errors?.length ? html`<details><summary>${s.errors.length} source errors</summary><pre class="small mono">${s.errors.join("\n")}</pre></details>` : null}
    </div>
    <div class="card flush">
      <div class="card-head"><div class="chips">${["all", "shortlisted", "over_limit", "already_tracked", "rejected", "duplicate"].map((k) => html`<button type="button" class=${"chip " + (filter === k ? "on" : "")} aria-pressed=${filter === k} onClick=${() => setFilter(k)}>${k.replace("_", " ")} ${k === "all" ? run.candidates.length : counts[k] || 0}</button>`)}</div></div>
      <div class="table-wrap"><table><thead><tr><th>Company</th><th>Stage</th><th>B2B SaaS</th><th>Decision</th><th>Sources</th><th></th></tr></thead><tbody>
      ${shown.map((c) => html`<tr>
        <td><b>${c.company_id ? html`<a href=${`#/company/${c.company_id}`}>${c.name}</a>` : c.name}</b><div class="small muted">${c.domain || "no website"}${c.stage1?.domain_resolution ? ` · ${c.stage1.domain_resolution}` : ""}</div></td>
        <td>${c.stage1?.stage ? html`<span class=${"badge " + (c.stage1.stage.pass ? "ok" : "bad")}>${c.funding_stage || "unknown"}</span>` : "—"}${c.funding_amount ? html`<div class="small muted">${c.funding_amount}</div>` : null}</td>
        <td>${c.stage1?.category ? html`<span class=${"badge " + (c.stage1.category.pass ? "ok" : "bad")}>${c.stage1.category.pass ? "yes" : "no"}</span><div class="small muted">${(c.stage1.category.positives || []).slice(0, 4).join(", ")}</div>` : "—"}</td>
        <td><span class=${"badge " + ({ shortlisted: "ok", rejected: "bad", over_limit: "warn", already_tracked: "info" }[c.decision] || "")}>${c.decision.replace("_", " ")}</span><div class="small" style="max-width:360px">${c.decision_reason}</div></td>
        <td class="small">${c.sources.slice(0, 3).map((x) => html`<div><a href=${x.url} target="_blank" rel="noopener">${x.source}</a>: ${(x.title || "").slice(0, 70)}</div>`)}${c.sources.length > 3 ? html`<div class="muted">+${c.sources.length - 3} more</div>` : null}</td>
        <td>${!c.company_id && c.decision !== "duplicate" ? html`<${Btn} sm onClick=${async () => {
          const domain = c.domain || prompt(`Website for ${c.name}?`);
          if (!domain) return;
          await api(`/api/candidates/${c.id}/promote`, { method: "POST", body: { domain } });
          toast(`${c.name} promoted; research started`);
          reload();
        }}>Promote</${Btn}>` : null}</td></tr>`)}
      </tbody></table></div>
    </div>
    <div class="card"><h2>Agent log</h2>${run.logs.map((l) => html`<div class="small"><span class="muted">${fmt(l.at)} · ${l.agent}</span> ${l.message}</div>`)}</div>
  </div>`;
}

// ---------------- ICP Scanner ----------------
const VERDICT = { icp_fit: ["ok", "ICP fit"], needs_review: ["warn", "Review"], not_fit: ["", "Not a fit"] };
const Verdict = ({ v }) => (v ? html`<span class=${"badge " + VERDICT[v][0]}>${VERDICT[v][1]}</span>` : null);
const MARK = { pass: "✓", fail: "✕", unknown: "?" };
const SERIES_NAME = { pre_seed: "Pre-seed", seed: "Seed", pre_series_a: "Pre-Series A", series_a: "Series A", pre_series_b: "Pre-Series B", series_b: "Series B", pre_series_c: "Pre-Series C", "series_c+": "Series C+" };
const HEADCOUNTS = ["1-10", "11-50", "51-200", "201-500", "501-1000", "1001-5000", "5001-10000", "10001+"];
const money = (n) => (n == null ? null : n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `$${Math.round(n / 1e6)}M` : `$${Math.round(n / 1e3)}K`);

const CheckCell = ({ c }) => (c ? html`<span class=${"check " + c.status} title=${c.detail}><b aria-hidden="true">${MARK[c.status]}</b>${c.value || (c.status === "unknown" ? "unknown" : c.status === "pass" ? "yes" : "no")}</span>` : html`<span class="muted">—</span>`);

function SignalBars({ s2 }) {
  if (!s2) return html`<span class="muted">—</span>`;
  return html`<div class="sigbars" role="img" aria-label=${s2.scores.map((sc) => `${sigName(sc)} ${sc.points} of ${sigMax(sc)}`).join(", ")}>${s2.scores.map((sc) => html`<div title=${`${sigName(sc)}: ${sc.points}/${sigMax(sc)}${sc.basis ? ` · ${sc.basis}` : ""}`}><span class="col"><i style=${`height:${(sc.points / sigMax(sc)) * 100}%`}></i></span><em>${SIG_SHORT[sc.signal] || sigName(sc)[0]}</em></div>`)}</div>`;
}

function HunterFilters({ sc, onSaved }) {
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState(null);
  useEffect(() => setF(JSON.parse(JSON.stringify(sc.hunter))), [sc]);
  if (!f) return null;
  const set = (k, v) => setF({ ...f, [k]: v });
  const toggle = (k, v) => set(k, f[k].includes(v) ? f[k].filter((x) => x !== v) : [...f[k], v]);
  const list = (v) => v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  if (!edit) return html`<div class="filters">
    <div><span>Industries</span>${f.industries.map((x) => html`<i>${x}</i>`)}</div>
    <div><span>Headcount</span>${f.headcount.map((x) => html`<i>${x}</i>`)}</div>
    <div><span>Keywords</span>${f.keywords.map((x) => html`<i>${x}</i>`)}<small>match ${f.keywordsMatch}</small></div>
    <div><span>Funding</span>${f.fundingSeries.map((x) => html`<i>${SERIES_NAME[x] || x}</i>`)}<small>${f.fundedWithinDays ? `last ${f.fundedWithinDays} days · ` : ""}paid Hunter plans</small></div>
    <div><span>Location</span>${f.countries.length ? f.countries.map((x) => html`<i>${x}</i>`) : html`<small>anywhere</small>`}</div>
    <button class="linkbtn" onClick=${() => setEdit(true)}>Edit filters</button>
  </div>`;
  return html`<div class="filters-edit">
    <label>Industries (Hunter names, one per line)</label><textarea rows="4" value=${f.industries.join("\n")} onInput=${(e) => set("industries", list(e.target.value))}></textarea>
    <label>Headcount</label><div class="chips">${HEADCOUNTS.map((x) => html`<button class=${"chip " + (f.headcount.includes(x) ? "on" : "")} onClick=${() => toggle("headcount", x)}>${x}</button>`)}</div>
    <div class="grid g2"><div><label>Keywords (comma separated)</label><input value=${f.keywords.join(", ")} onInput=${(e) => set("keywords", list(e.target.value))} /></div>
      <div><label>Keywords must match</label><select value=${f.keywordsMatch} onChange=${(e) => set("keywordsMatch", e.target.value)}><option value="any">any keyword</option><option value="all">all keywords</option></select></div></div>
    <label>Funding series (paid Hunter plans)</label><div class="chips">${Object.entries(SERIES_NAME).map(([k, v]) => html`<button class=${"chip " + (f.fundingSeries.includes(k) ? "on" : "")} onClick=${() => toggle("fundingSeries", k)}>${v}</button>`)}</div>
    <div class="grid g2"><div><label>Funded within (days, 0 = any time)</label><input type="number" value=${f.fundedWithinDays} onInput=${(e) => set("fundedWithinDays", Number(e.target.value))} /></div>
      <div><label>HQ countries (ISO codes, empty = anywhere)</label><input placeholder="US, GB, IN" value=${f.countries.join(", ")} onInput=${(e) => set("countries", list(e.target.value).map((x) => x.toUpperCase()))} /></div></div>
    <label class="check-label"><input type="checkbox" checked=${f.excludeTracked} onChange=${(e) => set("excludeTracked", e.target.checked)} />Skip companies already in the database</label>
    <div class="row" style="gap:8px;margin-top:10px"><${Btn} kind="accent" sm onClick=${async () => { await api("/api/settings", { method: "PUT", body: { scanner: { hunter: f } } }); toast("Hunter filters saved"); setEdit(false); onSaved(); }}>Save filters<//><${Btn} sm onClick=${() => { setF(JSON.parse(JSON.stringify(sc.hunter))); setEdit(false); }}>Cancel<//></div>
  </div>`;
}

function Scanner({ runId }) {
  const [d, reload] = useData("/api/scans", [], 5000);
  const [acct] = useData("/api/hunter/account");
  const [scan, reloadScan] = useData(runId ? `/api/scans/${runId}` : null, [runId], 3000);
  const [urls, setUrls] = useState("");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(10);
  if (!d) return html`<${Empty}>Loading…<//>`;
  const on = d.hunter.configured;
  const cr = acct?.credits || acct?.searches;
  const enrichCost = d.scanner.useHunterEnrichment ? Math.round(limit * 0.2 * 10) / 10 : 0;
  return html`
    <div class="top"><div><h1>ICP Scanner</h1><div class="sub">Find companies in Hunter.io's database, scrape what they publish, and check each one against the ICP with evidence.</div></div>
      <span class=${"pill " + (on ? "" : "off")}>${I(ICON.shield)}${on ? (cr ? html`Hunter · <b>${cr.remaining}</b> of ${cr.available} credits left` : acct?.error ? `Hunter: ${acct.error}` : "Hunter connected") : "Hunter not connected"}</span></div>
    <div class="grid scan-inputs">
      <div class="card dark hunter-card">
        <div class="card-head"><h2>Search Hunter for ICP companies</h2><span class="badge">Discover · free</span></div>
        <${HunterFilters} sc=${d.scanner} onSaved=${reload} />
        <div class="row hunter-go">
          <input placeholder="Optional: describe the companies, e.g. “B2B SaaS selling to banks in Europe”" value=${query} onInput=${(e) => setQuery(e.target.value)} disabled=${!on} />
          <select value=${limit} onChange=${(e) => setLimit(Number(e.target.value))} disabled=${!on} aria-label="Companies to scan">${[5, 10, 25].map((n) => html`<option value=${n}>${n} companies</option>`)}</select>
          <${Btn} kind="accent" disabled=${!on} onClick=${async () => { const r = await api("/api/scans/hunter", { method: "POST", body: { query, limit } }); toast(`Scan #${r.runId} started`); reload(); go(`#/scanner/${r.runId}`); }}>${I(ICON.search)}Search & scan<//>
        </div>
        <div class="small muted">${on ? `Searching is free. Firmographics for each company cost 0.2 Hunter credit${enrichCost ? ` (about ${enrichCost} for ${limit})` : " (turned off in Settings)"}. No emails are looked up here.` : "Add HUNTER_API_KEY to the .env file and restart the server to search Hunter's company database. Website scanning works without it."}</div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Scan websites</h2></div>
        <p class="small muted" style="margin-top:0">Paste company websites to check them against the ICP. Nothing is added to the pipeline until you choose to.</p>
        <textarea rows="5" placeholder=${"acme.com\nhttps://example.io"} value=${urls} onInput=${(e) => setUrls(e.target.value)}></textarea>
        <div class="row" style="justify-content:flex-end;margin-top:10px"><${Btn} kind="primary" disabled=${!urls.trim()} onClick=${async () => { const r = await api("/api/scans/manual", { method: "POST", body: { urls } }); setUrls(""); toast(`Scan #${r.runId} started`); reload(); go(`#/scanner/${r.runId}`); }}>Scan websites<//></div>
      </div>
    </div>
    <div class="split" style="margin-top:18px">
      <div class="card flush"><div class="list">
        ${d.runs.map((r) => html`<div tabindex="0" class=${"item click " + (String(r.id) === runId ? "sel" : "")} onClick=${() => go(`#/scanner/${r.id}`)}>
          <div class="row" style="justify-content:space-between"><b>Scan #${r.id} · ${r.input?.source === "hunter" ? "Hunter search" : "websites"}</b><span class=${"badge " + (r.status === "succeeded" ? "ok" : r.status === "running" ? "info" : "warn")}>${r.status === "running" ? "scanning" : r.status}</span></div>
          <div class="small muted">${fmt(r.started_at)} · ${r.counts.n || 0} companies${r.counts.fit ? ` · ${r.counts.fit} fit` : ""}${r.counts.review ? ` · ${r.counts.review} review` : ""}</div></div>`)}
        ${!d.runs.length && html`<${Empty}>No scans yet.<//>`}
      </div></div>
      <div>${scan ? html`<${ScanDetail} scan=${scan} reload=${reloadScan} />` : html`<div class="card"><${Empty}>Run a Hunter search or paste websites. Each company gets a verdict with the checks and quotes behind it.<//></div>`}</div>
    </div>`;
}

function ScanDetail({ scan, reload }) {
  const [open, setOpen] = useState(null);
  const rows = scan.rows;
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const pending = rows.filter((r) => r.status === "queued" || r.status === "scanning").length;
  const s = scan.summary || {};
  return html`<div class="card">
    <div class="card-head"><div><h2>Scan #${scan.id}</h2><div class="small muted">${scan.input?.source === "hunter" ? "Hunter.io Discover" : "Pasted websites"} · ${fmt(scan.started_at)}</div></div>
      <a class="btn sm" href=${`/api/export/scans/${scan.id}`}>${I(ICON.download)}Download CSV</a></div>
    <div class="scan-stats">
      <div><b>${rows.length}</b><span>companies</span></div>
      <div class="fit"><b>${count("icp_fit")}</b><span>ICP fit</span></div>
      <div class="rev"><b>${count("needs_review")}</b><span>need review</span></div>
      <div><b>${count("not_fit")}</b><span>not a fit</span></div>
      ${pending ? html`<div class="pend"><b>${pending}</b><span>scanning…</span></div>` : null}
    </div>
    ${s.source === "hunter" && s.found != null ? html`<p class="small muted">Hunter matched ${s.found.toLocaleString()} companies; scanned the top ${s.queued}${s.skippedTracked ? `, skipped ${s.skippedTracked} already in the database` : ""}.${s.paidFiltersIgnored?.length ? html` <b>Not applied on your Hunter plan: ${s.paidFiltersIgnored.join(", ")}</b>. The scanner checks funding stage itself.` : ""}</p>` : null}
    ${scan.status === "failed" && !rows.length ? html`<p class="small" style="color:var(--bad)">${scan.logs.find((l) => l.level === "error")?.message || s.error || "The scan failed."}</p>` : null}
    <div class="table-wrap"><table class="scan-table">
      <thead><tr><th>Company</th><th>Verdict</th><th>Stage</th><th>B2B</th><th>Headcount</th><th>Signals</th><th></th></tr></thead>
      <tbody>${rows.map((r) => {
        const ck = (k) => r.checks.find((c) => c.key === k);
        const isOpen = open === r.id;
        return html`<tr tabindex="0" class=${"click " + (isOpen ? "sel" : "")} onClick=${() => setOpen(isOpen ? null : r.id)} aria-expanded=${isOpen}>
          <td><b>${r.name || r.domain}</b><div class="small muted">${r.domain}${r.firmographics?.country ? ` · ${r.firmographics.country}` : ""}</div></td>
          <td>${r.status === "done" ? html`<${Verdict} v=${r.verdict} /> <span class="small muted">${outOf(r.score)}</span>` : r.status === "error" ? html`<span class="badge bad">error</span>` : html`<span class="badge info">${r.status}</span>`}</td>
          <td><${CheckCell} c=${ck("funding_stage")} /></td>
          <td><${CheckCell} c=${ck("b2b_software")} /></td>
          <td><${CheckCell} c=${ck("headcount")} /></td>
          <td><${SignalBars} s2=${r.stage2} /></td>
          <td class="actions">${r.company_id ? html`<a class="btn sm" href=${`#/company/${r.company_id}`} onClick=${(e) => e.stopPropagation()}>Open</a>` : r.status === "done" ? html`<${Btn} sm kind=${r.verdict === "icp_fit" ? "primary" : ""} onClick=${async () => { await api(`/api/scans/rows/${r.id}/promote`, { method: "POST" }); toast(`${r.name} added to the pipeline`); reload(); }}>Add to pipeline<//>` : null}</td>
        </tr>
        ${isOpen ? html`<tr class="expand"><td colspan="7"><${ScanRowDetail} r=${r} reload=${reload} /></td></tr>` : null}`;
      })}</tbody>
    </table></div>
    ${!rows.length && scan.status === "running" ? html`<${Empty}>Searching Hunter…<//>` : null}
  </div>`;
}

function ScanRowDetail({ r, reload }) {
  const f = r.firmographics;
  if (r.status === "error") return html`<div class="small"><b>Scan failed:</b> ${r.error} <${Btn} sm onClick=${async () => { await api(`/api/scans/rows/${r.id}/rescan`, { method: "POST" }); reload(); }}>Scan again<//></div>`;
  if (r.status !== "done") return html`<div class="small muted">Reading Hunter, the website, job boards and G2…</div>`;
  return html`<div class="scan-detail">
    <p class="analysis">${r.summary}</p>
    <div class="grid g2">
      <div><h3>ICP checks</h3>${r.checks.map((c) => html`<div class=${"check-line " + c.status}><b aria-label=${c.status}>${MARK[c.status]}</b><div><div><strong>${c.label}</strong>${c.value ? html` · ${c.value}` : ""}</div><div class="small muted">${c.detail}${c.source ? ` Source: ${c.source}.` : ""} ${c.url ? html`<a href=${c.url} target="_blank" rel="noopener">link</a>` : ""}</div></div></div>`)}</div>
      <div><h3>Hunter firmographics</h3>${f ? html`<div class="kv">
          <span>Industry</span><span>${f.industry || "—"}${f.sector ? ` (${f.sector})` : ""}</span>
          <span>Employees</span><span>${f.employeesRange || f.employees || "—"}</span>
          <span>HQ</span><span>${[f.city, f.country].filter(Boolean).join(", ") || "—"}</span>
          <span>Founded</span><span>${f.foundedYear || "—"}</span>
          <span>Type</span><span>${f.companyType || "—"}</span>
          <span>Raised</span><span>${money(f.raised) || "—"}${f.funding?.[0]?.stage ? ` · latest ${f.funding[0].stage}${f.funding[0].date ? ` (${f.funding[0].date})` : ""}` : ""}</span>
          ${r.hunter?.emails ? html`<span>Emails in Hunter</span><span>${r.hunter.emails.personal} personal · ${r.hunter.emails.generic} generic</span>` : null}
          ${f.tech?.length ? html`<span>Tech</span><span class="small">${f.tech.slice(0, 10).join(", ")}</span>` : null}
        </div>` : html`<div class="small muted">${r.sources.find((x) => x.source === "hunter")?.detail || "No Hunter profile."}</div>`}</div>
    </div>
    <h3>Stage 2 signals <span class="small muted">${r.stage2?.total}/${s2Max(r.stage2)}</span></h3>
    ${r.stage2 ? html`<${S2Head} s2=${r.stage2} />` : null}
    <div class=${"grid " + (r.stage2?.model === "course-100" ? "g3" : "g4")}>${(r.stage2?.scores || []).map((sc) => { const ev = sigEvidence(sc, sc.evidence ? null : r.evidence); return html`<div>
      <div class="row" style="justify-content:space-between"><b>${sigName(sc)}</b><span class=${"badge " + ({ strong: "ok", moderate: "info", weak: "", none: "bad" }[sc.level])}>${sc.points}/${sigMax(sc)}</span></div>
      <div class="bar" style="margin:6px 0"><i style=${`width:${(sc.points / sigMax(sc)) * 100}%`}></i></div>
      ${sc.basis ? html`<div class="small muted">${sc.basis}</div>` : null}
      ${ev.slice(0, 2).map((e) => html`<${Evidence} e=${e} />`)}
      ${ev.length > 2 ? html`<details><summary>${ev.length - 2} more</summary>${ev.slice(2).map((e) => html`<${Evidence} e=${e} />`)}</details>` : null}
    </div>`; })}</div>
    <details style="margin-top:10px"><summary>Sources checked (${r.sources.length})</summary>
      <table><tbody>${r.sources.map((k) => html`<tr><td style="width:120px"><b>${k.source}</b></td><td><span class=${"badge " + ({ ok: "ok", blocked: "bad", error: "bad", robots: "warn" }[k.status] || "")}>${k.status}</span></td><td class="small">${k.url ? html`<a href=${k.url} target="_blank" rel="noopener">${k.detail || k.url}</a>` : k.detail}</td></tr>`)}</tbody></table>
    </details>
    <div class="row" style="gap:8px;margin-top:12px"><${Btn} sm onClick=${async () => { await api(`/api/scans/rows/${r.id}/rescan`, { method: "POST" }); toast("Scanning again"); reload(); }}>Scan again<//></div>
  </div>`;
}

// ---------------- Prospects ----------------
function Prospects() {
  const [status, setStatus] = useState("");
  const [q, setQ] = useState(hashQuery().get("q") || "");
  const [rows] = useData(`/api/companies?status=${status}&q=${encodeURIComponent(q)}`, [status, q], 8000);
  return html`
    <div class="top"><div><h1>Prospects</h1><div class="sub">Central company database: every company, its evidence, contact and status</div></div><input style="max-width:260px" placeholder="Search name or domain" value=${q} onInput=${(e) => setQ(e.target.value)} /></div>
    <div class="chips" style="margin-bottom:12px"><button type="button" class=${"chip " + (!status ? "on" : "")} aria-pressed=${!status} onClick=${() => setStatus("")}>All</button>${Object.entries(STATUSES).map(([k, v]) => html`<button type="button" class=${"chip " + (status === k ? "on" : "")} aria-pressed=${status === k} onClick=${() => setStatus(k)}>${v}</button>`)}</div>
    <div class="card flush"><div class="table-wrap"><table>
      <thead><tr><th>Company</th><th>Stage</th><th>ICP</th><th>Point of contact</th><th>Email</th><th>Status</th><th>Updated</th></tr></thead>
      <tbody>${(rows || []).map((r) => html`<tr class="click" tabindex="0" onClick=${() => go(`#/company/${r.id}`)}>
        <td><b>${r.name}</b><div class="small muted">${r.domain}${r.origin === "manual" ? " · added by you" : ""}</div></td>
        <td class="nowrap">${r.funding_stage || "—"}</td>
        <td>${r.icp_decision ? html`<span class=${"badge " + ({ icp_fit: "ok", needs_review: "warn", not_fit: "" }[r.icp_decision])}>${r.icp_decision.replace("_", " ")} · ${r.icp_score}</span>` : "—"}<div class="small muted">${r.evidence_count} evidence</div></td>
        <td>${r.contact_name ? html`${r.contact_name}<div class="small muted">${r.contact_title}</div>` : "—"}</td>
        <td>${r.contact_email ? html`<span class="mono">${r.contact_email}</span>` : "—"}</td>
        <td><${Status} s=${r.status} /></td>
        <td class="small muted">${ago(r.updated_at)}</td></tr>`)}</tbody></table>
      ${rows && !rows.length && html`<${Empty}>No companies match.<//>`}
    </div></div>`;
}

// ---------------- Company ----------------
const SIG_LABEL = {
  enterprise_pressure: "Enterprise buyer pressure", compliance_intent: "Active compliance intent", growth_momentum: "Growth momentum",
  certification_gap: "Certification gap", security_buyers: "Security-sensitive buyers", cloud_native: "Cloud-native stack",
  security: "Security", compliance: "Compliance", enterprise: "Enterprise", hiring: "Hiring", cloud: "Cloud",
};
const SIG_SHORT = { enterprise_pressure: "Ent", compliance_intent: "Cmp", growth_momentum: "Gro", certification_gap: "Gap", security_buyers: "Sec", cloud_native: "Cld" };
const sigMax = (sc) => sc.weight ?? 3;
const sigName = (sc) => sc.label || SIG_LABEL[sc.signal] || sc.signal;
/** Scores from the course rubric are out of 100; older ones were out of 12. */
const outOf = (n) => (n == null ? "—" : `${n}/${n > 12 ? 100 : 12}`);
const s2Max = (s2) => (s2?.model === "course-100" ? 100 : 12);
/** Evidence behind one signal: inline on scan results, by id for stored companies. */
const sigEvidence = (sc, all) => (sc.evidence_ids?.length && all ? all.filter((e) => sc.evidence_ids.includes(e.id)) : sc.evidence || (all || []).filter((e) => e.signal === sc.signal));
function S2Head({ s2 }) {
  return html`${s2.certified ? html`<div class="small" style="margin:6px 0;color:var(--bad)">Already ${s2.certified.cert} certified: “${s2.certified.quote}”</div>` : null}`;
}

function Evidence({ e }) {
  return html`<div class=${"ev " + e.strength}>
    <q>${e.quote}</q>
    <div class="meta">${e.reason}</div>
    <div class="meta"><span class=${"badge " + (e.verification === "verified" ? "ok" : "warn")}>${e.verification}</span> <span class="badge">${e.strength}</span> <span class="badge">${e.extracted_by === "llm" ? "model" : "rules"}</span> ${e.url ? html`<a href=${e.url} target="_blank" rel="noopener">${e.source_type}: ${host(e.url)}${path(e.url) !== "/" ? path(e.url) : ""}</a>` : e.source_type}</div>
  </div>`;
}

function Company({ id }) {
  const [d, reload] = useData(`/api/companies/${id}`, [id], 6000);
  const [contactForm, setContactForm] = useState(null);
  const [siteForm, setSiteForm] = useState(null);
  if (!d) return html`<${Empty}>Loading…<//>`;
  const { company: c, primary } = d;
  const s2 = c.stage2;
  const s1 = d.candidate?.stage1 || c.stage1;
  const act = async (action, extra = {}) => { await api(`/api/companies/${id}/decision`, { method: "POST", body: { action, ...extra } }); toast("Saved"); reload(); };
  return html`
    <div class="top">
      <div><div class="row"><h1>${c.name}</h1><${Status} s=${c.status} /></div>
        <div class="sub"><a href=${c.website} target="_blank" rel="noopener">${c.domain}</a> · ${c.funding_stage || "stage unknown"}${c.funding_amount ? ` (${c.funding_amount})` : ""} · ${c.origin === "manual" ? "added by you" : "discovered"} ${ago(c.created_at)}${c.last_researched_at ? ` · researched ${ago(c.last_researched_at)}` : ""}</div></div>
      <div class="row">
        <${Btn} onClick=${async () => { await api(`/api/companies/${id}/research`, { method: "POST" }); toast("Research queued"); }}>Re-research<//>
        <${Btn} onClick=${() => setSiteForm(c.domain)}>Change website<//>
        ${c.status === "needs_human_review" && html`<${Btn} kind="primary" onClick=${() => act("qualify")}>Qualify<//><${Btn} onClick=${() => act("not_fit")}>Not a fit<//>`}
        ${["not_a_fit"].includes(c.status) && html`<${Btn} onClick=${() => act("qualify")}>Override: qualify<//>`}
        ${["icp_qualified", "contact_identified", "outreach_pending_approval"].includes(c.status) && html`<${Btn} onClick=${() => act("not_fit")}>Mark not a fit<//>`}
        ${["interested", "replied", "meeting_scheduling"].includes(c.status) && html`<${Btn} onClick=${async () => { await api(`/api/companies/${id}/propose-slots`, { method: "POST" }); toast("Slots drafted for approval"); reload(); }}>Offer meeting slots<//>`}
      </div>
    </div>

    ${(() => {
      const parked = (d.checks || []).find((k) => k.source === "website" && k.status === "parked");
      if (!parked && !siteForm) return null;
      const save = async () => {
        try {
          const r = await api(`/api/companies/${id}/website`, { method: "POST", body: { website: siteForm } });
          toast(`Website set to ${r.domain}; research queued`); setSiteForm(null); reload();
        } catch (e) { toast(e.message || "Could not save"); }
      };
      return html`<div class="card" style="margin-bottom:14px;border-color:var(--bad)">
        ${parked && html`<div class="small" style="color:var(--bad);margin-bottom:8px"><b>${c.domain} isn't this company's website.</b> ${parked.detail}</div>`}
        ${siteForm === null
          ? html`<${Btn} kind="primary" onClick=${() => setSiteForm("")}>Correct website<//>`
          : html`<div class="row"><input aria-label="Correct website" placeholder="e.g. ${c.name.toLowerCase().replace(/[^a-z0-9]/g, "")}.ai" value=${siteForm} onInput=${(e) => setSiteForm(e.target.value)} onKeyDown=${(e) => e.key === "Enter" && save()} style="max-width:280px" />
              <${Btn} kind="primary" onClick=${save}>Save and research again<//><${Btn} onClick=${() => setSiteForm(null)}>Cancel<//></div>`}
      </div>`;
    })()}
    ${c.icp_summary && html`<div class="explain" style="margin-bottom:14px"><b>Why this company: </b>${c.icp_summary}</div>`}

    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>Stage 1: initial qualification</h2>
        ${s1 ? html`<div class="kv">
          <span>Funding stage</span><span>${s1.stage ? html`<span class=${"badge " + (s1.stage.pass ? "ok" : "bad")}>${s1.stage.value || "not stated"}</span> <span class="small muted">${s1.stage.evidence}</span>` : "—"}</span>
          <span>B2B software/SaaS</span><span>${s1.category ? html`<span class=${"badge " + (s1.category.pass ? "ok" : "bad")}>${s1.category.pass ? "yes" : "no"}</span> <span class="small muted">${(s1.category.positives || []).join(", ")}${s1.category.homepage_checked ? " (homepage read)" : ""}</span>` : "—"}</span>
          <span>Website found via</span><span class="small">${s1.domain_resolution || "—"}</span>
          ${s1.override && html`<span>Override</span><span class="small">${s1.override.note}</span>`}
        </div>` : html`<div class="muted">No Stage 1 record.</div>`}
        <h3 style="margin-top:12px">Discovery sources</h3>
        ${d.sources.map((x) => html`<div class="small"><span class="badge">${x.source}</span> <a href=${x.url} target="_blank" rel="noopener">${x.title || x.url}</a> <span class="muted">${x.published_at ? fmt(x.published_at) : ""}</span></div>`)}
      </div>
      <div class="card">
        <div class="card-head"><h2>Point of contact</h2><div class="row"><${Btn} sm onClick=${async () => { await api(`/api/companies/${id}/find-contact`, { method: "POST" }); toast("Contact search queued"); }}>Search again<//><button class="btn sm" onClick=${() => setContactForm({ full_name: primary?.full_name || "", title: primary?.title || "", email: primary?.email || "", contactId: primary?.id })}>Edit</button></div></div>
        ${primary ? html`<div class="kv">
          <span>Person</span><span><b>${primary.full_name}</b> · ${primary.title}</span>
          <span>Hierarchy match</span><span>${primary.role_label ? html`<span class="badge info">${primary.role_label}${primary.role_rank ? ` · priority ${primary.role_rank}/7` : ""}</span>` : "—"}</span>
          <span>Email</span><span>${primary.email ? html`<span class="mono">${primary.email}</span> <${Verif} v=${primary.verification_status} />${primary.email_confidence != null ? html` <span class="small muted">confidence ${primary.email_confidence}</span>` : null}` : html`<${Verif} v=${primary.verification_status} />`}</span>
          <span>Email source</span><span class="small">${primary.email_source || "—"}</span>
          <span>Person found on</span><span class="small">${primary.person_source_url ? html`<a href=${primary.person_source_url} target="_blank" rel="noopener">${primary.person_source}</a>` : primary.person_source}</span>
        </div>
        <p class="small" style="margin-top:8px">${primary.rationale}</p>
        ${primary.alternatives?.people?.length ? html`<details><summary>Also considered (${primary.alternatives.people.length})</summary>${primary.alternatives.people.map((a) => html`<div class="small">${a.name} · ${a.title} <span class="muted">— ${a.why_not}</span></div>`)}</details>` : null}
        ${primary.alternatives?.rejected_titles?.length ? html`<details><summary>Keyword matches rejected</summary>${primary.alternatives.rejected_titles.map((t) => html`<div class="small">${t}</div>`)}</details>` : null}
        ${primary.alternatives?.notes?.length ? html`<div class="small muted" style="margin-top:6px">${primary.alternatives.notes.join(" · ")}</div>` : null}` : html`<div class="muted">No contact yet. ${c.status === "contact_unavailable" ? "The agent found nobody matching the hierarchy; add one manually." : ""}</div>`}
      </div>
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="card-head"><h2>Stage 2: ICP signals</h2>${s2 ? html`<span><span class=${"badge " + ({ icp_fit: "ok", needs_review: "warn", not_fit: "" }[s2.decision])}>${s2.decision.replace("_", " ")}</span> <b>${s2.total}/${s2Max(s2)}</b> <span class="small muted">(qualify at ${s2.rubric?.qualifyAt ?? s2.rubric?.qualifyScore}, review at ${s2.rubric?.reviewAt ?? s2.rubric?.reviewScore})</span></span>` : null}</div>
      ${s2 && s2.model !== "course-100" ? html`<p class="small muted">Scored on the old 12-point rubric. Re-run research to score it on the course rubric.</p>` : null}
      ${s2 ? html`<${S2Head} s2=${s2} />` : null}
      ${s2 ? html`<div class=${"grid " + (s2.model === "course-100" ? "g3" : "g4")}>${s2.scores.map((sc) => { const ev = sigEvidence(sc, d.evidence); return html`<div>
        <div class="row" style="justify-content:space-between"><b>${sigName(sc)}</b><span class=${"badge " + ({ strong: "ok", moderate: "info", weak: "", none: "bad" }[sc.level])}>${sc.points}/${sigMax(sc)}</span></div>
        <div class="bar" style="margin:6px 0"><i style=${`width:${(sc.points / sigMax(sc)) * 100}%`}></i></div>
        <div class="small muted">${sc.basis || `${sc.verified} verified · ${sc.inferred} inferred`}</div>
        ${ev.slice(0, 3).map((e) => html`<${Evidence} e=${e} />`)}
        ${ev.length > 3 ? html`<details><summary>${ev.length - 3} more</summary>${ev.slice(3).map((e) => html`<${Evidence} e=${e} />`)}</details>` : null}
      </div>`; })}</div>
      <p class="small muted" style="margin-top:8px">${s2.reasons.join(" ")}</p>` : html`<div class="muted">Not evaluated yet.</div>`}
      <h3 style="margin-top:14px">Research coverage</h3>
      <div class="table-wrap"><table><tbody>${d.checks.map((k) => html`<tr><td style="width:140px"><b>${k.source}</b></td><td><span class=${"badge " + ({ ok: "ok", blocked: "bad", error: "bad", robots: "warn", not_found: "", skipped: "" }[k.status] || "")}>${k.status}</span></td><td class="small">${k.url ? html`<a href=${k.url} target="_blank" rel="noopener">${k.detail}</a>` : k.detail}</td><td class="small muted">${ago(k.checked_at)}</td></tr>`)}</tbody></table></div>
    </div>

    <div class="grid g2" style="margin-bottom:14px">
      <div class="card"><h2>Outreach drafts</h2>
        ${d.drafts.length ? d.drafts.map((x) => html`<div style="padding:6px 0;border-bottom:1px solid var(--line-2)"><div class="row" style="justify-content:space-between"><span><span class="badge">${x.kind}</span> <b>${x.subject}</b></span><span class=${"badge " + ({ sent: "ok", pending_approval: "warn", rejected: "bad" }[x.status] || "")}>${x.status.replace("_", " ")}</span></div>
          ${x.status === "pending_approval" ? html`<a href=${`#/outreach/${x.id}`} class="small">Review and approve →</a>` : html`<details><summary class="small">View</summary><pre class="small">${x.body}</pre></details>`}</div>`) : html`<div class="muted">No drafts.</div>`}
        ${primary?.email && html`<div style="margin-top:8px"><${Btn} sm onClick=${async () => { await api(`/api/companies/${id}/redraft`, { method: "POST" }); toast("New draft requested"); }}>Draft a new intro email<//></div>`}
      </div>
      <div class="card"><h2>Conversation</h2>
        ${d.threads.length ? d.threads.map((t) => html`<div><div class="small muted">Thread: ${t.subject} · ${t.state}${t.followups_sent ? ` · ${t.followups_sent} follow-ups` : ""}${t.next_followup_at ? ` · next follow-up ${fmt(t.next_followup_at)}` : ""}${t.paused_until ? ` · paused until ${fmt(t.paused_until)}` : ""}</div>
          ${t.messages.map((m) => html`<${Message} m=${m} />`)}</div>`) : html`<div class="muted">No emails yet.</div>`}
        ${d.meetings.map((m) => html`<div class="small" style="margin-top:8px"><span class="badge violet">meeting ${m.status}</span> ${m.when || m.proposed_slots.map((s) => s.label).join(" / ")}</div>`)}
      </div>
    </div>

    <div class="grid g2">
      <div class="card"><h2>Timeline</h2><div class="timeline">${d.history.map((h) => html`<div><div class="small"><b>${STATUSES[h.to_status]}</b> <span class="muted">· ${h.actor} · ${fmt(h.at)}</span></div><div class="small muted">${h.reason}</div></div>`)}</div></div>
      <div class="card"><h2>CRM & agent activity</h2>
        <div class="small muted">CRM: ${d.crm ? `${d.crm.provider}, stage “${STATUSES[d.crm.stage] || d.crm.stage}”, synced ${ago(d.crm.synced_at)}${d.crm.last_error ? ` — error: ${d.crm.last_error}` : ""}` : "not synced yet"}</div>
        ${d.logs.slice(0, 25).map((l) => html`<div class="small"><span class="muted">${fmt(l.at)} · ${l.agent}</span> ${l.message}</div>`)}
      </div>
    </div>

    ${contactForm && html`<${Modal} title="Set point of contact" onClose=${() => setContactForm(null)}>
      <p class="small muted">Entered details are marked as manual, not verified.</p>
      <label>Full name</label><input value=${contactForm.full_name} onInput=${(e) => setContactForm({ ...contactForm, full_name: e.target.value, contactId: undefined })} />
      <label>Title</label><input value=${contactForm.title} onInput=${(e) => setContactForm({ ...contactForm, title: e.target.value, contactId: undefined })} />
      <label>Email</label><input value=${contactForm.email} onInput=${(e) => setContactForm({ ...contactForm, email: e.target.value })} />
      <div class="row" style="margin-top:12px;justify-content:flex-end"><button class="btn" onClick=${() => setContactForm(null)}>Cancel</button>
      <${Btn} kind="primary" onClick=${async () => { await api(`/api/companies/${id}/contact`, { method: "POST", body: contactForm }); setContactForm(null); toast("Contact saved"); reload(); }}>Save<//></div>
    <//>`}`;
}

/** The three-way reading of a reply (plus auto-replies). Older readings without one are mapped the same way. */
const VERDICTS = { interested: ["Interested", "ok"], not_interested: ["Not interested", "bad"], needs_human: ["Needs human review", "warn"], no_reply: ["Auto-reply", "info"] };
function verdictFor(intent, needsHuman, stored) {
  if (stored) return stored;
  if (!intent) return null;
  if (intent === "out_of_office") return "no_reply";
  if (needsHuman) return "needs_human";
  if (intent === "not_interested" || intent === "unsubscribe") return "not_interested";
  if (["interested", "scheduling_answer", "product_question"].includes(intent)) return "interested";
  return "needs_human";
}
function ReplyVerdict({ v }) {
  if (!v || !VERDICTS[v]) return null;
  return html`<span class=${"badge " + VERDICTS[v][1]}>${VERDICTS[v][0]}</span>`;
}
/** While the Inbox or Live page is open, bring new replies in (mail only; the server allows one check per 30 s). */
function useInboxFetch(reload) {
  useEffect(() => {
    let off = false;
    const go = () => api("/api/inbox/fetch", { method: "POST" }).then((r) => { if (!off && (r.matched || r.meetings?.booked || r.meetings?.cancelled)) reload(); }).catch(() => {});
    go();
    const t = setInterval(go, 30000);
    return () => { off = true; clearInterval(t); };
  }, []);
}

function Message({ m }) {
  const a = m.analysis;
  return html`<div>
    <div class=${"msg " + m.direction}><div class="head"><span>${m.direction === "out" ? `To ${m.to_addr}` : `From ${m.from_addr}`} · ${m.subject}</span><span>${fmt(m.at)}${m.delivery === "local" ? " · local outbox" : ""}</span></div>${m.body}</div>
    ${!a && m.direction === "in" && html`<div class="analysis small muted">Not read yet. The reply agent reads new replies while it is working (the hour after Scan for companies).</div>`}
    ${a && html`<div class="analysis"><${ReplyVerdict} v=${a.human_verdict || verdictFor(a.intent, m.needs_human, a.verdict)} />${a.human_verdict ? html` <span class="badge">your call</span>` : null} <b>Agent read this as: ${a.intent.replace(/_/g, " ")}</b> <span class="badge">${a.confidence}</span> <span class="badge">${a.by}</span>${m.needs_human && !m.handled ? html` <span class="badge bad">needs you</span>` : null}
      <div>${a.summary}</div>
      <div class="small"><b>Recommended:</b> ${a.recommended_action}</div>
      ${a.questions?.length ? html`<div class="small">${a.questions.map((q) => html`<div>Q: ${q.question} — ${q.answerable_from_kb ? html`<span class="badge ok">answerable</span>` : html`<span class="badge bad">not in verified facts</span>`}</div>`)}</div>` : null}
      ${a.ooo_return_date ? html`<div class="small">Back: ${a.ooo_return_date}${a.alternate_contact ? ` · alternate: ${a.alternate_contact}` : ""}</div>` : null}
      ${a.proposed_times?.length ? html`<div class="small">Times suggested: ${a.proposed_times.join(", ")} ${a.timezone_note ? `(${a.timezone_note})` : ""}</div>` : null}
      <div class="small muted">${a.why}</div>
      ${m.handled_note ? html`<div class="small"><b>Done:</b> ${m.handled_note}</div>` : null}
    </div>`}
  </div>`;
}

// ---------------- Outreach ----------------
function Outreach({ draftId }) {
  const [tab, setTab] = useState("pending_approval");
  const [drafts, reload] = useData(`/api/drafts?status=${tab}`, [tab], 8000);
  const sel = drafts?.find((d) => String(d.id) === draftId) || (tab === "pending_approval" ? drafts?.[0] : null);
  return html`
    <div class="top"><div><h1>Outreach</h1><div class="sub">Every first email waits here for your approval. Your edits teach the outreach agent. Companies awaiting your review get an early draft too, sent only after you qualify them.</div></div>
      <div class="chips">${[["pending_approval", "Awaiting approval"], ["sent", "Sent"], ["rejected", "Rejected"], ["superseded", "Superseded"]].map(([k, l]) => html`<button type="button" class=${"chip " + (tab === k ? "on" : "")} aria-pressed=${tab === k} onClick=${() => setTab(k)}>${l}</button>`)}</div></div>
    <div class="split">
      <div class="card flush"><div class="list">
        ${(drafts || []).map((d) => html`<div tabindex="0" class=${"item click " + (sel?.id === d.id ? "sel" : "")} onClick=${() => go(`#/outreach/${d.id}`)}>
          <div class="row" style="justify-content:space-between"><b>${d.company_name}</b><span class=${"badge " + (d.meta?.early && !d.contact_id ? "warn" : d.kind === "followup" ? "info" : "")}>${d.meta?.early && !d.contact_id ? "early draft" : kindLabel(d)}</span></div>
          <div class="small">${d.subject}</div><div class="small muted">${d.contact_name || (d.meta?.early ? "no recipient yet" : "")} · ${ago(d.created_at)}${d.lint?.some((i) => i.severity === "error") ? " · has issues" : ""}</div></div>`)}
        ${drafts && !drafts.length && html`<${Empty}>${{ pending_approval: "No drafts waiting for approval.", sent: "No emails sent yet.", rejected: "No rejected drafts.", superseded: "No superseded drafts." }[tab] || "Nothing here."}<//>`}
      </div></div>
      <div>${sel ? html`<${DraftEditor} key=${sel.id} d=${sel} onDone=${() => { reload(); go("#/outreach"); }} />` : html`<div class="card"><${Empty}>Select a draft to review, edit and approve it.<//></div>`}</div>
    </div>`;
}

/** What follow-up 1 and 2 would say if this intro email gets no reply. Saved on the draft; reused when they're due. */
function FollowupPreview({ d }) {
  const [p, setP] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const load = async (refresh = false) => {
    setBusy(true);
    setErr("");
    try {
      setP(await api(`/api/drafts/${d.id}/followup-preview`, { method: "POST", body: { refresh } }));
    } catch (e) {
      setErr(e.message);
    }
    setBusy(false);
  };
  useEffect(() => { load(false); }, [d.id]);
  return html`<div class="card">
    <div class="card-head"><h2>Follow-ups if there's no reply</h2>
      <${Btn} sm disabled=${busy} onClick=${() => load(true)}>${busy ? "Writing…" : "Rewrite preview"}<//></div>
    <p class="small muted" style="margin-top:0">Preview only, nothing is sent. If this intro goes out as shown and gets no reply, these become real follow-up drafts in Awaiting approval, for you to edit and approve then.</p>
    ${p?.stale && html`<div class="lint warn" style="margin-bottom:8px">The intro email changed since this preview was written. Click <b>Rewrite preview</b> to match it.</div>`}
    ${err && html`<div class="lint error">${err}</div>`}
    ${!p && busy && html`<div class="small muted">Writing the follow-ups…</div>`}
    ${p?.paused && !busy && html`<div class="small muted">Not written yet: the app is paused, so it doesn't write previews on its own. Click <b>Rewrite preview</b> to write them now (uses Groq).</div>`}
    ${(p?.items || []).map((f) => html`<div class="fu">
      <div class="row" style="justify-content:space-between"><span class="badge info">follow-up ${f.n}</span><span class="small muted">${f.after}</span></div>
      <div class="small" style="margin:6px 0 2px"><b>${f.subject}</b></div>
      <div class="fu-body">${f.body}</div>
      <div class="small muted">${f.by === "groq" ? "written by Groq" : "template (Groq unavailable)"}</div></div>`)}
  </div>`;
}

function DraftEditor({ d, onDone }) {
  const [subject, setSubject] = useState(d.subject || "");
  const [body, setBody] = useState(d.body);
  const [lint, setLint] = useState(d.lint || []);
  const [confirm, setConfirm] = useState(false);
  const editable = d.status === "pending_approval";
  const timer = useRef(null);
  useEffect(() => {
    if (!editable) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => api(`/api/drafts/${d.id}/lint`, { method: "POST", body: { subject, body } }).then(setLint).catch(() => {}), 400);
  }, [subject, body]);
  const words = (body.match(/\b[\w'’-]+\b/g) || []).length;
  const changed = subject !== (d.subject || "") || body !== d.body;
  const early = d.meta?.early && !d.contact_id;
  return html`<div class="grid">
    <div class="card">
      <div class="card-head"><h2>${d.company_name} → ${d.contact_name || (early ? "no recipient yet" : "?")}</h2><span class="small muted">${kindLabel(d)} · ${d.generated_by}</span></div>
      ${early ? html`<div class="lint warn" style="margin-bottom:8px">Early draft, no recipient yet. Read and edit it now. Once the company is qualified and has a contact with an email (found by the app when you click <b>Qualify</b>, or added by you on the <a href=${`#/company/${d.company_id}`}>company page</a>), the greeting gets their name, your edits are kept, and it can be sent.</div>`
        : html`<div class="small muted" style="margin-bottom:6px">Prospect: <span class="mono">${d.contact_email || "no email"}</span> <${Verif} v=${d.verification_status} /> · ${d.contact_title || ""}</div>`}
      ${d.deliver_to && html`<div class="small" style="margin-bottom:6px;color:var(--warn)">Actually delivered to <span class="mono">${d.deliver_to}</span> (fixed), not the prospect.</div>`}
      <label>Subject</label><input value=${subject} disabled=${!editable} onInput=${(e) => setSubject(e.target.value)} />
      <label>Body <span class="muted">(${words} words)</span></label><textarea rows="14" value=${body} disabled=${!editable} onInput=${(e) => setBody(e.target.value)}></textarea>
      <div style="margin-top:8px">${lint.length ? lint.map((i) => html`<div class=${"lint " + i.severity}>${i.message}</div>`) : html`<div class="lint ok">${d.kind === "initial" ? "Passes your checks: specific opening, pitch placed late, short CTA, no unsupported claims." : "Passes your checks: short, no unsupported claims."}</div>`}</div>
      ${editable && html`<div class="row" style="margin-top:10px;justify-content:space-between">
        <div class="row"><${Btn} kind="danger" onClick=${async () => { const reason = prompt("Why reject? (optional)") ?? ""; await api(`/api/drafts/${d.id}/reject`, { method: "POST", body: { reason } }); toast("Draft rejected"); onDone(); }}>Reject<//>
        ${changed && html`<${Btn} onClick=${async () => { await api(`/api/drafts/${d.id}/save`, { method: "POST", body: { subject, body } }); toast("Saved (not sent)"); }}>Save edits<//>`}</div>
        ${early ? html`<button class="btn" disabled title="Qualify the company and get a contact first">Needs a recipient to send</button>` : html`<button class="btn primary" onClick=${() => setConfirm(true)}>Approve & send…</button>`}</div>`}
    </div>
    <div class="grid g2">
      <div class="card"><h2>Why this angle</h2><p class="small">${d.rationale}</p>${d.icp_summary && html`<p class="small muted">${d.icp_summary}</p>`}<a class="small" href=${`#/company/${d.company_id}`}>Open company →</a></div>
      <div class="card"><h2>Your preferences applied</h2>${(d.preferences_applied || []).map((p) => html`<div class="small">• ${p.rule}</div>`)}<a class="small" href="#/learning">Manage preferences →</a></div>
    </div>
    ${d.kind === "initial" && html`<${FollowupPreview} key=${d.id} d=${d} />`}
    ${confirm && html`<${Modal} title="Send this email?" onClose=${() => setConfirm(false)}>
      <p>Delivered to <b class="mono">${d.deliver_to}</b>, not to the prospect. Written for <b>${d.contact_name}</b> (<span class="mono">${d.contact_email}</span>) at ${d.company_name}.</p>
      <p class="small muted">Subject: ${subject}</p>
      ${lint.some((i) => i.severity === "error") && html`<div class="lint error">There are open issues. You can still send.</div>`}
      ${changed && html`<p class="small">Your edits will be saved as feedback for the learning agent.</p>`}
      <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" onClick=${() => setConfirm(false)}>Cancel</button>
        <${Btn} kind="primary" onClick=${async () => { const r = await api(`/api/drafts/${d.id}/approve`, { method: "POST", body: { subject, body, confirm: true } }); toast(r.delivery === "local" ? "Approved. Recorded in the local outbox (SMTP not configured, so not delivered)." : "Sent."); setConfirm(false); onDone(); }}>Send<//></div>
    <//>`}
  </div>`;
}

// ---------------- Inbox ----------------
function Inbox() {
  const [threads, reload] = useData("/api/inbox", [], 6000);
  useInboxFetch(reload);
  const [sel, setSel] = useState(null);
  const [reply, setReply] = useState("");
  const t = threads?.find((x) => x.id === sel) || threads?.[0];
  const pending = t?.messages.filter((m) => m.direction === "in" && m.needs_human && !m.handled) || [];
  return html`
    <div class="top"><div><h1>Inbox</h1><div class="sub">Every conversation (${(threads || []).length}): emails, replies, what the reply agent understood, and what it recommends</div></div></div>
    <div class="split">
      <div class="card flush"><div class="list">
        ${(threads || []).map((x) => {
          const lastIn = [...x.messages].reverse().find((m) => m.direction === "in");
          const needs = x.messages.some((m) => m.needs_human && !m.handled);
          // This conversation's own reply tag (never the company status, which test conversations share).
          const tag = lastIn ? lastIn.analysis?.human_verdict || verdictFor(lastIn.intent, lastIn.needs_human, lastIn.analysis?.verdict) : null;
          return html`<div tabindex="0" class=${"item click " + (t?.id === x.id ? "sel" : "")} onClick=${() => setSel(x.id)}>
            <div class="row" style="justify-content:space-between"><b>${x.company_name}${x.company_origin === "loop_test" ? html` <span class="badge">Test</span>` : null}</b><span>${tag ? html`<${ReplyVerdict} v=${tag} />` : lastIn ? html`<span class="badge info">New reply · not read yet</span>` : html`<span class="badge">Awaiting reply</span>`}${needs ? html` <span class="badge bad">needs you</span>` : null}</span></div>
            <div class="small">${x.subject}</div><div class="small muted">${x.messages.length} email${x.messages.length === 1 ? "" : "s"} · ${ago(x.last_at)}</div></div>`;
        })}
        ${threads && !threads.length && html`<${Empty}>No conversations yet. Threads appear once an email is sent.<//>`}
      </div></div>
      <div>${t ? html`<div class="card">
        <div class="card-head"><h2>${t.company_name} · ${t.contact_name || ""}</h2><a class="small" href=${`#/company/${t.company_id}`}>Company →</a></div>
        ${t.messages.map((m) => html`<${Message} m=${m} />`)}
        ${pending.map((m) => html`<div class="card" style="margin:8px 0"><b>Your call on this reply</b><${ReviewButtons} id=${m.id} reload=${reload} /></div>`)}
        <div style="margin-top:12px"><label>Add a reply from the prospect (paste it, or simulate one when no IMAP inbox is connected)</label>
          <textarea rows="3" value=${reply} onInput=${(e) => setReply(e.target.value)} placeholder="e.g. Sounds interesting — can we talk next week?"></textarea>
          <div class="row" style="margin-top:6px;justify-content:flex-end"><${Btn} sm onClick=${async () => { if (!reply.trim()) return; await api("/api/inbox/reply", { method: "POST", body: { threadId: t.id, body: reply } }); setReply(""); toast("Reply received; agent is reading it"); setTimeout(reload, 1500); }}>Add reply<//></div></div>
      </div>` : html`<div class="card"><${Empty}>Select a conversation to read the thread and the reply analysis.<//></div>`}</div>
    </div>`;
}

// ---------------- Meetings ----------------
function Meetings() {
  const [meetings, reloadM] = useData("/api/meetings", [], 8000);
  const [cal, reloadC] = useData("/api/calendar", [], 8000);
  useInboxFetch(reloadM); // also picks up meetings booked on the HighLevel booking page
  const [busy, setBusy] = useState({ date: "", from: "10:00", to: "11:00", title: "Busy" });
  const [check, setCheck] = useState({ date: "", time: "11:00", result: null });
  const toUtc = (date, t) => new Date(`${date}T${t}:00+05:30`).toISOString();
  const days = [];
  for (let i = 0; days.length < 10 && i < 20; i++) {
    const d = new Date(Date.now() + i * 86400000);
    const wd = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Kolkata" })).getDay();
    if (wd !== 0 && wd !== 6) days.push(d);
  }
  const dayKey = (d) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const evs = (cal?.events || []).map((e) => ({ ...e, day: dayKey(new Date(e.start_utc)) }));
  const holds = (cal?.holds || []).map((h) => ({ ...h, day: dayKey(new Date(h.start)) }));
  const r = cal?.rules;
  const reload = () => { reloadM(); reloadC(); };
  return html`
    <div class="top"><div><h1>Meetings</h1><div class="sub">${r ? `Rules enforced in code: ${r.durationMinutes}-minute calls · weekdays · ${r.dayStart}–${r.dayEnd} IST · at least ${r.minGapMinutes} min between intro calls · no conflicts` : ""}</div></div></div>
    <div class="card" style="margin-bottom:14px"><h2>Next 10 working days (IST)</h2>
      <div class="cal" style=${`grid-template-columns:repeat(5,minmax(0,1fr))`}>
        ${days.map((d) => html`<div class="cal-day"><div class="d">${d.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" })}</div>
          ${evs.filter((e) => e.day === dayKey(d)).map((e) => html`<div class=${"cal-ev " + e.kind} title=${e.description || ""}>${e.label.split(", ").pop().replace(" IST", "")} ${e.kind === "intro_call" ? e.title.replace("Sprinto intro call: ", "") : e.title}${e.kind === "busy" ? html` <a href="#" onClick=${async (ev) => { ev.preventDefault(); await api(`/api/calendar/busy/${e.id}`, { method: "DELETE" }); reload(); }}>×</a>` : null}</div>`)}
          ${holds.filter((h) => h.day === dayKey(d)).map((h) => html`<div class="cal-ev hold">${new Date(h.start).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} held: ${h.title}</div>`)}
        </div>`)}
      </div>
    </div>
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card"><h2>Block time on the calendar</h2><p class="small muted">${cal?.events && "Used in local mode (with Google Calendar connected, its free/busy is read automatically)."}</p>
        <div class="row"><input type="date" style="max-width:160px" value=${busy.date} onInput=${(e) => setBusy({ ...busy, date: e.target.value })} /><input type="time" style="max-width:110px" value=${busy.from} onInput=${(e) => setBusy({ ...busy, from: e.target.value })} /><span>to</span><input type="time" style="max-width:110px" value=${busy.to} onInput=${(e) => setBusy({ ...busy, to: e.target.value })} /><input style="max-width:160px" value=${busy.title} onInput=${(e) => setBusy({ ...busy, title: e.target.value })} />
        <${Btn} onClick=${async () => { await api("/api/calendar/busy", { method: "POST", body: { start: toUtc(busy.date, busy.from), end: toUtc(busy.date, busy.to), title: busy.title } }); toast("Blocked"); reload(); }}>Add<//></div></div>
      <div class="card"><h2>Check a time</h2>
        <div class="row"><input type="date" style="max-width:160px" value=${check.date} onInput=${(e) => setCheck({ ...check, date: e.target.value })} /><input type="time" style="max-width:110px" value=${check.time} onInput=${(e) => setCheck({ ...check, time: e.target.value })} />
        <${Btn} onClick=${async () => setCheck({ ...check, result: await api(`/api/slots/check?start=${encodeURIComponent(toUtc(check.date, check.time))}`) })}>Check<//></div>
        ${check.result && html`<div class=${"lint " + (check.result.ok ? "ok" : "error")}>${check.result.label}: ${check.result.ok ? "bookable" : check.result.problems.join("; ")}</div>`}</div>
    </div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Company</th><th>Contact</th><th>Status</th><th>Time / offered slots</th><th>Invite</th></tr></thead><tbody>
      ${(meetings || []).map((m) => html`<tr class="click" tabindex="0" onClick=${() => go(`#/company/${m.company_id}`)}><td><b>${m.company_name}</b></td><td>${m.contact_name}<div class="small muted">${m.contact_email}</div></td>
        <td><span class=${"badge " + ({ booked: "ok", awaiting_prospect: "warn", confirming: "info", cancelled: "bad", expired: "" }[m.status] || "")}>${m.status.replace("_", " ")}</span></td>
        <td class="small">${m.when || m.proposed_slots.map((s, i) => html`<div>${i + 1}. ${s.label}</div>`)}</td><td>${m.invite_sent ? html`<span class="badge ok">sent</span>` : "—"}</td></tr>`)}
    </tbody></table>${meetings && !meetings.length && html`<${Empty}>No meetings yet. When a prospect is interested, the scheduling agent drafts slot offers for your approval.<//>`}</div></div>`;
}

// ---------------- CRM ----------------
function Crm() {
  const [d] = useData("/api/crm", [], 10000);
  if (!d) return html`<${Empty}>Loading…<//>`;
  return html`
    <div class="top"><div><h1>CRM</h1><div class="sub">Provider: ${({ highlevel: "HighLevel Contacts (synced)", hubspot: "HubSpot (synced)", zoho: "Zoho CRM (synced)" })[d.provider] || "local ledger only"} · every activity has an idempotency key, so retries never duplicate</div></div></div>
    ${d.records.some((r) => (r.last_error || "").startsWith("Needs you")) ? html`<div class="card" style="margin-bottom:14px;border-color:var(--warn)"><h2>Updates to log by hand</h2><p class="small muted">HighLevel didn't take these updates (failure table: escalate). Log them in HighLevel yourself, or retry the task on the Agents page.</p>
      ${d.records.filter((r) => (r.last_error || "").startsWith("Needs you")).map((r) => html`<div class="item small"><a href=${`#/company/${r.company_id}`}><b>${r.name}</b></a> · ${r.last_error.replace(/^Needs you: log it by hand or retry\. /, "")}</div>`)}</div>` : null}
    <div class="grid g2">
      <div class="card flush"><h2>Records</h2><div class="table-wrap"><table><thead><tr><th>Company</th><th>Website</th><th>Stage</th><th>Contact</th><th>Synced</th></tr></thead><tbody>
        ${d.records.map((r) => html`<tr class="click" tabindex="0" onClick=${() => go(`#/company/${r.company_id}`)}><td><b>${r.name}</b>${r.external_company_id ? html`<div class="small muted">${r.provider === "highlevel" ? "In HighLevel Contacts" : `CRM #${r.external_company_id}`}</div>` : null}</td><td class="small nowrap"><a href=${`https://${r.domain}`} target="_blank" rel="noopener noreferrer" onClick=${(e) => e.stopPropagation()}>${r.domain}</a></td><td><${Status} s=${r.stage} /></td><td class="small">${r.payload?.contact ? `${r.payload.contact.name} · ${r.payload.contact.email || "no email"}` : "—"}</td><td class="small muted">${ago(r.synced_at)}${r.last_error ? html`<div class="badge bad">${r.last_error.slice(0, 60)}</div>` : null}</td></tr>`)}
      </tbody></table></div></div>
      <div class="card flush"><h2>Activity</h2><div class="list">${d.activities.map((a) => html`<div class="item small"><div class="row" style="justify-content:space-between"><span><span class="badge">${a.type.replace("_", " ")}</span> <b>${a.name}</b></span><span class="muted">${ago(a.created_at)} ${a.synced === 1 ? "✓" : a.error ? "⚠" : "…"}</span></div><div>${a.summary}</div></div>`)}</div></div>
    </div>`;
}

// ---------------- Learning ----------------
function wordDiff(a, b) {
  const x = a.split(/(\s+)/), y = b.split(/(\s+)/);
  const n = x.length, m = y.length;
  if (n * m > 400000) return html`<del>${a}</del><ins>${b}</ins>`;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push(x[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(html`<del>${x[i++]}</del>`);
    else out.push(html`<ins>${y[j++]}</ins>`);
  }
  while (i < n) out.push(html`<del>${x[i++]}</del>`);
  while (j < m) out.push(html`<ins>${y[j++]}</ins>`);
  return out;
}

/** Disagreement score per contact role per week (0 approved untouched … 100 rejected). */
function Disagreement({ d }) {
  if (!d) return null;
  const last = d.weekly[d.weekly.length - 1];
  const pct = (v) => (v == null ? "—" : `${v}%`);
  const rr = (o) => (o.sent ? `${Math.round((o.replied / o.sent) * 100)}% of ${o.sent}` : "—");
  return html`<div class="card" style="margin-bottom:14px">
    <div class="card-head"><h2>Disagreement score</h2><span class="small muted">0 = sent as drafted · edits score the share changed · 100 = rejected. Shown after ${d.minN} drafts; flagged above ${d.flagAt}.</span></div>
    ${!d.weekly.length ? html`<${Empty}>Appears once you approve or reject intro drafts.<//>` : html`
    <div class="grid g4" style="margin:8px 0 12px">
      <div><div class="stat">${last.score ?? "—"}</div><div class="stat-label">this week (${last.week}, ${last.n} drafts)</div></div>
      <div><div class="stat">${pct(last.editRate)}</div><div class="stat-label">drafts edited</div></div>
      <div><div class="stat">${pct(last.avgEditSize)}</div><div class="stat-label">avg. share changed when edited</div></div>
      <div><div class="stat">${pct(last.rejectionRate)}</div><div class="stat-label">rejected (the key number)</div></div>
    </div>
    <div class="table-wrap"><table><thead><tr><th>Week</th><th>Contact role</th><th style="text-align:right">Drafts</th><th style="text-align:right">Score</th><th style="text-align:right">Edited</th><th style="text-align:right">Rejected</th><th style="text-align:right">Reply rate</th></tr></thead>
      <tbody>${d.byRoleWeek.slice(0, 24).map((g) => html`<tr><td>${g.week}</td><td>${g.role}</td><td style="text-align:right">${g.n}</td>
        <td style="text-align:right">${g.score == null ? html`<span class="muted" title=${`Needs ${d.minN} drafts`}>—</span>` : html`<b>${g.score}</b>${g.flagged ? html` <span class="badge warn">high</span>` : null}`}</td>
        <td style="text-align:right">${pct(g.editRate)}</td><td style="text-align:right">${pct(g.rejectionRate)}</td><td style="text-align:right">${pct(g.replyRate)}</td></tr>`)}</tbody></table></div>
    <p class="small muted" style="margin-top:8px">Replies: edited emails ${rr(d.outcome.edited)}, untouched ${rr(d.outcome.untouched)}. A falling score doesn't mean review can stop: first emails always need your approval here.</p>`}
  </div>`;
}

function Learning() {
  const [d, reload] = useData("/api/preferences", [], 0);
  const [newRule, setNewRule] = useState("");
  if (!d) return html`<${Empty}>Loading…<//>`;
  const m = d.metrics;
  const groups = [["active", "Active: applied to every draft"], ["candidate", "Learning: seen, not yet confirmed"], ["disabled", "Disabled"]];
  const patch = async (p, body) => { await api(`/api/preferences/${p.id}`, { method: "PATCH", body }); reload(); };
  const maxR = Math.max(0.01, ...m.series.map((s) => s.edit_ratio));
  return html`
    <div class="top"><div><h1>Learning</h1><div class="sub">What the system has learned from your edits. Recurring preferences become active after they show up in ${2} separate edits; you can promote, edit or switch off any of them.</div></div></div>
    <div class="grid g4" style="margin-bottom:14px">
      <div class="card"><div class="stat">${m.approved}</div><div class="stat-label">intro emails approved</div></div>
      <div class="card"><div class="stat">${m.unedited}</div><div class="stat-label">approved without edits</div></div>
      <div class="card"><div class="stat">${m.avgFirst10 != null ? Math.round(m.avgFirst10 * 100) + "%" : "—"}</div><div class="stat-label">avg. rewritten, first 10</div></div>
      <div class="card"><div class="stat">${m.avgLast10 != null ? Math.round(m.avgLast10 * 100) + "%" : "—"}</div><div class="stat-label">avg. rewritten, latest 10</div></div>
    </div>
    <${Disagreement} d=${d.disagreement} />
    ${m.series.length > 1 && html`<div class="card" style="margin-bottom:14px"><h2>How much you rewrite each draft</h2>
      <svg viewBox=${`0 0 ${Math.max(100, m.series.length * 20)} 60`} style="width:100%;height:80px" preserveAspectRatio="none">
        ${m.series.map((s, i) => html`<rect x=${i * 20 + 4} y=${58 - (s.edit_ratio / maxR) * 54} width="12" height=${Math.max(1, (s.edit_ratio / maxR) * 54)} fill="var(--accent)" rx="2"><title>Email ${s.n}: ${Math.round(s.edit_ratio * 100)}% changed</title></rect>`)}
      </svg></div>`}
    <div class="grid g2" style="margin-bottom:14px">${groups.map(([st, label]) => html`<div class="card flush" style=${st === "disabled" ? "" : ""}><h2>${label}</h2><div class="list">
      ${d.preferences.filter((p) => p.status === st).map((p) => html`<div class="item">
        <div class="row" style="justify-content:space-between"><span><span class="badge">${p.category}</span> <span class=${"badge " + (p.scope === "recurring" ? "info" : p.scope === "company_specific" ? "violet" : "")}>${p.scope.replace("_", " ")}</span> <span class="small muted">${p.source} · seen ${p.support_count}×</span></span>
          <span class="row">${st !== "active" && html`<${Btn} sm onClick=${() => patch(p, { status: "active" })}>Activate<//>`}${st !== "disabled" && html`<${Btn} sm onClick=${() => patch(p, { status: "disabled" })}>Disable<//>`}<${Btn} sm onClick=${async () => { const rule = prompt("Edit rule", p.rule); if (rule) await patch(p, { rule }); }}>Edit<//></span></div>
        <div style="margin-top:4px">${p.rule}</div></div>`)}
      ${!d.preferences.filter((p) => p.status === st).length && html`<${Empty}>None.<//>`}
    </div></div>`)}
      <div class="card"><h2>Add a preference yourself</h2><textarea rows="3" value=${newRule} onInput=${(e) => setNewRule(e.target.value)} placeholder="e.g. Never mention competitors by name."></textarea><div class="row" style="justify-content:flex-end;margin-top:6px"><${Btn} onClick=${async () => { await api("/api/preferences", { method: "POST", body: { rule: newRule } }); setNewRule(""); reload(); }}>Add<//></div></div>
    </div>
    <div class="card"><h2>Your recent edits</h2>
      ${d.edits.map((e) => html`<div style="border-top:1px solid var(--line-2);padding:10px 0">
        <div class="small muted">${e.company_name} · ${fmt(e.created_at)} · ${Math.round(e.edit_ratio * 100)}% changed · analysed by ${e.analyzed_by}</div>
        <div class="msg diff small">${wordDiff(e.before_body, e.after_body)}</div>
        <div class="chips">${e.observations.map((o) => html`<span class=${"badge " + (o.scope === "recurring" ? "info" : o.scope === "company_specific" ? "violet" : "")} title=${o.rule}>${o.scope.replace("_", " ")}: ${o.key}</span>`)}</div></div>`)}
      ${!d.edits.length && html`<${Empty}>No edits yet. When you change a draft before approving, the difference shows up here.<//>`}
    </div>`;
}

// ---------------- Agents ----------------
function Agents() {
  const [d, reload] = useData("/api/agents", [], 4000);
  if (!d) return html`<${Empty}>Loading…<//>`;
  const st = (k) => d.stats.filter((s) => s.agent === k).reduce((m, s) => ((m[s.status] = s.n), m), {});
  return html`
    <div class="top"><div><h1>Agents</h1><div class="sub">Ten agents coordinated by one orchestrator: a durable task queue with retries, crash recovery and human checkpoints</div></div></div>
    ${d.stuck.length ? html`<div class="card" style="margin-bottom:14px;border-color:var(--bad)"><h2>Interrupted external actions</h2><p class="small">These started but the process stopped before confirming. Check whether they happened before retrying, so nothing is sent twice.</p>
      ${d.stuck.map((a) => html`<div class="row small"><span class="mono">${a.idempotency_key}</span><${Btn} sm onClick=${async () => { await api("/api/actions/resolve", { method: "POST", body: { key: a.idempotency_key, happened: true } }); reload(); }}>It happened<//><${Btn} sm onClick=${async () => { await api("/api/actions/resolve", { method: "POST", body: { key: a.idempotency_key, happened: false } }); reload(); }}>It didn't, allow retry<//></div>`)}</div>` : null}
    <div class="grid g4" style="margin-bottom:14px">${d.agents.filter((a, i, arr) => arr.findIndex((b) => b.n === a.n) === i).map((a) => {
      const keys = d.agents.filter((b) => b.n === a.n).map((b) => b.key);
      const s = keys.map(st).reduce((m, x) => { for (const k in x) m[k] = (m[k] || 0) + x[k]; return m; }, {});
      return html`<div class="card"><div class="small muted">Agent ${a.n}</div><b>${a.name.replace(/ \(.*\)/, "")}</b><div class="small muted" style="margin:4px 0">${a.job}</div>
        <div class="chips">${["running", "queued", "succeeded", "waiting_human", "failed"].filter((k) => s[k]).map((k) => html`<span class=${"badge " + ({ succeeded: "ok", failed: "bad", waiting_human: "warn", running: "info" }[k] || "")}>${s[k]} ${k.replace("_", " ")}</span>`)}</div></div>`;
    })}</div>
    <${FailureTable} rows=${d.failureTable} />
    <div class="grid g2">
      <div class="card flush"><h2>Tasks</h2><div class="table-wrap" style="max-height:600px"><table><thead><tr><th>#</th><th>Agent</th><th>Company</th><th>Status</th><th></th></tr></thead><tbody>
        ${d.tasks.map((t) => html`<tr><td class="small muted">${t.id}</td><td class="small">${t.agent}</td><td class="small">${t.company_name ? html`<a href=${`#/company/${t.company_id}`}>${t.company_name}</a>` : "—"}</td>
          <td><span class=${"badge " + ({ succeeded: "ok", failed: "bad", waiting_human: "warn", running: "info", queued: "" }[t.status])}>${t.status.replace("_", " ")}</span>${t.attempts > 1 ? html` <span class="small muted">${t.attempts} tries</span>` : null}${t.error ? html`<div class="small muted" style="max-width:320px">${t.error.slice(0, 160)}</div>` : null}</td>
          <td>${["failed", "waiting_human"].includes(t.status) && html`<${Btn} sm onClick=${async () => { await api(`/api/tasks/${t.id}/retry`, { method: "POST" }); reload(); }}>Retry<//>`}</td></tr>`)}
      </tbody></table></div></div>
      <div class="card flush"><h2>Log</h2><div class="list" style="max-height:600px;overflow:auto">${d.logs.map((l) => html`<div class="item small"><span class="muted">${fmt(l.at)} · ${l.agent}${l.company_name ? ` · ${l.company_name}` : ""}</span> <span class=${l.level === "error" ? "badge bad" : l.level === "warn" ? "badge warn" : ""}>${l.level !== "info" ? l.level : ""}</span><div>${l.message}</div></div>`)}</div>
        <div class="item small muted">Groq usage: ${d.usage?.calls || 0} calls · ${d.usage?.input || 0} input / ${d.usage?.output || 0} output tokens · ${d.usage?.searches || 0} web searches</div></div>
    </div>`;
}

/** Session 4's retry-or-escalate table: what each tool does when it fails, decided in advance. */
function FailureTable({ rows }) {
  if (!rows) return null;
  const tone = { retry_then_skip: "", skip: "", retry_then_escalate: "warn", escalate: "warn", abort: "bad" };
  const label = { retry_then_skip: "Retry, then skip", skip: "Skip", retry_then_escalate: "Retry, then escalate", escalate: "Escalate now", abort: "Abort" };
  const kind = { transient: "Temporary", permanent: "Permanent", bounced: "Address bounced" };
  return html`<div class="card flush" style="margin-bottom:14px">
    <div class="card-head" style="padding:14px 16px 0"><h2>Failure table</h2><span class="small muted">What each tool does when it fails, decided before anything fails. "Escalate" sends the prospect to your review queue (CRM failures are flagged on the CRM page instead); "Abort" stops all contact with that prospect.</span></div>
    <div class="table-wrap"><table><thead><tr><th>Tool</th><th>Failure</th><th>Type</th><th>Rule</th><th>What happens</th></tr></thead><tbody>
      ${rows.flatMap((r) => r.cases.map((c, i) => html`<tr>
        ${i === 0 ? html`<td rowspan=${r.cases.length}><b>${r.label}</b><div class="small muted">${r.downstream}</div></td>` : null}
        <td class="small">${c.when}</td>
        <td class="small muted nowrap">${kind[c.kind]}</td>
        <td class="nowrap"><span class=${"badge " + tone[c.action]}>${label[c.action]}</span></td>
        <td class="small">${c.does}</td></tr>`))}
    </tbody></table></div></div>`;
}

// ---------------- Settings ----------------
function HighLevelCard() {
  const [h] = useData("/api/highlevel/status");
  if (!h) return html`<div class="card"><h2>HighLevel CRM & Calendar</h2><div class="muted small">Checking…</div></div>`;
  return html`<div class="card"><h2>HighLevel CRM & Calendar</h2>
    <div class="row small" style="gap:6px;margin-bottom:8px">
      <span class=${"pill " + (h.connected ? "ok" : "")}>${h.connected ? "connected" : "not connected"}</span>
      <span class=${"badge " + (h.crm === "highlevel" ? "ok" : "")}>CRM: ${h.crm}</span>
      <span class=${"badge " + (h.calendar === "highlevel" ? "ok" : "")}>Calendar: ${h.calendar}</span>
    </div>
    ${!h.hasToken || !h.locationId
      ? html`<ol class="small" style="margin:6px 0 10px 18px;padding:0">
          <li>In your HighLevel sub-account: <b>Settings → Private Integrations</b> (turn it on in <b>Labs</b> if missing) → <b>Create new Integration</b>.</li>
          <li>Tick the scopes below, create it and copy the token into .env as <code>HIGHLEVEL_TOKEN</code>.</li>
          <li>Put the sub-account's Location ID (Settings → Business Profile, or the id after <code>/location/</code> in the address bar) in <code>HIGHLEVEL_LOCATION_ID</code>, then restart.</li></ol>
        <label>Scopes</label><input readonly value=${h.scopes.join(", ")} onFocus=${(e) => e.target.select()} />`
      : html`<div class="small">
          ${h.crmOk ? html`<div>HighLevel CRM reachable.</div>` : h.crmError && html`<div style="color:var(--bad)">CRM: ${h.crmError}</div>`}
          ${h.calendars && !h.calendars.length
            ? html`<div style="margin-top:6px">No calendars in this sub-account yet. Create one in HighLevel (<b>Calendars → Calendar Settings → New Calendar</b>, a personal booking calendar for the Growth Lead), then reload this page.</div>`
            : h.calendars
            ? html`<div style="margin-top:6px">Calendars (put one id in <code>HIGHLEVEL_CALENDAR_ID</code>):</div>
                <div class="list">${h.calendars.map((c) => html`<div class="item"><b>${c.name}</b> <span class="muted">${c.type || ""}</span> <code style="user-select:all">${c.id}</code>${c.id === h.calendarId ? html` <span class="badge ok">in use</span>` : ""}</div>`)}</div>`
            : h.calendarError && html`<div style="color:var(--bad)">Calendar: ${h.calendarError}</div>`}
          <div class="muted" style="margin-top:6px">Booked calls are added as HighLevel appointments with HighLevel's notifications off; the invite is emailed by this app, so the test inbox still applies.</div>
        </div>`}
  </div>`;
}

function ZohoCard() {
  const [z, load] = useData("/api/zoho/status");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  if (!z) return html`<div class="card"><h2>Zoho CRM & Calendar</h2><div class="muted small">Checking…</div></div>`;
  const exchange = async () => {
    setBusy(true);
    try {
      await api("/api/zoho/exchange", { method: "POST", body: { code } });
      toast("Zoho connected; refresh token saved to .env"); setCode(""); load();
    } catch (e) { toast(e.message || "Code exchange failed"); }
    setBusy(false);
  };
  const steps = html`<ol class="small" style="margin:6px 0 10px 18px;padding:0">
    <li>Open <a href=${z.consoleUrl} target="_blank" rel="noopener">${z.consoleUrl.replace("https://", "")}</a> → <b>Add Client</b> → <b>Self Client</b>. Copy its Client ID and Client Secret into .env as <code>ZOHO_CLIENT_ID</code> and <code>ZOHO_CLIENT_SECRET</code>, then restart.</li>
    <li>In the Self Client, open <b>Generate Code</b>, paste the scopes below, pick the longest time, and copy the code.</li>
    <li>Paste the code here within that time.</li></ol>`;
  return html`<div class="card"><h2>Zoho CRM & Calendar</h2>
    <div class="row small" style="gap:6px;margin-bottom:8px">
      <span class=${"pill " + (z.connected ? "ok" : "")}>${z.connected ? "signed in" : "not signed in"}</span>
      <span class="badge">zoho.${z.dc}</span>
      <span class=${"badge " + (z.crm === "zoho" ? "ok" : "")}>CRM: ${z.crm}</span>
      <span class=${"badge " + (z.calendar === "zoho" ? "ok" : "")}>Calendar: ${z.calendar}</span>
    </div>
    ${z.error && html`<div class="small" style="color:var(--bad);margin-bottom:6px">${z.error}</div>`}
    ${z.connected
      ? html`<div class="small">
          <div>${z.crmOk ? html`Zoho CRM reachable (${z.apiDomain}).` : html`<span style="color:var(--bad)">CRM: ${z.crmError}</span>`}</div>
          <div>${z.calendars ? html`Calendars: ${z.calendars.map((c) => html`<span class="badge" title=${c.uid}>${c.name}${c.isdefault ? " (default)" : ""}</span> `)}` : html`<span style="color:var(--bad)">Calendar: ${z.calendarError}</span>`}</div>
          ${z.calendar !== "zoho" && html`<div class="muted" style="margin-top:4px">Calendar stays local until <code>CALENDAR_PROVIDER=zoho</code> and <code>ZOHO_CALENDAR_EMAIL</code> are set in .env.</div>`}
          ${z.crm !== "zoho" && html`<div class="muted" style="margin-top:4px">CRM stays local until <code>CRM_PROVIDER=zoho</code> is set in .env.</div>`}
        </div>`
      : html`<div>${steps}
          <label>Scopes for Generate Code</label><input readonly value=${z.scopes.join(",")} onFocus=${(e) => e.target.select()} />
          ${z.hasClient
            ? html`<div class="row" style="margin-top:8px"><input aria-label="Zoho grant code" placeholder="1000.xxxx…" value=${code} onInput=${(e) => setCode(e.target.value)} style="max-width:320px" />
                <${Btn} kind="primary" disabled=${busy || !code.trim()} onClick=${exchange}>${busy ? "Connecting…" : "Connect Zoho"}<//></div>`
            : html`<div class="small muted" style="margin-top:8px">Add the Client ID and Secret to .env and restart; the code box appears here.</div>`}
        </div>`}
  </div>`;
}

function SupabaseSync() {
  const [s, reload] = useData("/api/sync/status", [], 5000);
  const [busy, setBusy] = useState(false);
  if (!s) return null;
  const groups = [["Company data", s.tables.company], ["Learning loop", s.tables.learning], ["Emails, meetings & CRM", s.tables.outreach || []], ["Agent attempts", s.tables.agents]];
  const resync = async () => { setBusy(true); try { await api("/api/sync/resync", { method: "POST" }); reload(); } finally { setBusy(false); } };
  return html`<div class="card"><h2>Supabase live copy</h2>
    ${!s.configured
      ? html`<p class="small muted">Not connected. Data stays in the local database. To keep a live copy in Supabase:</p>
          <ol class="small" style="margin:6px 0 10px 18px;line-height:1.6">
            <li>Create a project at supabase.com (the free plan is enough).</li>
            <li>Open SQL Editor and run <a href="/api/sync/schema.sql">the schema file</a>.</li>
            <li>Add <code>SUPABASE_URL</code> and <code>SUPABASE_SERVICE_ROLE_KEY</code> to the .env file and restart.</li>
          </ol>`
      : html`<div class="row small" style="gap:10px;flex-wrap:wrap;margin:4px 0 8px">
          <span class=${"pill " + (s.lastError ? "bad" : "ok")}>${s.lastError ? "error" : s.pending ? "syncing" : "in sync"}</span>
          <span>${s.host}</span>
          <span class="muted">${s.pending} change${s.pending === 1 ? "" : "s"} waiting</span>
          ${s.lastSyncAt ? html`<span class="muted">last push ${new Date(s.lastSyncAt).toLocaleTimeString()}</span>` : null}
        </div>
        ${s.lastError ? html`<p class="small" style="color:var(--bad)">${s.hint || s.lastError}</p>${s.hint ? html`<p class="small muted">${s.lastError}</p>` : null}` : null}
        <div class="row" style="gap:8px;margin-top:6px"><a class="btn" href="/api/sync/schema.sql">Schema SQL</a><button class="btn" disabled=${busy} onClick=${resync}>${busy ? "Resyncing…" : "Full resync"}</button></div>`}
    <div class="small muted" style="margin-top:10px">${groups.map(([g, t]) => html`<div><b>${g}:</b> ${t.join(", ")}</div>`)}</div>
  </div>`;
}

function FirecrawlUsage() {
  const [u] = useData("/api/firecrawl/usage");
  if (!u) return null;
  if (!u.configured) return html`<p class="small muted">Not connected. Sign up free at firecrawl.dev, then add <code>FIRECRAWL_API_KEY</code> to the .env file and restart.</p>`;
  const pct = Math.min(100, Math.round((u.usedThisMonth / Math.max(1, u.budget)) * 100));
  return html`<div style="margin:6px 0 4px">
    <div class="row small" style="justify-content:space-between"><span><b>${u.usedThisMonth}</b> of ${u.budget} credits used this month</span>${u.account ? html`<span class="muted">${u.account.remainingCredits} left on the account</span>` : null}</div>
    <div class="bar" style="margin-top:6px" role="img" aria-label=${`${pct}% of the monthly Firecrawl budget used`}><i style=${`width:${pct}%`}></i></div>
  </div>`;
}

function HunterUsage() {
  const [u] = useData("/api/hunter/account");
  if (!u) return null;
  if (!u.configured) return html`<p class="small muted">Hunter isn't connected. Add <code>HUNTER_API_KEY</code> to the .env file and restart.</p>`;
  const used = Math.round(u.usedThisMonth * 10) / 10;
  const pct = Math.min(100, Math.round((u.usedThisMonth / Math.max(1, u.cap)) * 100));
  return html`<div style="margin:6px 0 10px">
    <div class="row small" style="justify-content:space-between"><span><b>${used}</b> of ${u.cap} credits used by the app this month</span>${u.credits ? html`<span class="muted">${u.credits.remaining} left on the ${u.plan || ""} plan${u.resetDate ? `, renews ${fmt(u.resetDate)}` : ""}</span>` : null}</div>
    <div class="bar" style="margin-top:6px" role="img" aria-label=${`${pct}% of the monthly Hunter cap used`}><i style=${`width:${pct}%`}></i></div>
  </div>`;
}

function Settings() {
  const [d, reload] = useData("/api/settings");
  const [s, setS] = useState(null);
  useEffect(() => { if (d) setS(JSON.parse(JSON.stringify(d.settings))); }, [d]);
  if (!d || !s) return html`<${Empty}>Loading…<//>`;
  const set = (pathStr, val) => {
    const n = JSON.parse(JSON.stringify(s));
    const keys = pathStr.split(".");
    let o = n;
    for (const k of keys.slice(0, -1)) o = o[k];
    o[keys.at(-1)] = val;
    setS(n);
  };
  const num = (p, label, hint) => html`<div><label>${label}</label><input type="number" value=${p.split(".").reduce((o, k) => o[k], s)} onInput=${(e) => set(p, Number(e.target.value))} />${hint && html`<div class="small muted">${hint}</div>`}</div>`;
  const txt = (p, label) => html`<div><label>${label}</label><input value=${p.split(".").reduce((o, k) => o[k], s)} onInput=${(e) => set(p, e.target.value)} /></div>`;
  const bool = (p, label) => html`<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" style="width:auto" checked=${p.split(".").reduce((o, k) => o[k], s)} onChange=${(e) => set(p, e.target.checked)} />${label}</label>`;
  return html`
    <div class="top"><div><h1>Settings</h1><div class="sub">Rubrics, cadences and approvals. Secrets and integrations come from the .env file.</div></div><${Btn} kind="primary" onClick=${async () => { await api("/api/settings", { method: "PUT", body: s }); toast("Settings saved"); reload(); }}>Save settings<//></div>
    <div class="grid g2">
      <div class="card"><h2>Growth Lead</h2><div class="grid g2">${txt("growthLeadName", "Name (used in sign-offs)")}${txt("growthLeadEmail", "Email (calendar organiser)")}</div></div>
      <div class="card"><h2>Discovery</h2><div class="grid g2">${num("discovery.shortlistSize", "New companies per scan", "A scan stops after this many new companies")}${num("discovery.lookbackDays", "News look-back (days)")}</div>
        <label>Google News queries (one per line)</label><textarea rows="4" value=${s.discovery.googleNewsQueries.join("\n")} onInput=${(e) => set("discovery.googleNewsQueries", e.target.value.split("\n").filter(Boolean))}></textarea></div>
      <div class="card"><h2>Stage 2 ICP rubric</h2><p class="small muted">The course rubric: six signals worth 100 points. Each earns its weight times the strength of its best evidence (strong full, moderate 2/3, weak 1/3; inferred counts half).</p>
        <div class="grid g3">${Object.keys(s.icp.weights).map((k) => num(`icp.weights.${k}`, SIG_LABEL[k]))}</div>
        <div class="small muted" style="margin:4px 0 10px">Weights add up to ${Object.values(s.icp.weights).reduce((a, b) => a + Number(b || 0), 0)}.</div>
        <div class="grid g2">${num("icp.qualifyAt", "Qualify at score ≥")}${num("icp.reviewAt", "Send to review at score ≥")}</div>
        ${bool("icp.disqualifyIfCertified", "Disqualify companies that are already certified")}
        <label>Certifications that disqualify (comma separated)</label><input value=${s.icp.disqualifyCertifications.join(", ")} onInput=${(e) => set("icp.disqualifyCertifications", e.target.value.split(",").map((x) => x.trim()).filter(Boolean))} />
        <label>Existing Sprinto customers: never research or email (one domain per line)</label><textarea rows="3" value=${s.icp.existingCustomerDomains.join("\n")} onInput=${(e) => set("icp.existingCustomerDomains", e.target.value.split("\n").map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")).filter(Boolean))}></textarea></div>
      <div class="card"><h2>Contacts & outreach</h2>
        <h3>Hunter credits</h3>
        <${HunterUsage} />
        <div class="grid g2">${num("contact.hunterMonthlyCreditCap", "Monthly Hunter credit cap", "Domain search and email finder cost 1, verification 0.5, firmographics 0.2. Company search is free.")}</div>
        <div class="grid g2" style="margin-top:12px">${num("contact.minEmailConfidence", "Min. Hunter confidence")}${num("outreach.maxWords", "Max body words")}${num("outreach.maxCtaWords", "Max CTA words")}${num("outreach.pitchNotBeforeSentence", "Pitch no earlier than sentence")}</div>${bool("contact.allowAcceptAll", "Accept emails on accept-all domains")}
        <div style="margin-top:10px"><label>All emails go to</label><input value=${s.allMailTo || ""} disabled /></div>
        <p class="small" style="color:var(--warn)">Fixed in code: every email, follow-up and calendar invite goes only to this address, never to the prospect. The subject shows who it was meant for.</p>
        <p class="small muted" style="margin-top:8px">First outreach emails always require your approval. This can't be turned off.</p></div>
      <div class="card"><h2>Follow-ups</h2><div class="grid g2">
        <div><label>Intervals (business days, comma separated)</label><input value=${s.followups.intervalsBusinessDays.join(", ")} onInput=${(e) => set("followups.intervalsBusinessDays", e.target.value.split(",").map((x) => Number(x.trim())).filter(Boolean))} /></div>
        ${num("followups.maxFollowups", "Max follow-ups")}${num("followups.finalWaitBusinessDays", "Wait after last before 'No response'")}</div>${bool("followups.requireApproval", "Follow-ups need my approval")}</div>
      <div class="card"><h2>Scheduling (IST)</h2><div class="grid g2">${txt("scheduling.dayStart", "Day starts")}${txt("scheduling.dayEnd", "Day ends")}${num("scheduling.minGapMinutes", "Min. gap between intro calls (min)")}${num("scheduling.slotsToOffer", "Slots to offer")}${num("scheduling.minLeadHours", "Min. notice (hours)")}${num("scheduling.holdDays", "Hold offered slots (days)")}</div>${bool("scheduling.requireApproval", "Scheduling emails need my approval")}
        <div style="margin-top:8px"><label>Holidays (no calls), YYYY-MM-DD, comma-separated</label><input value=${(s.scheduling.holidays || []).join(", ")} onChange=${(e) => set("scheduling.holidays", e.target.value.split(/[,\s]+/).map((x) => x.trim()).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)))} /></div>
        <p class="small muted" style="margin-top:8px">Calls are fixed at 30 minutes on weekdays.</p></div>
      <div class="card"><h2>ICP Scanner</h2><div class="grid g2">${num("scanner.headcountMin", "Min. headcount")}${num("scanner.headcountMax", "Max. headcount")}${num("scanner.maxCompaniesPerSearch", "Companies per Hunter search")}</div>
        <label>Excluded company types (comma separated)</label><input value=${s.scanner.excludeCompanyTypes.join(", ")} onInput=${(e) => set("scanner.excludeCompanyTypes", e.target.value.split(",").map((x) => x.trim()).filter(Boolean))} />
        <div style="margin-top:8px">${bool("scanner.useHunterEnrichment", "Read Hunter firmographics for each company (0.2 credit each)")}</div>
        <p class="small muted" style="margin-top:8px">Hunter search filters are edited on the ICP Scanner page.</p></div>
      <${SupabaseSync} />
      <${HighLevelCard} />
      <div class="card"><h2>Research</h2><div class="grid g2">${num("research.freshnessDays", "Reuse research for (days)")}${num("research.maxPagesPerSite", "Max pages per website")}</div>${bool("research.useWebSearch", "Use Groq browser search for G2 / Indeed / Wellfound")}
        <h3 style="margin-top:16px">Firecrawl fallback (free plan)</h3>
        <${FirecrawlUsage} />
        <div class="grid g2">${num("research.firecrawl.monthlyCreditBudget", "Monthly credit budget", "The free plan has about 1,000 credits; 1 credit ≈ 1 page")}${num("research.firecrawl.maxPagesPerSite", "Max Firecrawl pages per company")}</div>
        <div style="margin-top:8px">${bool("research.firecrawl.enabled", "Use Firecrawl when a company page blocks us or needs JavaScript")}</div></div>
      <div class="card"><h2>Integrations</h2>${Object.entries(d.integrations).map(([k, v]) => html`<div class="row small" style="padding:3px 0"><span class=${"badge " + (v.configured ? "ok" : "")}>${v.configured ? "on" : v.mode || "off"}</span><b>${k}</b><span class="muted">${v.note}</span></div>`)}</div>
    </div>`;
}

// ---------------- assistant ----------------
/** Ask about any company: stage, score, evidence, contact, drafts, emails, meetings, CRM. Answers come from the app's data. */
function Assistant({ route }) {
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState(() => { try { return JSON.parse(sessionStorage.getItem("sgo-chat") || "[]"); } catch { return []; } });
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const list = useRef(null);
  const input = useRef(null);
  const companyId = route[0] === "company" ? route[1] : null;
  useEffect(() => { sessionStorage.setItem("sgo-chat", JSON.stringify(msgs.slice(-30))); list.current?.scrollTo(0, list.current.scrollHeight); }, [msgs, busy]);
  useEffect(() => { if (open) setTimeout(() => input.current?.focus(), 50); }, [open]);
  const send = async (text) => {
    const t = (text ?? q).trim();
    if (!t) { setErr("Type a question first."); return; }
    if (busy) return;
    setErr("");
    const next = [...msgs, { role: "user", content: t }];
    setMsgs(next); setQ(""); setBusy(true);
    try {
      const r = await api("/api/assistant", { method: "POST", body: { messages: next.map(({ role, content }) => ({ role, content })), companyId } });
      setMsgs([...next, { role: "assistant", content: r.answer, companies: r.companies }]);
    } catch (e) {
      setMsgs([...next, { role: "assistant", content: `Sorry, I couldn't answer that: ${e.message}`, error: true }]);
    } finally { setBusy(false); }
  };
  const suggestions = companyId ? ["Summarise this company", "Why did it get this score?", "Who is the contact and what's the draft?"] : ["Which companies need my review?", "Show the whole pipeline", "Where is Viktor and what's next?"];
  const lines = (text) => text.split(/\n+/).map((l) => /^\s*[-•]\s+/.test(l) ? html`<li>${l.replace(/^\s*[-•]\s+/, "")}</li>` : html`<p>${l}</p>`);
  return html`
    ${!open && html`<button class="ask-fab" onClick=${() => setOpen(true)} aria-label="Ask about your prospects">${I(ICON.spark)}<span>Ask</span></button>`}
    ${open && html`<section class="ask" role="dialog" aria-label="Ask about your prospects">
      <header><div><b>Ask about your prospects</b><small>Answers come from this app's records${companyId ? " · this company is in focus" : ""}</small></div>
        <div class="ask-actions">${msgs.length ? html`<button class="btn sm" onClick=${() => setMsgs([])}>Clear</button>` : null}<button class="iconbtn" onClick=${() => setOpen(false)} aria-label="Close">${I(ICON.close)}</button></div></header>
      <div class="ask-list" ref=${list} aria-live="polite">
        ${!msgs.length && html`<div class="ask-empty"><p class="small muted">Ask about any company: its pipeline stage, ICP score and why, evidence, contact, drafts, emails, meetings or HighLevel status.</p>
          <div class="chips">${suggestions.map((s) => html`<button type="button" class="chip" onClick=${() => send(s)}>${s}</button>`)}</div></div>`}
        ${msgs.map((m) => html`<div class=${"amsg " + m.role + (m.error ? " err" : "")}>
          ${m.role === "assistant" ? html`<div class="msg-body">${(() => { const out = []; let ul = []; for (const el of lines(m.content)) { if (el.type === "li") ul.push(el); else { if (ul.length) { out.push(html`<ul>${ul}</ul>`); ul = []; } out.push(el); } } if (ul.length) out.push(html`<ul>${ul}</ul>`); return out; })()}</div>
            ${m.companies?.length ? html`<div class="chips">${m.companies.map((c) => html`<a class="chip" href=${`#/company/${c.id}`}>${c.name} →</a>`)}</div>` : null}` : html`<div class="msg-body">${m.content}</div>`}
        </div>`)}
        ${busy && html`<div class="amsg assistant"><div class="msg-body muted">Looking it up…</div></div>`}
      </div>
      <form class="ask-input" onSubmit=${(e) => { e.preventDefault(); send(); }}>
        <input ref=${input} value=${q} onInput=${(e) => { setQ(e.target.value); if (err) setErr(""); }} placeholder="e.g. What stage is Hercules at?" aria-label="Your question" aria-invalid=${err ? "true" : "false"} />
        <button class="btn primary" type="submit" disabled=${busy} aria-label="Send">${I(ICON.send)}</button>
      </form>
      ${err && html`<div class="ask-err" role="alert">${err}</div>`}
    </section>`}`;
}

// ---------------- app ----------------
function App() {
  const route = useRoute();
  const [overview, reloadOverview] = useData("/api/overview", [], 5000);
  const [settings] = useData("/api/settings");
  if (overview?.statuses) STATUSES = overview.statuses;
  const [r0, r1] = route;
  let view;
  if (!r0) view = html`<${Live} />`;
  else if (r0 === "today") view = html`<${Today} overview=${overview} reload=${reloadOverview} />`;
  else if (r0 === "discovery") view = html`<${Discovery} runId=${r1} />`;
  else if (r0 === "scanner") view = html`<${Scanner} runId=${r1} />`;
  else if (r0 === "prospects") view = html`<${Prospects} key=${location.hash} />`;
  else if (r0 === "company") view = html`<${Company} id=${r1} key=${r1} />`;
  else if (r0 === "outreach") view = html`<${Outreach} draftId=${r1} />`;
  else if (r0 === "inbox") view = html`<${Inbox} />`;
  else if (r0 === "meetings") view = html`<${Meetings} />`;
  else if (r0 === "crm") view = html`<${Crm} />`;
  else if (r0 === "learning") view = html`<${Learning} />`;
  else if (r0 === "agents") view = html`<${Agents} />`;
  else if (r0 === "settings") view = html`<${Settings} />`;
  const panel = useRef(null);
  useEffect(() => panel.current?.scrollTo(0, 0), [r0, r1]);
  return html`<div class="layout"><${Nav} route=${route} overview=${overview} />
    <div class="panel" ref=${panel}><main class="main"><${TopBar} overview=${overview} settings=${settings?.settings} /><div class="view" key=${r0 || "today"}>${view}</div></main></div><${Assistant} route=${route} /><${Toast} /></div>`;
}

// Keyboard: Enter or Space on a focusable clickable row or list item activates it.
document.addEventListener("keydown", (e) => {
  const t = e.target;
  if ((e.key === "Enter" || e.key === " ") && t instanceof HTMLElement && t.matches(".click[tabindex]")) {
    e.preventDefault();
    t.click();
  }
});
/** Hosted on Vercel: the app is behind LIVE_PASSWORD. Locally there is no sign-in. */
function Login({ configured }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (!pw.trim()) return;
    setBusy(true);
    setErr("");
    try {
      await api("/api/login", { method: "POST", body: { password: pw.trim() } });
      location.reload();
    } catch (x) {
      setErr(x.message);
      setBusy(false);
    }
  };
  return html`<main class="login-wrap"><form class="card login" onSubmit=${submit}>
    <h1>Sprinto Growth Ops</h1>
    ${configured
      ? html`<p class="small muted">Enter the password to open the app.</p>
        <label for="pw">Password</label>
        <input id="pw" type="password" autocomplete="current-password" autofocus value=${pw} onInput=${(e) => setPw(e.target.value)} aria-invalid=${err ? "true" : "false"} aria-describedby=${err ? "pw-err" : undefined} />
        ${err && html`<div id="pw-err" class="lint error" role="alert">${err}</div>`}
        <button class="btn primary" type="submit" disabled=${busy} style="margin-top:12px">${busy ? "Signing in…" : "Sign in"}</button>`
      : html`<div class="lint error" role="alert">The app isn't set up yet: add LIVE_PASSWORD in the Vercel project's environment variables, then redeploy.</div>`}
  </form></main>`;
}

const mount = document.getElementById("app");
fetch("/api/session")
  .then((r) => r.json())
  .catch(() => ({ authed: true }))
  .then((s) => render(s.needsLogin && !s.authed ? html`<${Login} configured=${s.configured} />` : html`<${App} />`, mount));
