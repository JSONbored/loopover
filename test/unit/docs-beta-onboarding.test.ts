import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const BETA_ONBOARDING_PATH = resolve(
  import.meta.dirname,
  "../../apps/loopover-ui/content/docs/beta-onboarding.mdx",
);

describe("docs beta onboarding page", () => {
  const source = readFileSync(BETA_ONBOARDING_PATH, "utf8");
  const normalizedSource = source.replace(/\s+/g, " ");

  it("documents miner MCP flow through packet", () => {
    expect(source).toMatch(/loopover-mcp login/);
    expect(source).toMatch(/loopover-mcp doctor/);
    expect(source).toMatch(/agent plan/);
    expect(source).toMatch(/preflight/);
    expect(source).toMatch(/agent packet/);
  });

  it("states the local MCP privacy boundary for source contents and uploaded branch metadata", () => {
    expect(source).toMatch(/Source contents stay on your machine/);
    expect(source).toMatch(/branch metadata/);
    expect(source).toMatch(/changed file paths/);
    expect(source).toMatch(/commit messages/);
    expect(normalizedSource).toMatch(/authenticated LoopOver MCP\/API responses/);
    expect(source).not.toMatch(/Metadata stays on your machine/);
  });

  it("documents maintainer GitHub App setup, preview, and commands", () => {
    expect(source).toMatch(/GitHub App/);
    expect(source).toMatch(/settings-preview/);
    expect(source).toMatch(/@loopover help/);
    expect(source).toMatch(/@loopover preflight/);
  });

  it("documents repo owner readiness and config guidance", () => {
    expect(source).toMatch(/registration-readiness/);
    expect(source).toMatch(/gittensor-config-recommendation/);
    // The owner console was part of the retired /app dashboard; owner links now land on /maintainers.
    expect(source).toMatch(/\]\(\/maintainers\)/);
  });

  it("documents operator usage, value, and drift reporting", () => {
    expect(source).toMatch(/operator-dashboard/);
    expect(source).toMatch(/weekly value report/i);
    expect(source).toMatch(/upstream\/drift/);
  });

  it("positions LoopOver as independent control-plane, not official Gittensor frontend", () => {
    expect(source).toMatch(/official Gittensor product surface/i);
    expect(source).toMatch(/official Gittensor frontend/i);
    expect(source).toMatch(/independent of/i);
    // Deliberately NOT asserting "base-agent" any more. #9117 repositioned the product away from "a
    // deterministic base-agent for the Gittensor ecosystem" toward an agent stack for both sides of the pull
    // request on ANY GitHub repo, which is a narrowing this test had no business vetoing -- it exists to stop
    // LoopOver claiming to BE the official Gittensor frontend, and the four assertions here cover that on
    // their own. Pinning the old wording only made the guard fire on an intended product change.
    expect(source).not.toMatch(/the official Gittensor frontend/i);
  });
});
