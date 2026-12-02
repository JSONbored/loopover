import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closeFixtureServer, createPacketRepo, run, runExpectingFailure, startFixtureServer } from "./support/mcp-cli-harness";
import mcpPackageJson from "../../packages/loopover-mcp/package.json";
import { clientConfigSnippet } from "@loopover/contract/client-config";

// #8587: JSON/plain business-payload cases call the exported runCli in-process (the same dispatcher the
// spawned bin runs; pattern from mcp-cli-contributor-profile-inprocess.test.ts). Cases that assert process
// exit behavior itself (toThrow on argv errors, runExpectingFailure envelopes) or startup-resolved state
// (version banner, LOOPOVER_API_URL / LOOPOVER_CONFIG_DIR provenance — module-load reads in
// bin/loopover-mcp.ts) stay real subprocesses.
type BinModule = {
  runCli: (args: string[]) => Promise<number | void>;
};

// Only the committed .ts source is imported (never dist); the variable indirection mirrors the template's
// MODULES array so tsc does not statically flag the .ts specifier (allowImportingTsExtensions is off).
const BIN_MODULE = "../../packages/loopover-mcp/bin/loopover-mcp.ts";

let mod: BinModule;
let sharedConfigDir = "";

async function captureStdout(fn: () => Promise<unknown>): Promise<string> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return chunks.join("");
}

function runInProcess(args: string[]): Promise<string> {
  return captureStdout(() => mod.runCli(args));
}

