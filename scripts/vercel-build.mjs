// Vercel build (Build Output API v3): the dashboard as static files, and the whole API as one
// Node.js function that runs src/server.ts unchanged (Node 24 runs TypeScript directly).
// The agents don't run here: GitHub Actions runs them (src/worker.ts).
import { cpSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, ".vercel", "output");
const fn = path.join(out, "functions", "api.func");
rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "static", "vendor"), { recursive: true });
mkdirSync(fn, { recursive: true });

// 1. Static dashboard (and the three browser libraries it imports).
cpSync(path.join(root, "public"), path.join(out, "static"), { recursive: true });
const vendor = {
  "preact.mjs": "node_modules/preact/dist/preact.mjs",
  "hooks.mjs": "node_modules/preact/hooks/dist/hooks.mjs",
  "htm.mjs": "node_modules/htm/dist/htm.module.js",
};
for (const [name, from] of Object.entries(vendor)) cpSync(path.join(root, from), path.join(out, "static", "vendor", name));

// 2. The API function: source, knowledge base, runtime dependencies.
for (const p of ["src", "knowledge", "package.json"]) cpSync(path.join(root, p), path.join(fn, p), { recursive: true });
const skip = new Set([".bin", ".cache", "@electric-sql", "esbuild", "@esbuild"]);
cpSync(path.join(root, "node_modules"), path.join(fn, "node_modules"), {
  recursive: true,
  dereference: true,
  filter: (src) => !skip.has(path.basename(src)) || path.dirname(src) !== path.join(root, "node_modules"),
});
writeFileSync(path.join(fn, "index.mjs"), 'import handler from "./src/server.ts";\nexport default handler;\n');
writeFileSync(
  path.join(fn, ".vc-config.json"),
  JSON.stringify({ runtime: "nodejs24.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 120 }, null, 2),
);

// 3. Routing: /api/* → the function (original path passed along), everything else static.
const security = { "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" };
writeFileSync(
  path.join(out, "config.json"),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: "/(.*)", headers: security, continue: true },
        { src: "^/api/(.*)$", headers: { "cache-control": "no-store" }, dest: "/api?__path=/api/$1" },
        { handle: "filesystem" },
      ],
    },
    null,
    2,
  ),
);
console.log("Vercel output ready:", existsSync(path.join(fn, "src", "server.ts")) ? "function + static" : "MISSING server");
