import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// loopover.ai is served as static assets with no Worker behind it, so nothing a page does after its
// prerendered HTML loads may need a server: a client-side navigation into a docs page runs that route's
// loader in the browser. The docs route used to resolve its frontmatter through a createServerFn
// (docs-source.functions.ts), which on a static site turns every in-app click into a docs page into a
// request no server answers. It now reads the frontmatter from the page's own compiled MDX chunk via
// docsClientLoader, which works identically during the build-time prerender and in the browser.
//
// Before that, the route imported fumadocs-mdx's `collections/server` directly, which globs every
// content/docs/*.mdx file eagerly and needs Node's `path` -- in-app navigation crashed with
// "path.join is not a function". Both regressions are guarded here at the source level: actually
// evaluating fumadocs-mdx's generated modules needs its Vite plugin, which this vitest.config.ts does not
// register.

describe("docs routes stay static-site safe", () => {
  const routesDir = join(process.cwd(), "src/routes");
  const outOfScope = new Set(["docs.index.tsx", "docs.tsx"]);
  const docsRouteFiles = readdirSync(routesDir).filter(
    (name) => name.startsWith("docs.") && name.endsWith(".tsx") && !name.endsWith(".test.tsx"),
  );
  const inScope = docsRouteFiles.filter((name) => !outOfScope.has(name));

  // #8151: the 49 per-page docs.<slug>.tsx files collapsed into one dynamic docs.$slug.tsx
  // route, so this is a shape assertion (exactly the dynamic route, nothing else) rather
  // than a per-page count that had to be bumped on every new docs page.
  it("found exactly the single dynamic docs route, nothing else, in scope", () => {
    expect(inScope).toEqual(["docs.$slug.tsx"]);
  });

  it.each(inScope)("%s: loads doc metadata from the compiled MDX chunk, not a server", (file) => {
    const source = readFileSync(join(routesDir, file), "utf8");
    expect(source, `${file} should read frontmatter through docsClientLoader`).toContain(
      "docsClientLoader.preload(",
    );
    expect(
      source,
      `${file} must not call a server function -- the static site has no server to answer it`,
    ).not.toMatch(/createServerFn|docs-source\.functions/);
    expect(
      source,
      `${file} must not import collections/server -- it ships Node-only code into the client bundle`,
    ).not.toMatch(/collections\/server|docs-source(\.server)?["']/);
  });

  it("no module in the app defines a server function", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          if (/\bcreateServerFn\b/.test(readFileSync(path, "utf8"))) offenders.push(path);
        }
      }
    };
    walk(join(process.cwd(), "src"));
    expect(offenders).toEqual([]);
  });
});
