import { describe, expect, it } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REFUSED,
  collectWranglerConfigs,
  configScopes,
  findRefusals,
  heredocConfigs,
  readWranglerConfig,
} from "../../scripts/check-cloudflare-free-tier";

// loopover.ai runs on Workers Free with nothing billed. #10372 removed the configs that declared Containers, which
// run only on Workers Paid; this check is what keeps the next config from bringing Workers Paid back. A green run is no
// evidence a check can fail, so every refusal below is proved on a fixture first.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "check-cloudflare-free-tier.ts");

const keys = (config: unknown) => findRefusals({ file: "fixture", config }).map(({ environment, key }) => `${environment}: ${key}`);

function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cloudflare-free-tier-test-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe("findRefusals", () => {
  it("REFUSES a containers block -- the Workers Paid-only object #10372 removed", () => {
    expect(findRefusals({ file: "control-plane/wrangler.jsonc", config: { name: "x", containers: [{ class_name: "Box", image: "./Dockerfile" }] } })).toEqual([
      { file: "control-plane/wrangler.jsonc", environment: "top level", key: "containers", reason: expect.stringContaining("Workers Paid only") },
    ]);
  });

  it("REFUSES a key-value-backed Durable Object and keeps the SQLite-backed one", () => {
    const durableObjects = { bindings: [{ name: "LOCK", class_name: "Lock" }] };
    expect(keys({ durable_objects: durableObjects, migrations: [{ tag: "v1", new_sqlite_classes: ["Ok"] }, { tag: "v2", new_classes: ["Lock"] }] })).toEqual([
      "top level: migrations[1].new_classes",
    ]);
    expect(keys({ durable_objects: durableObjects, migrations: [{ tag: "v1", new_sqlite_classes: ["Lock"] }] })).toEqual([]);
    // The declarative `exports` form makes the same choice through `storage`.
    expect(keys({ exports: { Lock: { type: "durable-object", storage: "legacy-kv" }, Ok: { type: "durable-object", storage: "sqlite" } } })).toEqual([
      "top level: exports.Lock.storage",
    ]);
  });

  it("each rule refuses its own setting and nothing else", () => {
    // rule key -> a config that trips it, and the key the refusal names.
    const fixtures: Record<string, [Record<string, unknown>, string]> = {
      containers: [{ containers: [{ class_name: "Box" }] }, "containers"],
      "migrations[].new_classes": [{ migrations: [{ tag: "v1", new_classes: ["Lock"] }] }, "migrations[0].new_classes"],
      "exports.<class>.storage": [{ exports: { Lock: { type: "durable-object", storage: "legacy-kv" } } }, "exports.Lock.storage"],
      r2_buckets: [{ r2_buckets: [{ binding: "B", bucket_name: "b" }] }, "r2_buckets"],
      tail_consumers: [{ tail_consumers: [{ service: "tail" }] }, "tail_consumers"],
      streaming_tail_consumers: [{ streaming_tail_consumers: [{ service: "tail" }] }, "streaming_tail_consumers"],
      logpush: [{ logpush: true }, "logpush"],
      "limits.cpu_ms": [{ limits: { cpu_ms: 50 } }, "limits.cpu_ms"],
      "limits.subrequests": [{ limits: { subrequests: 51 } }, "limits.subrequests"],
      dispatch_namespaces: [{ dispatch_namespaces: [{ binding: "D", namespace: "n" }] }, "dispatch_namespaces"],
      worker_loaders: [{ worker_loaders: [{ binding: "LOADER" }] }, "worker_loaders"],
      artifacts: [{ artifacts: [{ binding: "A", namespace: "default" }] }, "artifacts"],
    };
    // Held as a set against the rule table, so a rule added without a fixture fails here instead of going unproved.
    expect(Object.keys(fixtures).sort()).toEqual(REFUSED.map((rule) => rule.key).sort());
    for (const [ruleKey, [config, refusedKey]] of Object.entries(fixtures)) {
      expect(keys(config), ruleKey).toEqual([`top level: ${refusedKey}`]);
    }
  });

  it("keeps everything Workers Free covers without a charge", () => {
    expect(
      keys({
        name: "free",
        main: "src/index.ts",
        d1_databases: [{ binding: "DB", database_name: "d", database_id: "id" }],
        kv_namespaces: [{ binding: "KV", id: "id" }],
        queues: { producers: [{ queue: "q", binding: "Q" }], consumers: [{ queue: "q" }] },
        vectorize: [{ binding: "V", index_name: "i" }],
        hyperdrive: [{ binding: "H", id: "id" }],
        browser: { binding: "BROWSER" },
        ai: { binding: "AI" },
        workflows: [{ name: "w", binding: "W", class_name: "W" }],
        durable_objects: { bindings: [{ name: "RL", class_name: "RateLimiter" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["RateLimiter"] }],
        placement: { mode: "smart" },
        logpush: false,
        limits: { subrequests: 50 },
        containers: [],
        r2_buckets: [],
      }),
    ).toEqual([]);
  });

  it("checks every env.<name> block and every previews block, naming where it found the setting", () => {
    const config = {
      name: "x",
      previews: { tail_consumers: [{ service: "t" }] },
      env: { staging: { r2_buckets: [{ binding: "B", bucket_name: "b" }], previews: { logpush: true } }, production: { name: "x" } },
    };
    expect(configScopes(config).map(([environment]) => environment)).toEqual(["top level", "previews", "env.staging", "env.staging.previews", "env.production"]);
    expect(keys(config)).toEqual(["previews: tail_consumers", "env.staging: r2_buckets", "env.staging.previews: logpush"]);
  });
});

describe("reading configs the way wrangler does", () => {
  it("reads JSONC with comments and trailing commas, and TOML environments", () => {
    const dir = scratch({
      "a/wrangler.jsonc": '{\n  // a comment\n  "name": "a",\n  "containers": [{ "class_name": "Box", },],\n}\n',
      "b/wrangler.toml": 'name = "b"\n\n[[env.prod.tail_consumers]]\nservice = "tail"\n',
    });
    try {
      expect(keys(readWranglerConfig(join(dir, "a/wrangler.jsonc")))).toEqual(["top level: containers"]);
      expect(keys(readWranglerConfig(join(dir, "b/wrangler.toml")))).toEqual(["env.prod: tail_consumers"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds a Wrangler config a workflow writes from a heredoc, quoted or bare, and nothing else", () => {
    const workflow = [
      "      run: |",
      '        cat > "${{ inputs.dist-dir }}/wrangler.preview.json" <<\'JSON\'',
      '        { "name": "p", "containers": [{ "class_name": "Box" }] }',
      "        JSON",
      "        cat > dist/wrangler.toml <<EOF",
      '        name = "q"',
      "        EOF",
      "        cat > notes.json <<'JSON'",
      "        {}",
      "        JSON",
    ].join("\n");
    expect(heredocConfigs(workflow)).toEqual([
      { target: "${{ inputs.dist-dir }}/wrangler.preview.json", body: '        { "name": "p", "containers": [{ "class_name": "Box" }] }' },
      { target: "dist/wrangler.toml", body: '        name = "q"' },
    ]);
  });
});

describe("the check against a repository", () => {
  it("REGRESSION: fails on a containers config and a key-value Durable Object, naming file, environment and key", () => {
    const dir = scratch({
      "control-plane/wrangler.jsonc": JSON.stringify({ name: "cp", containers: [{ class_name: "Tenant", image: "./Dockerfile" }] }),
      "packages/discovery-index/wrangler.jsonc": JSON.stringify({
        name: "di",
        env: { production: { durable_objects: { bindings: [{ name: "L", class_name: "Lock" }] }, migrations: [{ tag: "v1", new_classes: ["Lock"] }] } },
      }),
    });
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: dir });
      const run = spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT, dir], { encoding: "utf8" });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("control-plane/wrangler.jsonc  [top level]  containers");
      expect(run.stderr).toContain("packages/discovery-index/wrangler.jsonc  [env.production]  migrations[0].new_classes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes this repo's own configs, and its reach still includes every one of them", () => {
    const configs = collectWranglerConfigs(ROOT);
    // A floor, held as names: if the deployed config or the preview heredoc stops being read, this says so
    // rather than going green over a smaller set.
    expect(configs.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        "apps/loopover-ui/wrangler.jsonc",
        "wrangler.vitest.jsonc",
        ".github/actions/deploy-ui-preview/action.yml (writes ${{ inputs.dist-dir }}/wrangler.preview.json)",
      ]),
    );
    expect(configs.flatMap(findRefusals)).toEqual([]);
  });
});
