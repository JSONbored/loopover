import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

// `npm run ui:build` also regenerates apps/loopover-ui/public/openapi.json. ci.yml runs it right after
// `ui:openapi:check`, which just proved the committed spec is already fresh, and ui-deploy.yml publishes the
// committed spec as it is -- regenerating it in either is pure repeat work. These assert the Turborepo build
// stays in place instead of the aggregate `ui:build` script sneaking back in (ui:build itself is untouched
// for standalone callers), and that the deploy only ever ships prerendered pages.
describe("UI build steps skip the redundant OpenAPI regen", () => {
  it("ci.yml's UI build step runs through Turborepo, not the aggregate ui:build script", () => {
    const workflow = read(".github/workflows/ci.yml");
    const stepStart = workflow.indexOf("- name: UI build");
    expect(stepStart).toBeGreaterThan(-1);
    const stepEnd = workflow.indexOf("\n\n", stepStart);
    const step = workflow.slice(stepStart, stepEnd === -1 ? undefined : stepEnd);

    expect(step).toContain("run: npx turbo run build --filter=@loopover/ui");
    expect(step).not.toContain("npm run ui:build");
  });

  it("ui-deploy.yml builds through Turborepo and prerenders the pages before it deploys them", () => {
    const workflow = read(".github/workflows/ui-deploy.yml");

    expect(workflow).toContain("run: npx turbo run build --filter=@loopover/ui");
    expect(workflow).not.toContain("npm run ui:build");
    const prerender = workflow.indexOf("run: npm --workspace @loopover/ui run prerender");
    const deploy = workflow.indexOf("run: npm --workspace @loopover/ui run deploy:built");
    expect(prerender).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(prerender);
  });
});
