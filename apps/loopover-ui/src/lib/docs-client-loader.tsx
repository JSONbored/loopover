import browserCollections from "collections/browser";

import { docsMdxComponents } from "@/lib/docs-mdx-components";

// `collections/browser` compiles each .mdx file into its own lazily-imported ES module with
// no Node `path` dependency (unlike fumadocs-mdx's `collections/server`), so it's safe in both
// SSR and client bundles. docs.$slug.tsx's loader preloads a page's module here to read its
// frontmatter, and the page renders its content from the same cached module -- on the
// build-time prerender and in the browser alike, with no server function in between.
export const docsClientLoader = browserCollections.docs.createClientLoader({
  // No props: that leaves the loader's `Props` as `undefined`, which is what makes `useContent(path)`
  // callable without a props argument (#9588). `useContent` returns react NODES, where `getComponent`
  // returns a component -- and minting a component inside a render is what react-hooks/static-components
  // rejects, since a fresh identity each render remounts the whole subtree.
  component({ default: MDXContent }) {
    return <MDXContent components={docsMdxComponents} />;
  },
});
