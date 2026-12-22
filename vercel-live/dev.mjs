// Local preview of the Vercel site: serves the static files and runs api/live.js like Vercel would.
// Run from the app folder: node --env-file=.env vercel-live/dev.mjs  (LIVE_PASSWORD defaults to "local-dev" here only)
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import handler from "./api/live.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
process.env.LIVE_PASSWORD ||= "local-dev";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" };
const PORT = Number(process.env.PORT || 4320);

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/live") {
    const shim = Object.assign(res, {
      status(c) { res.statusCode = c; return shim; },
      json(o) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); return shim; },
    });
    return handler(req, shim);
  }
  const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || rel.startsWith("api/") || rel === "dev.mjs") { res.statusCode = 404; return res.end("Not found"); }
  try {
    const body = await readFile(file);
    res.setHeader("content-type", TYPES[path.extname(file)] || "application/octet-stream");
    res.end(body);
  } catch { res.statusCode = 404; res.end("Not found"); }
}).listen(PORT, () => console.log(`Live page preview on http://localhost:${PORT}`));
