// loopover.ai's sitemap.xml, built from the pages the prerender actually rendered (scripts/prerender-static.ts)
// rather than kept by hand: a hand-kept list named 34 of the site's pages and drifted from the rest. Each rendered
// page contributes the URL it names as canonical, so a page that defers to another (every /api/<operation> page
// names /api) is listed once, under the URL search engines are told to index.
//
// The `.ts` extension on the import lets the prerender load this file under plain Node's type stripping.
import { SITE_ORIGIN } from "./canonical.ts";

const LINK_TAG = /<link\b[^>]*>/gi;

function attribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\s${name}="([^"]*)"`, "i"));
  return match?.[1]?.replaceAll("&amp;", "&");
}

/** Whether a URL is on loopover.ai: the sitemap lists only this site's pages. */
function onSite(url: string): boolean {
  return new URL(url).origin === SITE_ORIGIN;
}

/** A page's canonical URL, or an error naming the page when that URL is on another host. */
function canonicalOnSite(url: string, path: string): string {
  if (!onSite(url)) {
    throw new Error(`${path} names ${url} as canonical, which is not on ${SITE_ORIGIN}`);
  }
  return url;
}

/** The URL a rendered page names as canonical, or its own loopover.ai URL when it names none. */
export function canonicalUrlOf(path: string, html: string): string {
  for (const tag of html.match(LINK_TAG) ?? []) {
    if (attribute(tag, "rel")?.toLowerCase() !== "canonical") continue;
    const href = attribute(tag, "href");
    if (href) return canonicalOnSite(href, path);
  }
  return canonicalOnSite(new URL(path, SITE_ORIGIN).toString(), path);
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** sitemap.xml for the given loopover.ai URLs: each once, sorted, so a rebuild of the same site is byte-identical. */
export function sitemapXml(urls: Iterable<string>): string {
  const unique = [...new Set(urls)].sort();
  const foreign = unique.find((url) => !onSite(url));
  if (foreign) throw new Error(`sitemap URL ${foreign} is not on ${SITE_ORIGIN}`);
  const entries = unique.map((url) => `  <url><loc>${escapeXml(url)}</loc></url>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries,
    "</urlset>",
    "",
  ].join("\n");
}
