import { createFileRoute, notFound } from "@tanstack/react-router";
import { Suspense } from "react";

import { DocsPage } from "@/components/site/docs-page";
import { LoadingState } from "@/components/site/state-views";
import { docsClientLoader } from "@/lib/docs-client-loader";
import { canonicalLink } from "@/lib/canonical";

// One dynamic route for every docs page (#8151), replacing 49 near-identical per-page
// docs.<slug>.tsx files that each duplicated this exact loader/head/component shape by hand.
// title/description/eyebrow all come from the .mdx frontmatter (source.config.ts's schema),
// so adding a docs page is now just a new .mdx file + a nav entry -- no route file, no
// routeTree regen beyond what any new file already triggers, no test-count bump.
//
// The loader reads that frontmatter from the page's own compiled module through docsClientLoader,
// the same lazily-imported chunk the content renders from -- never a server function. loopover.ai
// is static assets with no Worker behind it, so a client-side navigation has no server to call:
// the prerendered HTML carries the first page's data, and every later page loads its chunk directly.
//
// docs.index.tsx (a real static page, not MDX-backed) stays its own route file -- it is not
// boilerplate this route replaces.

type DocFrontmatter = { title?: string; description?: string; eyebrow?: string };

export const Route = createFileRoute("/docs/$slug")({
  loader: async ({ params }) => {
    const path = `${params.slug}.mdx`;
    let loaded: { frontmatter?: DocFrontmatter } | undefined;
    try {
      loaded = (await docsClientLoader.preload(path)) as typeof loaded;
    } catch {
      throw notFound();
    }
    const frontmatter = loaded?.frontmatter;
    if (!frontmatter?.title) throw notFound();
    return {
      path,
      title: frontmatter.title,
      description: frontmatter.description ?? "",
      eyebrow: frontmatter.eyebrow ?? "",
    };
  },
  head: ({ loaderData, params }) => {
    if (!loaderData) return { meta: [{ title: "LoopOver docs" }] };
    const { title, description } = loaderData;
    const pageTitle = `${title} — LoopOver docs`;
    const url = `/docs/${params.slug}`;
    return {
      meta: [
        { title: pageTitle },
        { name: "description", content: description },
        { property: "og:title", content: pageTitle },
        { property: "og:description", content: description },
        { property: "og:url", content: url },
      ],
      links: [canonicalLink(url)],
    };
  },
  component: DocsSlugPage,
});

function DocsSlugPage() {
  const { path, title, description, eyebrow } = Route.useLoaderData();
  const content = docsClientLoader.useContent(path);
  return (
    <DocsPage eyebrow={eyebrow} title={title} description={description}>
      <Suspense fallback={<LoadingState />}>{content}</Suspense>
    </DocsPage>
  );
}
