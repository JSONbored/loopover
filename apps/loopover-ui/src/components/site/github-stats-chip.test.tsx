import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GITHUB_FORKS, GITHUB_STARS, GithubStatsChip } from "@/components/site/github-stats-chip";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GithubStatsChip", () => {
  it("shows the last known stars and forks and links to the repository", () => {
    render(<GithubStatsChip />);

    expect(screen.getByText(String(GITHUB_STARS))).toBeTruthy();
    expect(screen.getByText(String(GITHUB_FORKS))).toBeTruthy();
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe("https://github.com/jsonbored/loopover");
    expect(link.getAttribute("aria-label")).toBe(
      `jsonbored/loopover on GitHub, ${GITHUB_STARS} stars, ${GITHUB_FORKS} forks`,
    );
  });

  it("renders without any network request (the site has no backend to ask)", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    render(<GithubStatsChip />);

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
