import { Github, Star, GitFork } from "lucide-react";

import { cn } from "@/lib/utils";

const REPO = "jsonbored/loopover";

// The repository's star and fork counts as of 2026-11-30, when loopover.ai became a static site. The chip
// used to read them live through the API Worker's GitHub proxy; with no backend left it shows the last known
// figures and links to the repository for the current ones.
export const GITHUB_STARS = 22;
export const GITHUB_FORKS = 82;

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function GithubStatsChip({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      <a
        href={`https://github.com/${REPO}`}
        target="_blank"
        rel="noreferrer"
        aria-label={`${REPO} on GitHub, ${GITHUB_STARS} stars, ${GITHUB_FORKS} forks`}
        title={`${REPO} on GitHub`}
        className="group inline-flex h-7 items-center gap-1.5 rounded-token border-hairline px-2 text-token-2xs font-mono text-muted-foreground transition-colors duration-150 motion-reduce:transition-none hover:border-strong hover:text-foreground focus-ring"
      >
        <Github className="size-3 shrink-0" aria-hidden />
        <span className="flex items-center gap-1 text-foreground">
          <Star
            className={cn(
              "size-2.5 text-mint transition-transform duration-200 motion-reduce:transition-none",
              "group-hover:scale-110 motion-reduce:group-hover:scale-100",
            )}
            aria-hidden
          />
          <span className="tabular-nums">{compact.format(GITHUB_STARS)}</span>
        </span>
        <span className="hidden items-center gap-1 md:flex">
          <GitFork className="size-2.5 opacity-70" aria-hidden />
          <span className="tabular-nums">{compact.format(GITHUB_FORKS)}</span>
        </span>
      </a>
    </span>
  );
}
