#!/usr/bin/env node
// Every Cloudflare config in this repo must run on Workers Free and add no charge.
//
// loopover.ai is a static site on the Workers Free plan, and the account stays there with nothing billed.
// #10372 deleted the last configs that could not: control-plane/ and packages/discovery-index/ declared
// Containers and Durable Objects, which need Workers Paid. Deleting them proved the tree clean once; nothing
// stopped the next config from declaring them again. This is that stop.
//
// WHAT IT READS (its reach, as a floor). Every wrangler.json, wrangler.jsonc and wrangler.toml git tracks or
// would track, including named variants such as wrangler.vitest.jsonc, and every Wrangler config a workflow or
// composite action under .github/ writes from a `cat > ...wrangler*.json <<TAG` heredoc (deploy-ui-preview
// writes its preview config that way). Each is parsed by wrangler's own reader, so this sees what `wrangler
// deploy` would. Inside a config it checks the top level, every `env.<name>` block and every `previews` block.
// A config assembled any other way at run time is not read.
//
// WHAT IT REFUSES is REFUSED below, each entry with the reason Cloudflare's docs give. What it deliberately
// keeps: D1, KV, Queues, Vectorize, Hyperdrive, Browser Run, Workers AI, Workflows, SQLite-backed Durable
// Objects and Smart Placement all carry a Workers Free allowance, and on Free a request past it fails rather
// than being billed.
//
// `node --experimental-strip-types scripts/check-cloudflare-free-tier.ts [root]` -- root defaults to this repo.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import * as wrangler from "wrangler";

type Scope = Record<string, unknown>;

/** One refused setting: where it is, and why it costs money. */
export type Refusal = { file: string; environment: string; key: string; reason: string };

/** A config as read, labelled by where it came from. */
export type WranglerConfig = { file: string; config: unknown };

type Rule = { key: string; reason: string; refuses: (scope: Scope) => string[] };

// wrangler's raw reader: the parse `wrangler deploy --config <file>` starts from, with wrangler's own TOML and JSONC
// parsers. Typed here because wrangler re-exports it from a package whose types it does not ship.
const readRawConfig = (wrangler as unknown as { experimental_readRawConfig: (args: { config: string }) => { rawConfig: unknown } })
  .experimental_readRawConfig;

