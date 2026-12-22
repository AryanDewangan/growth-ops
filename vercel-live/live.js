// Read-only Live page for judges: the 8 panels, refreshed every few seconds from /api/live.
// Sending, editing and scanning happen in the Sprinto Growth Ops app itself; its changes reach this page through Supabase.
import { h, render } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";
import htm from "htm";
const html = htm.bind(h);

const POLL_MS = 5000;
const KEY = "sgo-live-pw";
const pretty = (s) => String(s || "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const ago = (s) => {
  if (!s) return "";
  const d = (Date.now() - Date.parse(String(s).includes("T") ? s : String(s).replace(" ", "T") + "Z")) / 1000;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
};
const hrs = (x) => (x == null ? "—" : x < 1 ? `${Math.max(1, Math.round(x * 60))} min` : x < 48 ? `${Math.round(x * 10) / 10} h` : `${Math.round(x / 24)} d`);
const kindLabel = (d) => (d.early ? "early draft" : { initial: "intro email", followup: `follow-up${d.followupNumber ? " " + d.followupNumber : ""}`, scheduling: "meeting times", reply: "reply" }[d.kind] || d.kind);
const SIGNAL = { enterprise: "Enterprise buyer pressure", compliance: "Active compliance intent", growth: "Growth momentum", hiring: "Growth momentum (hiring)", gap: "Certification gap", security: "Security-sensitive buyers", cloud: "Cloud-native stack" };
const Empty = ({ children }) => html`<div class="small muted" style="padding:18px 4px;text-align:center">${children}</div>`;
const Panel = ({ n, title, sub, cls = "", children }) => html`<section class=${"card live-panel " + cls} aria-labelledby=${"lp" + n}>
  <div class="lp-head"><span class="lp-n">${n}</span><div class="lp-title"><h2 id=${"lp" + n}>${title}</h2><div class="small muted">${sub}</div></div></div>
  <div class="lp-body">${children}</div></section>`;

function Login({ onOk, error }) {
  const [pw, setPw] = useState("");
  return html`<main class="login-wrap"><form class="card login" onSubmit=${(e) => { e.preventDefault(); if (pw.trim()) onOk(pw.trim()); }}>
    <h1>Sprinto Growth Ops · Live</h1>
    <p class="small muted">Enter the viewer password to see the live pipeline.</p>
    <label for="pw">Password</label>
    <input id="pw" type="password" autocomplete="current-password" value=${pw} onInput=${(e) => setPw(e.target.value)} aria-invalid=${error ? "true" : "false"} />
    ${error && html`<div class="lint error" role="alert">${error}</div>`}
    <button class="btn primary" type="submit" style="margin-top:12px">View</button>
  </form></main>`;
}

function Draft({ d }) {
  const [open, setOpen] = useState(false);
  const errors = (d.lint || []).filter((i) => i.severity === "error").length;
  return html`<div class=${"ld " + (open ? "open" : "")}>
    <button type="button" class="ld-row" onClick=${() => setOpen(!open)} aria-expanded=${open}>
      <span class=${"badge " + (d.early ? "warn" : d.kind === "followup" ? "info" : "")}>${kindLabel(d)}</span>
      <b>${d.company_name}</b><span class="small muted ld-subj">${d.subject}</span>
      <span class="small muted">${errors ? html`<span style="color:var(--bad)">${errors} issue${errors > 1 ? "s" : ""} · </span>` : ""}${d.changedPct}% changed</span>
    </button>
    ${open && html`<div class="ld-edit">
      <div class="small muted">Written for ${d.contact_name ? html`<b>${d.contact_name}</b> (${d.contact_email})` : "no contact yet"} · <span style="color:var(--warn)">delivered only to <span class="mono">${d.deliverTo}</span> (demo)</span></div>
      <div class="small"><b>${d.subject}</b></div>
      <div class="fu-body">${d.body}</div>
      ${(d.lint || []).map((i) => html`<div class=${"lint " + i.severity}>${i.message}</div>`)}
      <div class="small muted">Edited and sent by the Growth Lead in the app; ${d.changedPct}% differs from the agent's version so far.</div>
    </div>`}
  </div>`;
}

