// Starts the agent worker on GitHub Actions (.github/workflows/agent-worker.yml) when the
// Growth Lead clicks "Scan for companies" on the hosted app. The worker runs the agents,
// scrapers, inbox checks and follow-ups for the one-hour work window, then stops.
const REPO = process.env.GITHUB_REPO || "AryanDewangan/growth-ops";
const WORKFLOW = "agent-worker.yml";

export function githubWorkerConfigured() {
  return Boolean(process.env.GH_DISPATCH_TOKEN);
}

export async function startGithubWorker(): Promise<{ started: boolean; detail: string }> {
  const token = (process.env.GH_DISPATCH_TOKEN || "").trim();
  if (!token) return { started: false, detail: "GH_DISPATCH_TOKEN isn't set, so the GitHub Actions worker can't be started" };
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME || "main" }),
  });
  if (res.status === 204) return { started: true, detail: "GitHub Actions worker started" };
  const text = await res.text().catch(() => "");
  return { started: false, detail: `GitHub refused to start the worker (${res.status}): ${text.slice(0, 200)}` };
}
