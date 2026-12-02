// Renders every page of the built site to static HTML in dist/client, so loopover.ai is served by Cloudflare
// Workers static assets alone (wrangler.jsonc has no `main`): no Worker script runs per request.
//
// Why a crawl: the app is a TanStack Start SSR build (Nitro, cloudflare-module preset). Nitro's own prerenderer
// renders nothing under @lovable.dev/vite-tanstack-config, and TanStack Start's needs a Node server bundle the
// Cloudflare preset does not produce. So this runs the BUILT Worker in workerd -- several `wrangler dev --local`
// instances, since each renders one request at a time -- and fetches every page from it: every static route in
// src/routes, every docs page in content/docs, every operation in public/openapi.json, and every internal link
// those pages render. A page is written as <path>.html (/ as index.html), which Workers' default html_handling
// serves at <path> with no redirect, and an unknown path's render becomes 404.html for not_found_handling.
//
// sitemap.xml is written from the same crawl (src/lib/sitemap.ts): every rendered page's canonical URL, so the
// sitemap lists exactly the pages the site serves and cannot drift from them.
//
// Any internal link that does not render, or a page that embeds the local origin, fails the run: a link to a
// removed page cannot ship.
//
// On success dist/server/wrangler.json -- Nitro's generated deploy config, which every way of deploying the
// built output reads (`wrangler deploy --config dist/server/wrangler.json`, or a bare `wrangler deploy` through
// Nitro's .wrangler/deploy redirect) -- is replaced by wrangler.jsonc's static-assets config, so deploying the
// build output can only ever publish the static site. Nitro's original is kept as wrangler.ssr.json, which a
// rerun renders from.
//
// Usage, from apps/loopover-ui after `npm run build`: npm run prerender
import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { canonicalUrlOf, sitemapXml } from "../src/lib/sitemap.ts";

const APP_DIR = resolve(import.meta.dirname, "..");
const CLIENT_DIR = join(APP_DIR, "dist/client");
const SERVER_DIR = join(APP_DIR, "dist/server");
const GENERATED_CONFIG = join(SERVER_DIR, "wrangler.json");
const SSR_CONFIG = join(SERVER_DIR, "wrangler.ssr.json");
const DEV_CONFIG = join(SERVER_DIR, "wrangler.prerender.json");

const ORIGINS = Math.max(1, Number(process.env.PRERENDER_ORIGINS ?? 4));
const PER_ORIGIN = 2; // in flight per workerd: one renders while the next request is parsed
// Far from 8787, the wrangler default the self-hosting docs quote, so a page that documents it is not read as one
// that rendered the prerender's own origin into itself.
const BASE_PORT = 47_870;
const BASE_INSPECTOR_PORT = 9230;
const READY_TIMEOUT_MS = 180_000;
const NOT_FOUND_PROBE = "/__prerender-not-found__";
// An href with a file extension is an asset (css, js, png, json, xml, webmanifest...), not a page.
const ASSET_PATH = /\.[a-z0-9]+$/i;

type WranglerConfig = {
  main?: string;
  name?: string;
  compatibility_date?: string;
  assets?: { binding?: string; directory?: string; [key: string]: unknown };
  [key: string]: unknown;
};

/** wrangler.jsonc carries only full-line `//` comments and trailing commas. */
function parseJsonc(text: string): unknown {
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"));
}

function readJson(path: string): WranglerConfig {
  return JSON.parse(readFileSync(path, "utf8")) as WranglerConfig;
}

/** Nitro's SSR config: a fresh build's dist/server/wrangler.json, or the copy a previous run kept. */
function ssrConfig(): WranglerConfig {
  if (existsSync(GENERATED_CONFIG) && readJson(GENERATED_CONFIG).main) {
    copyFileSync(GENERATED_CONFIG, SSR_CONFIG);
  }
  if (!existsSync(SSR_CONFIG)) {
    throw new Error(`no built Worker config at ${GENERATED_CONFIG}; run \`npm run build\` first`);
  }
  const config = readJson(SSR_CONFIG);
  if (!config.main || !existsSync(join(SERVER_DIR, config.main))) {
    throw new Error(`${SSR_CONFIG} does not name a built Worker entry`);
  }
  return config;
}

/** The SSR Worker for `wrangler dev`: Nitro's config minus everything that only matters when deployed. */
function writeDevConfig(ssr: WranglerConfig): void {
  const config: WranglerConfig = { ...ssr, name: `${ssr.name ?? "loopover-ui"}-prerender` };
  for (const key of ["$schema", "routes", "route", "vars", "workers_dev", "preview_urls"]) {
    delete config[key];
  }
  config.assets = {
    binding: ssr.assets?.binding ?? "ASSETS",
    directory: relative(SERVER_DIR, CLIENT_DIR),
  };
  writeFileSync(DEV_CONFIG, `${JSON.stringify(config, null, 2)}\n`);
}

