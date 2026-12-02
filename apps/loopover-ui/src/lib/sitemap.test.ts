import { describe, expect, it } from "vitest";

import { canonicalUrlOf, sitemapXml } from "./sitemap";

describe("canonicalUrlOf", () => {
  it("takes the URL a page names as canonical, in either attribute order", () => {
    expect(
      canonicalUrlOf(
        "/docs",
        '<head><link rel="canonical" href="https://loopover.ai/docs"/></head>',
      ),
    ).toBe("https://loopover.ai/docs");
    expect(
      canonicalUrlOf(
        "/api/get-v1-repos",
        '<link rel="stylesheet" href="/assets/app.css"><link href="https://loopover.ai/api" rel="canonical"/>',
      ),
    ).toBe("https://loopover.ai/api");
  });

  it("falls back to the page's own loopover.ai URL when it names no canonical", () => {
    expect(canonicalUrlOf("/roadmap", '<link rel="icon" href="/favicon.ico">')).toBe(
      "https://loopover.ai/roadmap",
    );
    expect(canonicalUrlOf("/", "<html></html>")).toBe("https://loopover.ai/");
  });

  it("refuses a canonical on another host, naming the page", () => {
    expect(() =>
      canonicalUrlOf("/agents", '<link rel="canonical" href="https://www.loopover.ai/agents">'),
    ).toThrow(/\/agents names https:\/\/www\.loopover\.ai\/agents as canonical/);
  });
});

describe("sitemapXml", () => {
  it("lists each URL once, sorted, in the sitemap protocol's shape", () => {
    expect(
      sitemapXml([
        "https://loopover.ai/docs",
        "https://loopover.ai/",
        "https://loopover.ai/api",
        "https://loopover.ai/docs",
      ]),
    ).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        "  <url><loc>https://loopover.ai/</loc></url>",
        "  <url><loc>https://loopover.ai/api</loc></url>",
        "  <url><loc>https://loopover.ai/docs</loc></url>",
        "</urlset>",
        "",
      ].join("\n"),
    );
  });

  it("escapes XML metacharacters in a URL", () => {
    expect(sitemapXml(["https://loopover.ai/a?b=1&c='d'"])).toContain(
      "<loc>https://loopover.ai/a?b=1&amp;c=&apos;d&apos;</loc>",
    );
  });

  it("refuses a URL on another host", () => {
    expect(() => sitemapXml(["https://example.com/"])).toThrow(
      /sitemap URL https:\/\/example\.com\/ is not on https:\/\/loopover\.ai/,
    );
  });
});
