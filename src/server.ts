// Generic live DAG viewer HTTP + SSE server.
// Run with:
//   node src/server.ts --plan <path/to/plan_dag.md> [--repo <dir>] [--port 4317] [--host 127.0.0.1] [--title <title>]

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildPlanState } from "./plan.ts";
import { Layouts, layoutInWorker } from "./layout.ts";
import type { Graph, Layout } from "./layout.ts";

const here = import.meta.dirname;
const run = promisify(execFile);

export interface ServerConfig {
  planPath: string;
  repoDir: string;
  port: number;
  host: string;
  title: string;
  cachePath: string;
}

export interface AppInstance {
  server: Server;
  close: () => Promise<void>;
  config: ServerConfig;
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ServerConfig | { help: true } {
  let plan = env.DAG_PLAN ?? "";
  let repo = env.DAG_REPO ?? "";
  let port = Number(env.PORT ?? 4317);
  let host = env.HOST ?? "127.0.0.1";
  let title = env.DAG_TITLE ?? "";
  let cache = env.DAG_CACHE ?? "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") return { help: true };
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--plan") plan = next();
    else if (arg === "--repo") repo = next();
    else if (arg === "--port") port = Number(next());
    else if (arg === "--host") host = next();
    else if (arg === "--title") title = next();
    else if (arg === "--cache") cache = next();
    else throw new Error(`unknown option: ${arg}`);
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${port}`);
  }

  if (plan === "") {
    if (repo !== "" && existsSync(join(repo, "docs/plan_dag.md"))) {
      plan = join(repo, "docs/plan_dag.md");
    } else if (existsSync(resolve(process.cwd(), "docs/plan_dag.md"))) {
      plan = resolve(process.cwd(), "docs/plan_dag.md");
    } else {
      plan = resolve(here, "../examples/sample_plan_dag.md");
    }
  }
  const planPath = resolve(plan);
  const repoDir = repo !== "" ? resolve(repo) : "";
  const cachePath = cache !== ""
    ? resolve(cache)
    : join(
        tmpdir(),
        `make-no-mistakes-cache-${createHash("sha256").update(planPath).digest("hex").slice(0, 12)}.json`,
      );

  return { planPath, repoDir, port, host, title, cachePath };
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function readText(path: string): Promise<string> {
  if (path === "") return "";
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

async function gitIn(dir: string, ...args: string[]): Promise<string | null> {
  if (dir === "") return null;
  try {
    return (await run("git", ["-C", dir, ...args])).stdout.trim();
  } catch {
    return null;
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

export async function createAppServer(config: ServerConfig): Promise<AppInstance> {
  const listeners = new Set<ServerResponse>();
  const watchers: FSWatcher[] = [];
  let changeTimer: ReturnType<typeof setTimeout> | null = null;

  function notifyChanged(): void {
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      changeTimer = null;
      for (const res of listeners) res.write("data: change\n\n");
    }, 200);
  }

  function watchNames(dir: string, names: string[]): void {
    if (dir === "" || !existsSync(dir)) return;
    try {
      const w = watch(dir, (_, name) => {
        if (name !== null && names.includes(String(name))) notifyChanged();
      });
      watchers.push(w);
    } catch {
      // Non-fatal: polling fallback below still detects file changes.
    }
  }

  watchNames(dirname(config.planPath), [basename(config.planPath)]);
  if (config.repoDir !== "") {
    watchNames(join(config.repoDir, ".git"), ["packed-refs", "HEAD"]);
    watchNames(join(config.repoDir, ".git/refs/heads"), ["main", "master"]);
    watchNames(join(config.repoDir, ".git/refs/remotes/origin"), ["main", "master"]);
  }

  let lastPlanSig = "";
  const pollTimer = setInterval(async () => {
    try {
      const s = await stat(config.planPath);
      const sig = `${s.mtimeMs}:${s.size}`;
      if (lastPlanSig !== "" && sig !== lastPlanSig) notifyChanged();
      lastPlanSig = sig;
    } catch {
      // Ignore transient atomic-replace window.
    }
  }, 2000);
  pollTimer.unref();

  const pingTimer = setInterval(() => {
    for (const res of listeners) res.write(": ping\n\n");
  }, 25_000);
  pingTimer.unref();

  const saved: Record<string, Layout> = JSON.parse(
    await readFile(config.cachePath, "utf8").catch(() => "{}"),
  );
  const layouts = new Layouts(
    async (g, prev) => {
      const t0 = Date.now();
      const l = await layoutInWorker(g, prev);
      console.log(`${new Date().toISOString()} layout (${g.nodes.length} nodes) finished in ${Date.now() - t0} ms`);
      return l;
    },
    saved,
    (done) => {
      notifyChanged();
      void mkdir(dirname(config.cachePath), { recursive: true })
        .then(() => writeFile(config.cachePath, JSON.stringify(done)))
        .catch(() => {});
    },
  );

  async function buildState() {
    const [planMd, loadavg, branch, head, origin, ahead] = await Promise.all([
      readText(config.planPath),
      readText("/proc/loadavg"),
      gitIn(config.repoDir, "rev-parse", "--abbrev-ref", "HEAD"),
      gitIn(config.repoDir, "rev-parse", "--short", "HEAD"),
      gitIn(config.repoDir, "rev-parse", "--short", "origin/main"),
      gitIn(config.repoDir, "rev-list", "--count", "origin/main..HEAD"),
    ]);
    const built = buildPlanState(planMd, config.title);
    return {
      now: Date.now(),
      title: built.title,
      statusMarkdown: built.statusMarkdown,
      statusHtml: built.statusHtml,
      summary: built.summary,
      nodes: built.nodes,
      problems: built.problems,
      machine: {
        load: loadavg ? loadavg.split(" ").slice(0, 3).join(" ") : "",
        branch,
        head,
        origin,
        ahead: ahead !== null ? Number(ahead) : 0,
      },
    };
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (type: string, body: string, status = 200) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    try {
      switch (url.pathname) {
        case "/": {
          const planMd = await readText(config.planPath);
          const pageTitle = buildPlanState(planMd, config.title).title;
          const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(pageTitle)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/style.css"></head>
<body><script type="module" src="/client.js"></script></body></html>`;
          return send("text/html; charset=utf-8", html);
        }
        case "/style.css":
          return send("text/css; charset=utf-8", await readFile(join(here, "style.css"), "utf8"));
        case "/client.js":
        case "/viewport.js": {
          const file = url.pathname === "/client.js" ? "client.ts" : "viewport.ts";
          return send(
            "text/javascript; charset=utf-8",
            stripTypeScriptTypes(await readFile(join(here, file), "utf8")),
          );
        }
        case "/api/events":
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          res.write("retry: 2000\n\n");
          listeners.add(res);
          req.on("close", () => listeners.delete(res));
          return;
        case "/api/state":
          return send("application/json", JSON.stringify(await buildState()));
        case "/api/layout": {
          if (req.method === "GET") {
            return send(
              "application/json",
              JSON.stringify(layouts.status(url.searchParams.get("mode") ?? "compound")),
            );
          }
          if (req.method === "POST") {
            const { mode, graph } = JSON.parse(await readBody(req)) as {
              mode: string;
              graph: Graph;
            };
            return send("application/json", JSON.stringify(layouts.request(mode, graph)));
          }
          return send("text/plain", "method not allowed", 405);
        }
        default:
          return send("text/plain", "not found", 404);
      }
    } catch (err) {
      return send("text/plain", String(err), 500);
    }
  });

  const close = () =>
    new Promise<void>((resolveClose) => {
      clearInterval(pollTimer);
      clearInterval(pingTimer);
      if (changeTimer) clearTimeout(changeTimer);
      for (const w of watchers) w.close();
      for (const res of listeners) res.end();
      listeners.clear();
      server.close(() => resolveClose());
    });

  return { server, close, config };
}

const USAGE = `Usage: node src/server.ts [options]

Options:
  --plan <path>   Path to plan_dag.md (env: DAG_PLAN)
  --repo <path>   Optional git repository root for live HEAD/origin badge (env: DAG_REPO)
  --port <num>    HTTP listen port, default 4317 (env: PORT)
  --host <addr>   HTTP bind address, default 127.0.0.1 (env: HOST)
  --title <text>  Optional page title override; defaults to H1 of plan_dag.md (env: DAG_TITLE)
  --cache <path>  Optional layout cache JSON path (env: DAG_CACHE)
  -h, --help      Show this help text
`;

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if ("help" in parsed) {
    console.log(USAGE);
    process.exit(0);
  }
  const app = await createAppServer(parsed);
  app.server.listen(parsed.port, parsed.host, () => {
    console.log(`http://${parsed.host}:${parsed.port}/  (plan: ${parsed.planPath})`);
  });
}