describe("loopover-mcp CLI — basics", () => {
  let tempDir: string | null = null;

  beforeAll(async () => {
    sharedConfigDir = mkdtempSync(join(tmpdir(), "loopover-basics-inprocess-"));
    const apiUrl = await startFixtureServer();
    // The bin reads these at module load, so set them BEFORE the dynamic import...
    process.env.LOOPOVER_API_URL = apiUrl;
    process.env.LOOPOVER_CONFIG_DIR = sharedConfigDir;
    process.env.LOOPOVER_API_TIMEOUT_MS = "2000";
    process.env.LOOPOVER_SKIP_NPM_VERSION_CHECK = "1";
    mod = (await import(BIN_MODULE)) as unknown as BinModule;
    // ...and delete the module-load ones right after import: the kept subprocess tests below assert DEFAULT
    // config provenance (apiUrlSource "unset"), which an inherited LOOPOVER_API_URL would break.
    delete process.env.LOOPOVER_API_URL;
    delete process.env.LOOPOVER_CONFIG_DIR;
  }, 120_000);

  afterAll(async () => {
    await closeFixtureServer();
    if (sharedConfigDir) rmSync(sharedConfigDir, { recursive: true, force: true });
    delete process.env.LOOPOVER_API_TIMEOUT_MS;
    delete process.env.LOOPOVER_SKIP_NPM_VERSION_CHECK;
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  it("prints MCP client snippets without mutating client config", async () => {
    const codex = await runInProcess(["init-client", "--print", "codex"]);
    expect(codex).toContain("[mcp_servers.loopover]");
    expect(codex).toContain('args = ["--stdio"]');

    const claude = JSON.parse(await runInProcess(["init-client", "--print", "claude", "--json"])) as { snippet: string };
    expect(claude.snippet).toContain('"mcpServers"');
    expect(claude.snippet).toContain('"loopover"');

    const cursor = JSON.parse(await runInProcess(["init-client", "--print", "cursor", "--json"])) as { snippet: string };
    expect(cursor.snippet).toBe(claude.snippet);

    const generic = JSON.parse(await runInProcess(["init-client", "--print", "mcp", "--json"])) as { snippet: string };
    expect(generic.snippet).toBe(claude.snippet);

    const vscode = JSON.parse(await runInProcess(["init-client", "--print", "vscode", "--json"])) as { snippet: string };
    // VS Code uses a `servers` map with an explicit transport type, not the `mcpServers` shape.
    expect(vscode.snippet).toContain('"servers"');
    expect(vscode.snippet).toContain('"type": "stdio"');
    expect(vscode.snippet).toContain('"loopover"');
    expect(vscode.snippet).not.toContain('"mcpServers"');
  });

  it("prints the remote and miner modes, byte-identical to the docs' own blocks (#9526)", async () => {
    const remote = JSON.parse(await runInProcess(["init-client", "--print", "vscode", "--mode", "remote", "--json"])) as {
      mode: string;
      file: string;
      command: string | null;
      snippet: string;
      notes: string[];
    };
    expect(remote.mode).toBe("remote");
    expect(remote.snippet).toBe(clientConfigSnippet("vscode", "remote"));
    // A remote entry has no local process, so reporting a command would be a lie a reader could act on.
    expect(remote.command).toBeNull();
    // The token is named, never carried.
    expect(remote.snippet).toContain("${LOOPOVER_API_TOKEN}");
    expect(remote.notes.join("\n")).toContain("never paste the token into the config file");

    const miner = JSON.parse(await runInProcess(["init-client", "--print", "claude", "--mode", "miner", "--json"])) as { snippet: string; args: string[] };
    expect(miner.snippet).toBe(clientConfigSnippet("claude", "miner"));
    expect(miner.args).toEqual([]);
  });

  it("defaults to the stdio mode, so a pre-gateway invocation prints what it always did (#9526)", async () => {
    const explicit = JSON.parse(await runInProcess(["init-client", "--print", "codex", "--mode", "stdio", "--json"])) as { snippet: string };
    const implicit = JSON.parse(await runInProcess(["init-client", "--print", "codex", "--json"])) as { snippet: string; mode: string };
    expect(implicit.mode).toBe("stdio");
    expect(implicit.snippet).toBe(explicit.snippet);
  });

  it("rejects an unsupported mode by naming the ones that exist (#9526)", async () => {
    await expect(runInProcess(["init-client", "--print", "claude", "--mode", "carrier-pigeon"])).rejects.toThrow(/Unsupported mode.*stdio, remote, miner/);
  });

  it("names the hosts it accepts when told nothing, or something it does not know (#9526)", async () => {
    // The error has to enumerate: "unsupported client" without the list leaves a reader guessing at a
    // five-value set they cannot see from the outside.
    await expect(runInProcess(["init-client"])).rejects.toThrow(/Pass --print with one of: codex, claude, cursor, mcp, vscode/);
    await expect(runInProcess(["init-client", "--print", "emacs"])).rejects.toThrow(/Unsupported client: emacs.*codex, claude, cursor, mcp, vscode/);
  });

  it("accepts --client as well as --print, since both spellings reached this command (#9526)", async () => {
    const viaClient = JSON.parse(await runInProcess(["init-client", "--client", "cursor", "--json"])) as { client: string; snippet: string };
    expect(viaClient.client).toBe("cursor");
    expect(viaClient.snippet).toBe(clientConfigSnippet("cursor", "stdio"));
  });

  it("refuses a host/mode pair it cannot vouch for, naming both (#9526)", async () => {
    // The generic `mcpServers` bucket is an unnamed host; guessing its remote dialect would print config
    // that fails on paste, and the stdio gateway already serves it the remote tools.
    await expect(runInProcess(["init-client", "--print", "mcp", "--mode", "remote"])).rejects.toThrow(/cannot connect over the Remote streamable-http mode/);
  });

  it("carries the host's own remote caveat when it has one, and nothing when it does not (#9526)", async () => {
    const codex = JSON.parse(await runInProcess(["init-client", "--print", "codex", "--mode", "remote", "--json"])) as { notes: string[] };
    expect(codex.notes.join("\n")).toContain("experimental_use_rmcp_client");

    const cursor = JSON.parse(await runInProcess(["init-client", "--print", "cursor", "--mode", "remote", "--json"])) as { notes: string[] };
    expect(cursor.notes.join("\n")).not.toContain("experimental_use_rmcp_client");
  });

  it("prints human-approved agent profile instructions for supported MCP clients", async () => {
    const payload = JSON.parse(await runInProcess(["init-client", "--print", "codex", "--agent-profile", "miner-planner", "--json"])) as {
      agentProfile: {
        id: string;
        title: string;
        recommendedPrompts: string[];
        recommendedTools: string[];
        boundaries: string[];
        whenNotToUse: string;
      };
      notes: string[];
    };

    expect(payload.agentProfile).toMatchObject({
      id: "miner-planner",
      title: "Miner planner",
      recommendedPrompts: expect.arrayContaining(["loopover_miner_select_issue", "loopover_miner_branch_preflight", "loopover_miner_draft_pr_packet"]),
      recommendedTools: expect.arrayContaining(["loopover_agent_plan_next_work", "loopover_agent_prepare_pr_packet"]),
    });
    expect(payload.agentProfile.boundaries.join("\n")).toMatch(/do not open PRs|do not.*post comments|do not.*tokens|local source contents/i);
    expect(payload.notes.join("\n")).toMatch(/human-approved/i);
    expect(JSON.stringify(payload)).not.toMatch(/github_pat_|gh[pousr]_|[A-Z0-9_]*TOKEN=|PRIVATE_KEY=/);

    const plain = await runInProcess(["init-client", "--print", "claude", "--agent-profile", "repo-owner-intake"]);
    expect(plain).toContain('"mcpServers"');
    expect(plain).toContain("LoopOver agent profile: Repo-owner intake");
    expect(plain).toContain("loopover_repo_owner_intake_readiness");
    expect(plain).toMatch(/do not.*publish public output/i);
  });

  it("supports all documented agent profiles without changing MCP server config", async () => {
    for (const profile of ["miner-planner", "maintainer-triage", "repo-owner-intake"]) {
      const payload = JSON.parse(await runInProcess(["init-client", "--print", "mcp", "--agent-profile", profile, "--json"])) as {
        args: string[];
        snippet: string;
        agentProfile: { id: string; boundaries: string[]; whenNotToUse: string };
      };

      expect(payload.args).toEqual(["--stdio"]);
      expect(payload.snippet).toContain('"args": [');
      expect(payload.agentProfile.id).toBe(profile);
      expect(payload.agentProfile.boundaries.join("\n")).toMatch(/Human-approved only/i);
      expect(payload.agentProfile.whenNotToUse).not.toMatch(/wallet|hotkey|coldkey|token/i);
    }
  });

  it("prints the gate-throttled miner-auto-dev profile with a plan→implement→push driving loop (#781)", async () => {
    const payload = JSON.parse(await runInProcess(["init-client", "--print", "codex", "--agent-profile", "miner-auto-dev", "--json"])) as {
      agentProfile: { id: string; title: string; recommendedTools: string[]; drivingLoop: string[]; boundaries: string[]; whenNotToUse: string };
      notes: string[];
    };
    expect(payload.agentProfile.id).toBe("miner-auto-dev");
    // the new Phase-2 tools are wired in
    expect(payload.agentProfile.recommendedTools).toEqual(
      expect.arrayContaining(["loopover_run_local_scorer", "loopover_build_plan", "loopover_record_step_result", "loopover_open_pr", "loopover_check_slop_risk"]),
    );
    // the driving loop is present and gate-throttled, with a local-execution push step
    expect(payload.agentProfile.drivingLoop.length).toBeGreaterThanOrEqual(4);
    expect(payload.agentProfile.drivingLoop.join("\n")).toMatch(/anti-slop|gate-ready|preflight/i);
    expect(payload.agentProfile.boundaries.join("\n")).toMatch(/run by YOUR harness with YOUR credentials|never performs the write/i);
    // the note reflects local execution after the gate (NOT the human-approved framing of the other profiles)
    expect(payload.notes.join("\n")).toMatch(/runs LOCALLY|after the LoopOver gate/i);
    expect(payload.notes.join("\n")).not.toMatch(/keep all GitHub writes human-approved/i);
    // the rendered markdown carries the driving loop too
    const plain = await runInProcess(["init-client", "--print", "claude", "--agent-profile", "miner-auto-dev"]);
    expect(plain).toContain("LoopOver agent profile: Miner auto-dev");
    expect(plain).toMatch(/Driving loop/);
    expect(JSON.stringify(payload)).not.toMatch(/github_pat_|gh[pousr]_|PRIVATE_KEY=/);
  });

  it("rejects unsupported client snippets", () => {
    expect(() => run(["init-client", "--print", "other"])).toThrow(/Unsupported client/);
  });

  it("rejects unsupported agent profiles", () => {
    for (const profile of ["autopilot", "__proto__", "constructor"]) {
      expect(() => run(["init-client", "--print", "codex", "--agent-profile", profile])).toThrow(/Unsupported agent profile/);
      expect(() => run(["init-client", "--print", "codex", "--agent-profile", profile, "--json"])).toThrow(/Unsupported agent profile/);
    }
  });

  it("reports the package version via version, --version, and -v", () => {
    const expected = `@loopover/mcp/${mcpPackageJson.version}`;
    for (const flag of ["version", "--version", "-v"]) {
      const plain = run([flag]).trim();
      expect(plain).toContain(expected);
      // The plain form reports all three values the README documents.
      expect(plain).toContain("api 0.1.0");
      expect(plain).toContain(`node ${process.version}`);
    }
  });

  it("emits machine-readable version output with --json", () => {
    const payload = JSON.parse(run(["version", "--json"])) as { name: string; version: string; apiVersion: string; node: string };
    expect(payload.name).toBe("@loopover/mcp");
    expect(payload.version).toBe(mcpPackageJson.version);
    expect(payload.apiVersion).toBe("0.1.0");
    expect(payload.node).toBe(process.version);
  });

  it("redacts private account-state workspace intelligence from preflight output", async () => {
    tempDir = createPacketRepo();
    process.env.LOOPOVER_TOKEN = "session-token";
    try {
      const jsonOutput = await runInProcess(["preflight", "--login", "JSONbored", "--cwd", tempDir, "--repo", "JSONbored/loopover", "--json"]);
      const payload = JSON.parse(jsonOutput) as { workspaceIntelligence: { blockers: { accountState: string[] }; rerunWhen: string } };
      expect(payload.workspaceIntelligence.blockers.accountState).toEqual([]);
      expect(payload.workspaceIntelligence.rerunWhen).toBe("Rerun after any branch, base, or PR state changes before opening/submitting.");
      expect(jsonOutput).not.toMatch(/Open PR count|Credibility|account\/queue maturity|projected score/i);

      const humanOutput = await runInProcess(["preflight", "--login", "JSONbored", "--cwd", tempDir, "--repo", "JSONbored/loopover"]);
      expect(humanOutput).not.toContain("Account/queue blockers:");
      expect(humanOutput).not.toMatch(/Open PR count|Credibility|account\/queue maturity|projected score/i);
    } finally {
      delete process.env.LOOPOVER_TOKEN;
    }
  });

  it("guides unknown commands to --help", () => {
    expect(() => run(["bogus-command"])).toThrow(/Unknown command: bogus-command/);
    expect(() => run(["bogus-command"])).toThrow(/loopover-mcp --help/);
  });

  it("emits a parseable { ok: false, error } object on stdout for --json failures instead of a raw stack trace (#5928)", () => {
    const unknownCommand = runExpectingFailure(["bogus-command", "--json"]);
    expect(unknownCommand.status).not.toBe(0);
    expect(unknownCommand.stderr).toBe("");
    expect(JSON.parse(unknownCommand.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/Unknown command: bogus-command/) });

    const missingLogin = runExpectingFailure(["preflight", "--json"]);
    expect(missingLogin.status).not.toBe(0);
    expect(JSON.parse(missingLogin.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/Pass --login <github-login> or set LOOPOVER_LOGIN/) });

    const badProfile = runExpectingFailure(["init-client", "--print", "codex", "--agent-profile", "autopilot", "--json"]);
    expect(badProfile.status).not.toBe(0);
    expect(JSON.parse(badProfile.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/Unsupported agent profile/) });

    const plainFailure = runExpectingFailure(["bogus-command"]);
    expect(plainFailure.status).not.toBe(0);
    expect(plainFailure.stdout).toBe("");
    expect(plainFailure.stderr).toMatch(/Unknown command: bogus-command/);
  });

  it("suggests the closest command for a near-miss typo", () => {
    // The suggestion is interpolated into the message, so matching `status` (not the literal
    // template token) confirms it ran rather than just matching the throw's printed source line.
    expect(() => run(["staus"])).toThrow(/Unknown command: staus\. Did you mean `status`\?/);
    expect(() => run(["verison"])).toThrow(/Did you mean `version`\?/);
    expect(() => run(["confi"])).toThrow(/Did you mean `config`\?/);
    expect(() => run(["doctr"])).toThrow(/Did you mean `doctor`\?/);
  });

  it("prints shell completion scripts for bash, zsh, and fish", async () => {
    const bash = await runInProcess(["completion", "bash"]);
    expect(bash).toContain("_loopover_mcp()");
    expect(bash).toContain("complete -F _loopover_mcp loopover-mcp");
    expect(bash).toContain("analyze-branch");
    expect(bash).toContain("local commands=\"login logout whoami config status changelog completion version tools doctor");
    expect(bash).toContain("version");
    expect(bash).toContain("tools");
    expect(bash).toContain("plan status explain packet");

    const zsh = await runInProcess(["completion", "zsh"]);
    expect(zsh).toContain("#compdef loopover-mcp");
    expect(zsh).toContain("_describe 'command' commands");
    expect(zsh).toContain("commands=(login logout whoami config status changelog completion version tools doctor");
    expect(zsh).toContain("list create switch remove");

    const fish = await runInProcess(["completion", "fish"]);
    expect(fish).toContain("complete -c loopover-mcp");
    expect(fish).toContain("complete -c loopover-mcp -n __fish_use_subcommand -a config");
    expect(fish).toContain("complete -c loopover-mcp -n __fish_use_subcommand -a completion");
    expect(fish).toContain("complete -c loopover-mcp -n __fish_use_subcommand -a tools");
    expect(fish).toContain("__fish_seen_subcommand_from agent");
  });

  it("prints a PowerShell argument-completer script", async () => {
    const ps = await runInProcess(["completion", "powershell"]);
    expect(ps).toContain("Register-ArgumentCompleter -Native -CommandName loopover-mcp");
    expect(ps).toContain("[System.Management.Automation.CompletionResult]::new");
    expect(ps).toContain("$commands = @('login', 'logout'");
    expect(ps).toContain(
      "'maintain' = @('status', 'queue', 'propose', 'approve', 'reject', 'pause', 'resume', 'set-level', 'precision', 'selftune-audit', 'outcome-calibration', 'onboarding-pack', 'audit-feed', 'automation-state', 'refresh-docs', 'generate-issue-drafts', 'plan-issues')",
    );
  });

  it("emits completion as machine-readable json", async () => {
    const payload = JSON.parse(await runInProcess(["completion", "zsh", "--json"])) as { shell: string; script: string };
    expect(payload.shell).toBe("zsh");
    expect(payload.script).toContain("#compdef loopover-mcp");
  });

  it("rejects missing or unsupported completion shells", () => {
    expect(() => run(["completion"])).toThrow(/Usage: loopover-mcp completion <bash\|zsh\|fish\|powershell>/);
    expect(() => run(["completion", "tcsh"])).toThrow(/Unsupported shell: tcsh/);
  });

  it("reports resolved configuration provenance via config", () => {
    const payload = JSON.parse(run(["config", "--json"])) as {
      apiUrl: string | null;
      apiUrlSource: string;
      activeProfile: string;
      profileCount: number;
      configured: boolean;
      configPathSource: string;
      cacheDirSource: string;
      tokenConfigured: boolean;
      tokenSource: string;
      sourceUpload: { default: boolean; enabled: boolean; source: string; supported: boolean };
    };
    // The run() harness sets LOOPOVER_CONFIG_DIR but no API URL or token, and there is no default API URL
    // since the hosted one retired.
    expect(payload.apiUrl).toBeNull();
    expect(payload.apiUrlSource).toBe("unset");
    expect(payload.activeProfile).toBe("default");
    expect(payload.profileCount).toBeGreaterThanOrEqual(1);
    expect(payload.configured).toBe(false);
    expect(payload.configPathSource).toBe("LOOPOVER_CONFIG_DIR");
    expect(payload.cacheDirSource).toBe("default");
    expect(payload.tokenConfigured).toBe(false);
    expect(payload.tokenSource).toBe("none");
    expect(payload.sourceUpload).toEqual({ default: false, enabled: false, source: "default", supported: false });
  });

  it("attributes config values to environment overrides without leaking secrets", () => {
    const secretDir = mkdtempSync(join(tmpdir(), "loopover-config-secret-"));
    try {
      const out = run(["config"], {
        LOOPOVER_API_URL: "https://example.test",
        LOOPOVER_TOKEN: "super-secret-token",
        LOOPOVER_CACHE_DIR: join(secretDir, "cache"),
        LOOPOVER_CONFIG_DIR: secretDir,
      });
      expect(out).toContain("API URL: https://example.test (environment)");
      expect(out).toContain("Token: configured (environment)");
      expect(out).toContain("Cache dir: LOOPOVER_CACHE_DIR");
      expect(out).toContain("Source upload: disabled (unsupported)");
      // No token value or local absolute path may appear in output.
      expect(out).not.toContain("super-secret-token");
      expect(out).not.toContain(secretDir);
    } finally {
      rmSync(secretDir, { recursive: true, force: true });
    }
  });

  it("reports enabled unsupported source upload environment settings via config", async () => {
    // LOOPOVER_UPLOAD_SOURCE is read at call time (not module load), so it can vary per in-process call.
    process.env.LOOPOVER_UPLOAD_SOURCE = "true";
    try {
      const payload = JSON.parse(await runInProcess(["config", "--json"])) as {
        sourceUpload: { default: boolean; enabled: boolean; source: string; supported: boolean };
      };
      expect(payload.sourceUpload).toEqual({ default: false, enabled: true, source: "LOOPOVER_UPLOAD_SOURCE", supported: false });

      const out = await runInProcess(["config"]);
      expect(out).toContain("Source upload: enabled via LOOPOVER_UPLOAD_SOURCE (unsupported; unset LOOPOVER_UPLOAD_SOURCE)");
    } finally {
      delete process.env.LOOPOVER_UPLOAD_SOURCE;
    }
  });

  it("attributes API URL and token to a named profile from the config file", () => {
    const configDir = mkdtempSync(join(tmpdir(), "loopover-config-profile-"));
    try {
      writeFileSync(
        join(configDir, "config.json"),
        JSON.stringify({
          activeProfile: "work",
          profiles: { work: { apiUrl: "https://profile.example", session: { token: "tok", login: "octocat", expiresAt: "2099-01-01T00:00:00Z" } } },
        }),
        { mode: 0o600 },
      );
      const payload = JSON.parse(run(["config", "--json"], { LOOPOVER_CONFIG_DIR: configDir })) as {
        apiUrl: string;
        apiUrlSource: string;
        activeProfile: string;
        configured: boolean;
        tokenConfigured: boolean;
        tokenSource: string;
        profile: { login: string };
      };
      expect(payload.activeProfile).toBe("work");
      expect(payload.apiUrl).toBe("https://profile.example");
      expect(payload.apiUrlSource).toBe("profile");
      expect(payload.configured).toBe(true);
      expect(payload.tokenConfigured).toBe(true);
      expect(payload.tokenSource).toBe("profile");
      expect(payload.profile.login).toBe("octocat");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("attributes API URL to a global config file reached through a config-path override", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopover-config-global-"));
    const file = join(dir, "custom-config.json");
    try {
      writeFileSync(file, JSON.stringify({ apiUrl: "https://global.example" }), { mode: 0o600 });
      const payload = JSON.parse(run(["config", "--json"], { LOOPOVER_CONFIG_PATH: file, LOOPOVER_CONFIG_DIR: "" })) as {
        apiUrl: string;
        apiUrlSource: string;
        configPathSource: string;
        configured: boolean;
      };
      expect(payload.apiUrl).toBe("https://global.example");
      expect(payload.apiUrlSource).toBe("config");
      expect(payload.configPathSource).toBe("LOOPOVER_CONFIG_PATH");
      expect(payload.configured).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