/** wrangler.jsonc's static-assets config, with its asset directory re-based onto dist/server. */
function staticDeployConfig(): WranglerConfig {
  const config = parseJsonc(
    readFileSync(join(APP_DIR, "wrangler.jsonc"), "utf8"),
  ) as WranglerConfig;
  if (config.main) {
    throw new Error("wrangler.jsonc must not name a Worker `main`: the site is static");
  }
  if (!config.assets?.directory) throw new Error("wrangler.jsonc has no assets.directory");
  if (resolve(APP_DIR, config.assets.directory) !== CLIENT_DIR) {
    throw new Error(`wrangler.jsonc's assets.directory must be ${relative(APP_DIR, CLIENT_DIR)}`);
  }
  delete config.$schema;
  return {
    ...config,
    assets: { ...config.assets, directory: relative(SERVER_DIR, CLIENT_DIR) },
  };
}

function startOrigin(
  index: number,
  persistRoot: string,
): { origin: string; child: ChildProcess; log: string } {
  const port = BASE_PORT + index;
  const log = join(persistRoot, `wrangler-dev-${index}.log`);
  const out = openSync(log, "w");
  const child = spawn(
    "npx",
    [
      "wrangler",
      "dev",
      "--config",
      DEV_CONFIG,
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(BASE_INSPECTOR_PORT + index),
      "--persist-to",
      join(persistRoot, `state-${index}`),
    ],
    {
      cwd: APP_DIR,
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" },
    },
  );
  child.unref();
  return { origin: `http://127.0.0.1:${port}`, child, log };
}

function stopOrigin(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM"); // the whole group: npx, wrangler and its workerd
  } catch {
    // already gone
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitReady(origin: string, child: ChildProcess, log: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(new URL("/", origin), { redirect: "manual" });
      await response.body?.cancel();
      if (response.status === 200) return;
    } catch {
      // not listening yet
    }
    await sleep(1000);
  }
  const tail = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-60).join("\n") : "";
  throw new Error(`wrangler dev at ${origin} never served / (exit ${child.exitCode}):\n${tail}`);
}

/** The pages the site is known to have, before any link is followed. */
function seedPaths(): string[] {
  const paths = new Set<string>(["/"]);
  // Every static file route (src/routes/a.b.tsx is /a/b, a.index.tsx is /a); `$` segments come from content.
  for (const file of readdirSync(join(APP_DIR, "src/routes"))) {
    const name = file.endsWith(".tsx") ? file.slice(0, -".tsx".length) : null;
    if (!name || name.endsWith(".test") || name.startsWith("__") || name.includes("$")) continue;
    const segments = name
      .replace(/(^|\.)index$/, "")
      .split(".")
      .filter(Boolean);
    paths.add(`/${segments.join("/")}`);
  }
  for (const file of readdirSync(join(APP_DIR, "content/docs"))) {
    if (file.endsWith(".mdx")) paths.add(`/docs/${file.slice(0, -".mdx".length)}`);
  }
  // Same slug as src/lib/openapi.ts's build(): slugify(`${method}-${path}`).
  const spec = JSON.parse(readFileSync(join(APP_DIR, "public/openapi.json"), "utf8")) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      if (!item[method]) continue;
      const slug = `${method}-${path}`
        .toLowerCase()
        .replace(/[{}]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      paths.add(`/api/${slug}`);
    }
  }
  return [...paths];
}

