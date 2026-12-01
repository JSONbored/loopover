// loopover.ai is the one canonical origin. The site is served on both loopover.ai and www.loopover.ai (the same
// static Worker, two custom domains), so every page names its canonical URL absolutely: a relative href would make a
// www page canonical to itself and split the two hosts' search ranking.
export const SITE_ORIGIN = "https://loopover.ai";

/** The `<link rel="canonical">` for a site path, always on loopover.ai. */
export function canonicalLink(path: string) {
  // A site path only: "//host/x" or "https://..." would resolve to another origin.
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error(`canonicalLink takes a site path, got ${JSON.stringify(path)}`);
  }
  return { rel: "canonical", href: new URL(path, SITE_ORIGIN).toString() } as const;
}

/** The `og:url` meta for a site path, always on loopover.ai: link previews need an absolute URL. */
export function ogUrl(path: string) {
  return { property: "og:url", content: canonicalLink(path).href } as const;
}