function Live({ v, age }) {
  const c = v.counters, dz = v.disagreement;
  const fit = v.icp.filter((x) => x.decision === "icp_fit").length;
  return html`<main class="live-page">
    <div class="top"><div><h1>Live</h1><div class="sub">Sprinto Growth Ops: everything the agents are doing, on one screen. All emails go only to <span class="mono">${v.deliverTo}</span> (demo).</div></div>
      <div class="live-pill" role="status"><span class="dot"></span>Live · updated ${age < 2 ? "just now" : `${age}s ago`}</div></div>
    <div class="live-grid">
      <${Panel} n="1" title="ICP-fit companies" cls="span2" sub=${`${fit} ICP fit · ${v.icp.length - fit} awaiting review · reasons, sources and contact`}>
        ${!v.icp.length && html`<${Empty}>No qualified companies yet.<//>`}
        <div class="icp-cards">${v.icp.map((co) => html`<div class="icp-card">
          <div class="row" style="justify-content:space-between;gap:8px"><b>${co.name}</b>
            <span class=${"badge " + (co.decision === "icp_fit" ? "ok" : "warn")}>${co.decision === "icp_fit" ? "ICP fit" : "Needs review"} · ${Math.round(co.score ?? 0)}</span></div>
          <div class="small muted">${co.domain}${co.funding ? ` · ${co.funding}` : ""}</div>
          <ul class="reasons">${co.reasons.map((e) => html`<li><span class="small"><b>${SIGNAL[e.signal] || pretty(e.signal)}:</b> “${e.quote}”</span>
            <span class="small muted"> · ${e.url ? html`<a href=${e.url} target="_blank" rel="noopener noreferrer">${pretty(e.source_type)}</a>` : pretty(e.source_type)}${e.verification === "verified" ? " · verified" : ""}</span></li>`)}</ul>
          <div class="icp-contact small">${co.contact
            ? html`<span>${co.contact.full_name} · ${co.contact.title || ""} · <span class="mono">${co.contact.email || "no email"}</span></span> <span class="badge warn">Demo only</span>`
            : html`<span class="muted">No contact yet</span>`}</div>
        </div>`)}</div>
      <//>
      <${Panel} n="2" title="Review and send" sub="The Growth Lead checks, edits and clicks Send (in the app)">
        ${!v.review.length && html`<${Empty}>Nothing waiting for review.<//>`}
        <div class="ld-list">${v.review.map((d) => html`<${Draft} key=${d.id} d=${d} />`)}</div>
      <//>
      <${Panel} n="3" title="Counters" sub="Emails, replies, meetings, reply time">
        <div class="ctr-grid">
          <div class="ctr"><div class="stat">${c.emailsSent}</div><div class="stat-label">Emails sent</div></div>
          <div class="ctr"><div class="stat">${c.replies}</div><div class="stat-label">Replies${c.replyRate != null ? ` · ${c.replyRate}%` : ""}</div></div>
          <div class="ctr"><div class="stat">${c.meetingsBooked}</div><div class="stat-label">Meetings booked</div></div>
          <div class="ctr"><div class="stat">${hrs(c.medianReplyHours)}</div><div class="stat-label">Median reply time${c.repliesTimed ? ` (${c.repliesTimed})` : ""}</div></div>
        </div>
        <div class="small muted" style="margin-top:8px">${c.awaitingReview} draft${c.awaitingReview === 1 ? "" : "s"} waiting for review</div>
      <//>
      <${Panel} n="4" title="Conversations" sub="Every email, updating live">
        ${!v.conversations.length && html`<${Empty}>No emails yet. Sent emails and replies appear here as they happen.<//>`}
        <div class="conv-list">${v.conversations.map((m) => html`<div class="conv">
          <div class="row" style="justify-content:space-between;gap:8px"><span class="small"><span class=${"badge " + (m.direction === "in" ? "ok" : "info")}>${m.direction === "in" ? "← reply" : "→ sent"}</span> <b>${m.company_name}</b></span><span class="small muted">${ago(m.at)}</span></div>
          <div class="small"><b>${m.subject}</b></div>
          <div class="small muted conv-body">${m.body}</div>
          <div class="small muted">${m.direction === "in" ? `from ${m.from_addr}` : `to ${m.to_addr}`}${m.intent ? ` · ${pretty(m.intent)}` : ""}</div>
        </div>`)}</div>
      <//>
      <${Panel} n="5" title="Agent's reading" sub="The label, the reason, the exact words">
        ${!v.readings.length && html`<${Empty}>No replies read yet.<//>`}
        ${v.readings.map((r) => html`<div class="reading">
          <div class="row" style="justify-content:space-between;gap:8px"><span><span class=${"badge " + (r.needsHuman ? "warn" : "violet")}>${pretty(r.label)}</span> <b class="small">${r.company_name}</b></span><span class="small muted">${r.confidence || ""} confidence · ${r.by || ""}</span></div>
          <blockquote>“${r.quote || r.body}”</blockquote>
          <div class="small"><b>Why:</b> ${r.reason}</div>
          <div class="small muted"><b>Did:</b> ${r.needsHuman ? "Waiting for the Growth Lead" : r.action}</div>
        </div>`)}
      <//>
      <${Panel} n="6" title="Action log" sub="Including when it chose to stay silent">
        ${!v.actions.length && html`<${Empty}>No agent activity yet.<//>`}
        <div class="alog">${v.actions.map((l) => html`<div class=${"alog-row " + (l.silent ? "silent" : "") + (l.level === "error" ? " err" : "")}>
          <span class="small muted mono">${ago(l.at)}</span>
          <span class="small"><b>${pretty(l.agent)}</b>${l.company_name ? ` · ${l.company_name}` : ""}${l.silent ? html` <span class="badge">silent</span>` : ""}<br />${l.message}</span>
        </div>`)}</div>
      <//>
      <${Panel} n="7" title="Meetings" sub="Who, when (IST), invite sent">
        ${!v.meetings.length && html`<${Empty}>No meetings yet. Booked 30-minute calls (weekdays, within the HighLevel calendar's 13:30–22:30 IST) appear here.<//>`}
        ${v.meetings.map((m) => html`<div class="mtg">
          <div class="row" style="justify-content:space-between;gap:8px"><b>${m.company_name}</b><span class=${"badge " + (m.status === "booked" ? "ok" : "")}>${pretty(m.status)}</span></div>
          <div class="small">${m.contact_name || "Unknown"} ${m.contact_email ? html`<span class="muted mono">(${m.contact_email})</span>` : ""}</div>
          <div class="small">${m.whenIst || (m.offeredIst.length ? `Offered: ${m.offeredIst.join(" · ")}` : "No time yet")}</div>
          <div class=${"small " + (m.inviteSent ? "" : "muted")}>${m.inviteSent ? `✓ Invite sent (to ${m.deliveredTo}, demo)` : "Invite not sent yet"}</div>
        </div>`)}
      <//>
      <${Panel} n="8" title="Disagreement score" sub="How much the draft differs from the Growth Lead's version">
        <div class="row" style="align-items:baseline;gap:10px"><div class="stat">${dz.score == null ? "—" : `${dz.score}%`}</div>
          <div class="small muted">${dz.n ? `across ${dz.n} reviewed draft${dz.n === 1 ? "" : "s"}${dz.n < 5 ? " (reliable after 5)" : ""}` : "no drafts reviewed yet"}</div></div>
        <div class="small muted" style="margin:4px 0 8px">0% = sent exactly as written · % of words changed · 100% = rejected</div>
        ${dz.n ? html`<div class="small">${dz.sentAsWritten} as written · ${dz.edited} edited · ${dz.rejected} rejected</div>` : null}
        ${dz.recent.map((r) => html`<div class="dz-row"><span class="small">${r.company_name} · ${kindLabel(r)}</span><span class="dz-bar"><span style=${`width:${r.score}%`}></span></span><span class="small mono">${r.score}%</span></div>`)}
        ${v.review.length ? html`<div class="small muted" style="margin-top:8px">Waiting for review: ${v.review.map((d) => `${d.company_name} ${d.changedPct}%`).join(" · ")}</div>` : null}
      <//>
    </div>
    <p class="small muted" style="margin-top:14px">Updates on its own every ${POLL_MS / 1000} seconds. No refresh button. Read-only view; actions happen in the Sprinto Growth Ops app.</p>
  </main>`;
}

function App() {
  const [pw, setPw] = useState(() => sessionStorage.getItem(KEY) || "");
  const [v, setV] = useState(null);
  const [err, setErr] = useState("");
  const [loginErr, setLoginErr] = useState("");
  const [, tick] = useState(0);
  const timer = useRef(null);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!pw) return;
    let stop = false;
    const load = async () => {
      try {
        const r = await fetch("/api/live", { headers: { "x-live-password": pw }, cache: "no-store" });
        const j = await r.json().catch(() => ({}));
        if (stop) return;
        if (r.status === 401) { sessionStorage.removeItem(KEY); setPw(""); setV(null); setLoginErr("Wrong password."); return; }
        if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
        sessionStorage.setItem(KEY, pw);
        setV(j); setErr(""); setLoginErr("");
      } catch (e) { if (!stop) setErr(e.message); }
      if (!stop) timer.current = setTimeout(load, POLL_MS);
    };
    load();
    return () => { stop = true; clearTimeout(timer.current); };
  }, [pw]);
  if (!pw) return html`<${Login} onOk=${setPw} error=${loginErr} />`;
  if (!v) return html`<main class="live-page">${err ? html`<div class="lint error" role="alert">${err}</div>` : html`<${Empty}>Loading…<//>`}</main>`;
  const age = Math.max(0, Math.round((Date.now() - Date.parse(v.at)) / 1000));
  return html`${err && html`<div class="lint warn live-stale" role="status">Couldn't refresh (${err}). Showing the last data; retrying.</div>`}<${Live} v=${v} age=${age} />`;
}

render(html`<${App} />`, document.getElementById("app"));