/** A same-site page path, or null for anything that is not one. */
function normalize(href: string): string | null {
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  let path = href.split(/[?#]/, 1)[0]!;
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (ASSET_PATH.test(path)) return null;
  return path || "/";
}

function linksIn(html: string): string[] {
  const links: string[] = [];
  for (const match of html.matchAll(/\shref="([^"]*)"/g)) {
    const path = normalize(match[1]!.replaceAll("&amp;", "&"));
    if (path) links.push(path);
  }
  return links;
}

/** dist/client-relative file for a page path; null if the path could escape the directory. */
function fileFor(path: string): string | null {
  if (path === "/") return "index.html";
  const clean = decodeURIComponent(path).replace(/^\/+/, "");
  if (clean.split("/").some((part) => part === ".." || part === "." || part === "")) return null;
  return `${clean}.html`;
}

async function main(): Promise<void> {
  if (!existsSync(CLIENT_DIR)) throw new Error(`no client build at ${CLIENT_DIR}`);
  const deploy = staticDeployConfig();
  writeDevConfig(ssrConfig());

  const persistRoot = mkdtempSync(join(tmpdir(), "loopover-prerender-"));
  const servers = Array.from({ length: ORIGINS }, (_, index) => startOrigin(index, persistRoot));
  const stopAll = () => servers.forEach(({ child }) => stopOrigin(child));
  process.on("exit", stopAll);
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));

  const failures: string[] = [];
  const sitemapUrls = new Set<string>();
  let written = 0;
  try {
    await Promise.all(servers.map(({ origin, child, log }) => waitReady(origin, child, log)));
    const origins = servers.map(({ origin }) => origin);
    const hosts = origins.map((origin) => new URL(origin).host);

    const seeds = seedPaths();
    const seen = new Set<string>(seeds);
    const queue = [...seeds];
    const linkedFrom = new Map<string, string>();
    let active = 0;

    const render = async (path: string, origin: string): Promise<void> => {
      const response = await fetch(new URL(path, origin), { redirect: "manual" });
      const type = response.headers.get("content-type") ?? "";
      if (response.status !== 200 || !type.includes("text/html")) {
        await response.body?.cancel();
        const from = linkedFrom.get(path);
        failures.push(`${response.status} ${path}${from ? ` (linked from ${from})` : ""}`);
        return;
      }
      const html = await response.text();
      if (hosts.some((host) => html.includes(host))) {
        failures.push(`origin-bound ${path}: the page embeds the local prerender origin`);
        return;
      }
      for (const link of linksIn(html)) {
        if (seen.has(link)) continue;
        seen.add(link);
        linkedFrom.set(link, path);
        queue.push(link);
      }
      const file = fileFor(path);
      if (!file) {
        failures.push(`unsafe path ${path}`);
        return;
      }
      try {
        sitemapUrls.add(canonicalUrlOf(path, html));
      } catch (error) {
        failures.push(`canonical ${path}: ${(error as Error).message}`);
        return;
      }
      mkdirSync(dirname(join(CLIENT_DIR, file)), { recursive: true });
      writeFileSync(join(CLIENT_DIR, file), html);
      written += 1;
    };

    // Each workerd renders one request at a time, so the queue is shared across origins with a few in flight
    // on each. A request that cannot connect is retried once on the next origin before it counts as a failure.
    // A worker that finds the queue empty waits while any other render is still able to add links to it.
    await Promise.all(
      origins.flatMap((origin, index) =>
        Array.from({ length: PER_ORIGIN }, async () => {
          const fallback = origins[(index + 1) % origins.length]!;
          for (;;) {
            const path = queue.shift();
            if (path === undefined) {
              if (active === 0) return;
              await sleep(25);
              continue;
            }
            active += 1;
            try {
              await render(path, origin);
            } catch {
              try {
                await render(path, fallback);
              } catch (error) {
                failures.push(`error ${path}: ${(error as Error).message}`);
              }
            } finally {
              active -= 1;
            }
          }
        }),
      ),
    );

    const notFound = await fetch(new URL(NOT_FOUND_PROBE, origins[0]!), { redirect: "manual" });
    const notFoundHtml = await notFound.text();
    if (![200, 404].includes(notFound.status) || !notFoundHtml.includes("Page not found")) {
      failures.push(
        `${notFound.status} ${NOT_FOUND_PROBE}: no not-found page to write as 404.html`,
      );
    } else {
      writeFileSync(join(CLIENT_DIR, "404.html"), notFoundHtml);
    }

    writeFileSync(join(CLIENT_DIR, "sitemap.xml"), sitemapXml(sitemapUrls));
    console.log(
      `prerender: ${written} pages written (${seeds.length} seeded, ${seen.size} discovered), ` +
        `${sitemapUrls.size} canonical URLs in sitemap.xml`,
    );
  } finally {
    stopAll();
    rmSync(DEV_CONFIG, { force: true });
  }

  if (failures.length > 0) {
    console.error(`prerender: ${failures.length} page(s) did not render:`);
    for (const line of failures.slice(0, 50)) console.error(`  ${line}`);
    process.exit(1);
  }
  if (
    !existsSync(join(CLIENT_DIR, "index.html")) ||
    !existsSync(join(CLIENT_DIR, "404.html")) ||
    !existsSync(join(CLIENT_DIR, "sitemap.xml"))
  ) {
    console.error("prerender: index.html, 404.html or sitemap.xml was not written");
    process.exit(1);
  }
  writeFileSync(GENERATED_CONFIG, `${JSON.stringify(deploy, null, 2)}\n`);
  console.log(
    `prerender: ${relative(APP_DIR, GENERATED_CONFIG)} now deploys dist/client as static assets`,
  );
}

await main();
