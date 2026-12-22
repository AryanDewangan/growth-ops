// Hiring sources: Greenhouse / Lever / Ashby public job-board APIs, Wellfound company pages, Indeed.
import { fetchJSON, fetchText, FetchError } from "../util/http.ts";
import { stripTags } from "../util/text.ts";

export type Job = { board: string; title: string; url: string; location: string | null; description: string };
export type BoardResult = { source: string; status: "ok" | "not_found" | "blocked" | "robots" | "error" | "skipped"; detail: string; url?: string; jobs: Job[] };

export function detectBoards(links: string[]): { greenhouse: Set<string>; lever: Set<string>; ashby: Set<string>; wellfound: Set<string> } {
  const out = { greenhouse: new Set<string>(), lever: new Set<string>(), ashby: new Set<string>(), wellfound: new Set<string>() };
  for (const href of links) {
    let m;
    if ((m = href.match(/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9_-]+)/i))) out.greenhouse.add(m[1].toLowerCase());
    if ((m = href.match(/boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)/i))) out.greenhouse.add(m[1].toLowerCase());
    if ((m = href.match(/jobs\.(?:eu\.)?lever\.co\/([a-z0-9_.-]+)/i))) out.lever.add(m[1].toLowerCase());
    if ((m = href.match(/jobs\.ashbyhq\.com\/([a-z0-9_.%-]+)/i))) out.ashby.add(decodeURIComponent(m[1]));
    if ((m = href.match(/wellfound\.com\/company\/([a-z0-9_-]+)/i))) out.wellfound.add(m[1].toLowerCase());
  }
  return out;
}

function failure(source: string, e: any, url?: string): BoardResult {
  if (e instanceof FetchError) {
    const status = e.kind === "not_found" ? "not_found" : e.kind === "blocked" ? "blocked" : e.kind === "robots" ? "robots" : "error";
    return { source, status, detail: e.message, url, jobs: [] };
  }
  return { source, status: "error", detail: String(e?.message || e), url, jobs: [] };
}

export async function greenhouse(slugs: string[]): Promise<BoardResult> {
  let last: BoardResult = { source: "greenhouse", status: "not_found", detail: "no board found", jobs: [] };
  for (const slug of slugs) {
    const url = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`;
    try {
      const d: any = await fetchJSON(url);
      const jobs: Job[] = (d.jobs || []).map((j: any) => ({ board: "greenhouse", title: j.title, url: j.absolute_url, location: j.location?.name ?? null, description: stripTags(j.content || "") }));
      return { source: "greenhouse", status: "ok", detail: `${jobs.length} open roles on board "${slug}"`, url: `https://boards.greenhouse.io/${slug}`, jobs };
    } catch (e) {
      last = failure("greenhouse", e, url);
      if (last.status !== "not_found") return last;
    }
  }
  return { ...last, detail: `no Greenhouse board for ${slugs.join(", ")}` };
}

export async function lever(slugs: string[]): Promise<BoardResult> {
  for (const slug of slugs) {
    const url = `https://api.lever.co/v0/postings/${slug}?mode=json`;
    try {
      const d: any = await fetchJSON(url);
      if (!Array.isArray(d)) continue;
      const jobs: Job[] = d.map((j: any) => ({
        board: "lever",
        title: j.text,
        url: j.hostedUrl,
        location: j.categories?.location ?? null,
        description: [j.descriptionPlain, ...(j.lists || []).map((l: any) => `${l.text}: ${stripTags(l.content || "")}`), j.additionalPlain].filter(Boolean).join("\n"),
      }));
      return { source: "lever", status: "ok", detail: `${jobs.length} open roles on board "${slug}"`, url: `https://jobs.lever.co/${slug}`, jobs };
    } catch (e) {
      const f = failure("lever", e, url);
      if (f.status !== "not_found") return f;
    }
  }
  return { source: "lever", status: "not_found", detail: `no Lever board for ${slugs.join(", ")}`, jobs: [] };
}

export async function ashby(slugs: string[]): Promise<BoardResult> {
  for (const slug of slugs) {
    const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`;
    try {
      const d: any = await fetchJSON(url, { timeoutMs: 25000 });
      if (!Array.isArray(d.jobs)) continue;
      const jobs: Job[] = d.jobs.map((j: any) => ({ board: "ashby", title: j.title, url: j.jobUrl, location: j.location ?? null, description: j.descriptionPlain || stripTags(j.descriptionHtml || "") }));
      return { source: "ashby", status: "ok", detail: `${jobs.length} open roles on board "${slug}"`, url: `https://jobs.ashbyhq.com/${slug}`, jobs };
    } catch (e) {
      const f = failure("ashby", e, url);
      if (f.status !== "not_found") return f;
    }
  }
  return { source: "ashby", status: "not_found", detail: `no Ashby board for ${slugs.join(", ")}`, jobs: [] };
}

/** Wellfound company jobs page: reads the page's embedded Apollo state, keeping only this company's listings. */
export async function wellfound(slugs: string[]): Promise<BoardResult> {
  for (const slug of slugs) {
    const url = `https://wellfound.com/company/${slug}/jobs`;
    try {
      const r = await fetchText(url);
      const m = r.body.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      if (!m) continue; // no company profile data at this slug
      const state = findApolloState(JSON.parse(m[1]));
      if (!state) return { source: "wellfound", status: "error", detail: "no job data on page", url, jobs: [] };
      const startupKey = Object.keys(state).find((k) => k.startsWith("Startup:") && state[k]?.slug === slug);
      if (!startupKey) continue;
      const jobs: Job[] = Object.keys(state)
        .filter((k) => k.startsWith("JobListing:") && state[k]?.startup?.__ref === startupKey)
        .map((k) => ({ board: "wellfound", title: state[k].title, url: `https://wellfound.com/jobs/${state[k].id}-${state[k].slug}`, location: (state[k].locationNames || []).join(", ") || null, description: state[k].description ? stripTags(state[k].description) : "" }));
      return { source: "wellfound", status: "ok", detail: `${jobs.length} listings on Wellfound profile "${slug}"`, url, jobs };
    } catch (e) {
      const f = failure("wellfound", e, url);
      if (f.status !== "not_found") return f;
    }
  }
  return { source: "wellfound", status: "not_found", detail: `no Wellfound profile for ${slugs.join(", ")}`, jobs: [] };
}

function findApolloState(o: any, depth = 0): Record<string, any> | null {
  if (!o || typeof o !== "object" || depth > 8) return null;
  const keys = Object.keys(o);
  if (keys.some((k) => k.startsWith("JobListing:") || k.startsWith("Startup:"))) return o;
  for (const k of keys) {
    const f = findApolloState(o[k], depth + 1);
    if (f) return f;
  }
  return null;
}

/** Indeed blocks automated requests; we try once and report the outcome honestly. */
export async function indeed(companyName: string): Promise<BoardResult> {
  const url = `https://www.indeed.com/cmp/${encodeURIComponent(companyName.replace(/\s+/g, "-"))}/jobs`;
  try {
    await fetchText(url);
    return { source: "indeed", status: "error", detail: "page fetched but Indeed job data is rendered client-side; use web research", url, jobs: [] };
  } catch (e) {
    return failure("indeed", e, url);
  }
}
