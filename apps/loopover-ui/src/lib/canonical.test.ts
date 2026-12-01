import { describe, expect, it } from "vitest";

import { canonicalLink, ogUrl, SITE_ORIGIN } from "./canonical";

describe("canonicalLink", () => {
  it("names loopover.ai absolutely for every path", () => {
    expect(SITE_ORIGIN).toBe("https://loopover.ai");
    expect(canonicalLink("/")).toEqual({ rel: "canonical", href: "https://loopover.ai/" });
    expect(canonicalLink("/install/permissions")).toEqual({
      rel: "canonical",
      href: "https://loopover.ai/install/permissions",
    });
    expect(canonicalLink("/docs/getting-started").href).toBe(
      "https://loopover.ai/docs/getting-started",
    );
  });

  it("refuses anything but a site path, so no page can name another host", () => {
    expect(() => canonicalLink("//www.loopover.ai/x")).toThrow(/site path/);
    expect(() => canonicalLink("https://www.loopover.ai/x")).toThrow(/site path/);
    expect(() => canonicalLink("docs")).toThrow(/site path/);
    expect(new URL(canonicalLink("/x").href).host).toBe("loopover.ai");
  });

  it("gives og:url the same absolute loopover.ai URL", () => {
    expect(ogUrl("/")).toEqual({ property: "og:url", content: "https://loopover.ai/" });
    expect(ogUrl("/docs").content).toBe(canonicalLink("/docs").href);
    expect(() => ogUrl("https://www.loopover.ai/")).toThrow(/site path/);
  });
});