const WRANGLER_CONFIG = /^wrangler(?:\.[\w-]+)*\.(?:json|jsonc|toml)$/;
const GITHUB_YAML = /^\.github\/.+\.ya?ml$/;
/** `cat > "<path>/wrangler*.json" <<'TAG'` ... `TAG`, quoted or bare target, as a workflow `run:` block writes it. */
const HEREDOC_CONFIG =
  /cat\s*>\s*(?:"([^"\n]*wrangler[^"\n/]*\.(?:json|jsonc|toml))"|([^\s"]*wrangler[^\s"/]*\.(?:json|jsonc|toml)))\s*<<-?\s*(['"]?)(\w+)\3[^\n]*\n([\s\S]*?)\n[ \t]*\4[ \t]*(?=\n|$)/g;

const KV_DURABLE_OBJECT =
  "A key-value-backed Durable Object needs Workers Paid; Workers Free runs SQLite-backed ones only, declared with " +
  "new_sqlite_classes (developers.cloudflare.com/durable-objects/platform/pricing/).";
const TAIL_WORKERS = "Tail Workers are available on Workers Paid and Enterprise only (developers.cloudflare.com/workers/observability/logs/tail-workers/).";

function isRecord(value: unknown): value is Scope {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Declared with something in it: an empty list or block creates nothing. */
function declared(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return value !== undefined && value !== null && value !== false;
}

function bindingRule(key: string, reason: string): Rule {
  return { key, reason, refuses: (scope) => (declared(scope[key]) ? [key] : []) };
}

/** Each Workers Paid-only or billed setting, with the reason from Cloudflare's docs. */
export const REFUSED: readonly Rule[] = [
  bindingRule("containers", "Containers run on Workers Paid only; Workers Free has no Containers allowance (developers.cloudflare.com/containers/platform/pricing/)."),
  {
    key: "migrations[].new_classes",
    reason: KV_DURABLE_OBJECT,
    refuses: (scope) =>
      Array.isArray(scope.migrations)
        ? scope.migrations.flatMap((migration: unknown, index) => (isRecord(migration) && declared(migration.new_classes) ? [`migrations[${index}].new_classes`] : []))
        : [],
  },
  {
    // The declarative form of the same choice: `exports.<Class>.storage` replaces the migrations array.
    key: "exports.<class>.storage",
    reason: KV_DURABLE_OBJECT,
    refuses: (scope) =>
      isRecord(scope.exports)
        ? Object.entries(scope.exports).flatMap(([name, entry]) => (isRecord(entry) && entry.storage === "legacy-kv" ? [`exports.${name}.storage`] : []))
        : [],
  },
  bindingRule(
    "r2_buckets",
    "R2 bills storage and operations past its monthly free allowance on every Workers plan and needs a payment method on file (developers.cloudflare.com/r2/pricing/).",
  ),
  bindingRule("tail_consumers", TAIL_WORKERS),
  bindingRule("streaming_tail_consumers", TAIL_WORKERS),
  {
    key: "logpush",
    reason: "Workers Trace Events Logpush is available on Workers Paid only and billed per request (developers.cloudflare.com/workers/platform/pricing/).",
    refuses: (scope) => (scope.logpush === true ? ["logpush"] : []),
  },
  {
    key: "limits.cpu_ms",
    reason: "A CPU limit is a Standard usage model setting, which is Workers Paid; Workers Free has a fixed 10 ms (developers.cloudflare.com/workers/wrangler/configuration/#limits).",
    refuses: (scope) => (isRecord(scope.limits) && scope.limits.cpu_ms !== undefined ? ["limits.cpu_ms"] : []),
  },
  {
    key: "limits.subrequests",
    reason: "Workers Free allows at most 50 subrequests per invocation; a higher limit needs Workers Paid (developers.cloudflare.com/workers/wrangler/configuration/#limits).",
    refuses: (scope) => (isRecord(scope.limits) && typeof scope.limits.subrequests === "number" && scope.limits.subrequests > 50 ? ["limits.subrequests"] : []),
  },
  bindingRule(
    "dispatch_namespaces",
    "Dispatch namespaces are Workers for Platforms, a paid plan, and are not available on Workers Free (developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/).",
  ),
  bindingRule("worker_loaders", "Dynamic Workers are available on Workers Paid only (developers.cloudflare.com/dynamic-workers/pricing/)."),
  bindingRule("artifacts", "Artifacts are available on Workers Paid only (developers.cloudflare.com/artifacts/platform/pricing/)."),
];

/** The top level, every `env.<name>` block, and the `previews` block of each, labelled as Wrangler names them. */
export function configScopes(config: unknown): Array<[environment: string, scope: Scope]> {
  if (!isRecord(config)) return [];
  const scopes: Array<[string, Scope]> = [];
  const add = (environment: string, scope: Scope): void => {
    scopes.push([environment, scope]);
    if (isRecord(scope.previews)) scopes.push([environment === "top level" ? "previews" : `${environment}.previews`, scope.previews]);
  };
  add("top level", config);
  if (isRecord(config.env)) {
    for (const [name, block] of Object.entries(config.env)) if (isRecord(block)) add(`env.${name}`, block);
  }
  return scopes;
}

/** PURE. Every refused setting in one parsed config. */
export function findRefusals({ file, config }: WranglerConfig): Refusal[] {
  return configScopes(config).flatMap(([environment, scope]) =>
    REFUSED.flatMap((rule) => rule.refuses(scope).map((key) => ({ file, environment, key, reason: rule.reason }))),
  );
}

/** Read a Wrangler config file the way wrangler does. Throws wrangler's ParseError on a config it cannot read. */
export function readWranglerConfig(path: string): unknown {
  return readRawConfig({ config: path }).rawConfig;
}

/** PURE. Every Wrangler config a workflow file writes from a heredoc, as its target path and body. */
export function heredocConfigs(text: string): Array<{ target: string; body: string }> {
  return [...text.matchAll(HEREDOC_CONFIG)].map((match) => ({ target: (match[1] ?? match[2])!, body: match[5]! }));
}

/** Parse a heredoc body with wrangler's reader for its target's format, through a scratch file. */
function readHeredocConfig(target: string, body: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), "cloudflare-free-tier-"));
  try {
    const path = join(dir, `wrangler${target.slice(target.lastIndexOf("."))}`);
    writeFileSync(path, body);
    return readWranglerConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every Wrangler config under `root`: the files git tracks or would track, then the heredocs under .github/. */
export function collectWranglerConfigs(root: string): WranglerConfig[] {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "" && existsSync(join(root, file)));
  const configs: WranglerConfig[] = files
    .filter((file) => WRANGLER_CONFIG.test(basename(file)))
    .map((file) => ({ file, config: readWranglerConfig(join(root, file)) }));
  for (const file of files.filter((path) => GITHUB_YAML.test(path))) {
    for (const { target, body } of heredocConfigs(readFileSync(join(root, file), "utf8"))) {
      configs.push({ file: `${file} (writes ${target})`, config: readHeredocConfig(target, body) });
    }
  }
  return configs;
}

function main(): void {
  const root = process.argv[2] ?? join(fileURLToPath(new URL(".", import.meta.url)), "..");
  const configs = collectWranglerConfigs(root);
  if (configs.length === 0) {
    console.error("cloudflare-free-tier: found no Wrangler config to read, so this check can verify nothing -- it fails rather than passing silently.");
    process.exit(1);
  }
  const refusals = configs.flatMap(findRefusals);
  if (refusals.length > 0) {
    console.error(`cloudflare-free-tier: ${refusals.length} Workers Paid-only or billed setting(s). Every Cloudflare config here must run on Workers Free at no charge.\n`);
    for (const { file, environment, key, reason } of refusals) console.error(`  ${file}  [${environment}]  ${key}\n    ${reason}\n`);
    console.error("  Fix: remove the setting, or replace it with a Workers Free equivalent (for a Durable Object, new_sqlite_classes).");
    process.exit(1);
  }
  console.log(`cloudflare-free-tier: OK -- ${configs.length} Wrangler config(s) read, none declares a Workers Paid-only or billed setting.`);
  for (const { file } of configs) console.log(`  ${file}`);
}

if (process.argv[1]?.endsWith("check-cloudflare-free-tier.ts")) main();
