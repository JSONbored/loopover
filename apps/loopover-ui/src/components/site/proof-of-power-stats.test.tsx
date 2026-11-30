import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

// Mirrors site-header.test.tsx's own mock -- <Link> needs a real TanStack Router context to call
// useLinkProps, which this component tree doesn't provide; render it as a plain <a> instead.
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string;
    children: ReactNode;
    className?: string;
    "aria-label"?: string;
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

afterEach(() => vi.unstubAllGlobals());

import { ProofOfPowerStats } from "@/components/site/proof-of-power-stats";
import {
  formatUtcDate,
  formatTimeSaved,
  isFleetBasis,
  type PublicStats,
} from "@/components/site/proof-of-power-stats-model";

// Real prod proportions: reviewed 2,708 (merged 1,392 + closed 724 + commented 514 + manual 78), 33 reversals
// over 2,116 auto-actions → 98.4% accuracy; filtered (reviewed−merged)/reviewed = 48.6%; 2,708×20min ≈ 38 days.
const PAYLOAD: PublicStats = {
  // The wire always carries rulePrecision (#8230/#8231). A fixture without it is not a payload the
  // current backend can produce -- the one test that needs that shape strips it explicitly.
  automationRate: {
    weeks: [],
    decided: 0,
    automated: 0,
    automationRatePct: null,
    provenanceHorizon: "2026-07-29T00:00:00.000Z",
  },
  reviewParity: {
    windowStart: "2026-07-22T00:00:00.000Z",
    windowEnd: "2026-07-29T00:00:00.000Z",
    verdicts: 0,
    reevaluations: 0,
    reevaluationRatePct: null,
    byReason: [],
    byAuthorClass: [],
    byProject: [],
  },
  rulePrecision: {
    windowDays: 90,
    rules: [],
    reversals: { reopened: 0, reverted: 0, superseded: 0 },
    latestBacktestRun: null,
  },
  generatedAt: "2026-06-22T01:00:00.000Z",
  updatedAt: "2026-06-22T01:00:00.000Z",
  totals: {
    handled: 3233,
    reviewed: 2708,
    merged: 1392,
    closed: 724,
    commented: 514,
    ignored: 491,
    manual: 78,
    error: 34,
    reversed: 33,
    filteredPct: 48.6,
    accuracyPct: 98.4,
    accuracyWindowDays: 90,
    minutesSaved: 54160,
  },
  weekly: { reviewed: 2000, merged: 900 },
  byProject: [
    {
      project: "JSONbored/awesome-claude",
      reviewed: 1986,
      merged: 1231,
      closed: 524,
      accuracyPct: 98.9,
    },
    {
      project: "JSONbored/metagraphed",
      reviewed: 529,
      merged: 137,
      closed: 176,
      accuracyPct: 96.8,
    },
    { project: "JSONbored/loopover", reviewed: 193, merged: 24, closed: 24, accuracyPct: 93.8 },
  ],
  // No eligible registered self-hosted instances in this baseline fixture -- the tile falls back to
  // totals.accuracyPct (own-ledger). A dedicated test below covers the fleet-eligible path.
  fleetAccuracy: {
    accuracyPct: null,
    // Every #8829/#9168 field the wire always carries. The fixture used to omit them, which the
    // hand-typed interface allowed and the real payload never does.
    accuracyCiPct: null,
    mergePrecisionPct: null,
    mergePrecisionCiPct: null,
    closePrecisionPct: null,
    closePrecisionCiPct: null,
    coveragePct: null,
    decidedCount: null,
    guaranteed: { close: null, merge: null },
    instanceCount: 0,
    basis: "single_instance_self_report",
    windowDays: 90,
    gamingFlagsCaught: 0,
  },
  fleetAccuracyTrend: [{ weekStart: "2026-07-13", verdicts: 40, accuracyPct: 92.5 }],
  accuracyTrend: [
    { weekStart: "2026-05-04", merged: 40, closed: 10, reversed: 2, accuracyPct: 96 },
    { weekStart: "2026-05-11", merged: 42, closed: 9, reversed: 1, accuracyPct: 98 },
    { weekStart: "2026-05-18", merged: 38, closed: 12, reversed: 1, accuracyPct: 98 },
    { weekStart: "2026-05-25", merged: 45, closed: 8, reversed: 0, accuracyPct: 100 },
    { weekStart: "2026-06-01", merged: 41, closed: 11, reversed: 1, accuracyPct: 98 },
    { weekStart: "2026-06-08", merged: 1, closed: 0, reversed: 0, accuracyPct: null },
    { weekStart: "2026-06-15", merged: 44, closed: 9, reversed: 1, accuracyPct: 98 },
    { weekStart: "2026-06-22", merged: 39, closed: 10, reversed: 1, accuracyPct: 98 },
  ],
  reuseRateTrend: [
    { weekStart: "2026-05-04", hits: 60, misses: 40, reuseRatePct: 60 },
    { weekStart: "2026-05-11", hits: 65, misses: 35, reuseRatePct: 65 },
    { weekStart: "2026-05-18", hits: 70, misses: 30, reuseRatePct: 70 },
    { weekStart: "2026-05-25", hits: 72, misses: 28, reuseRatePct: 72 },
    { weekStart: "2026-06-01", hits: 75, misses: 25, reuseRatePct: 75 },
    { weekStart: "2026-06-08", hits: 78, misses: 22, reuseRatePct: 78 },
    { weekStart: "2026-06-15", hits: 80, misses: 20, reuseRatePct: 80 },
    { weekStart: "2026-06-22", hits: 83, misses: 17, reuseRatePct: 83 },
  ],
  reviewVolumeTrend: [
    { weekStart: "2026-05-04", reviewed: 2, merged: 1, filteredPct: null },
    { weekStart: "2026-05-11", reviewed: 300, merged: 150, filteredPct: 50 },
    { weekStart: "2026-05-18", reviewed: 310, merged: 160, filteredPct: 48.4 },
    { weekStart: "2026-05-25", reviewed: 320, merged: 165, filteredPct: 48.4 },
    { weekStart: "2026-06-01", reviewed: 330, merged: 170, filteredPct: 48.5 },
    { weekStart: "2026-06-08", reviewed: 340, merged: 175, filteredPct: 48.5 },
    { weekStart: "2026-06-15", reviewed: 350, merged: 180, filteredPct: 48.6 },
    { weekStart: "2026-06-22", reviewed: 358, merged: 185, filteredPct: 48.3 },
  ],
};

describe("formatUtcDate", () => {
  it("formats the snapshot's updatedAt as a UTC calendar date", () => {
    expect(formatUtcDate("2026-06-22T01:00:00.000Z")).toBe("Jun 22, 2026");
    // 23:30 UTC is already the next day in some local zones; the label must not move with the reader.
    expect(formatUtcDate("2026-11-30T23:30:00.000Z")).toBe("Nov 30, 2026");
  });
  it("formats null/invalid as unknown", () => {
    expect(formatUtcDate(null)).toBe("unknown");
    expect(formatUtcDate("not-a-date")).toBe("unknown");
  });
});

describe("isFleetBasis", () => {
  it('is true only for basis: "fleet"', () => {
    expect(isFleetBasis({ ...PAYLOAD.fleetAccuracy, basis: "fleet" })).toBe(true);
  });
  it('is false for basis: "single_instance_self_report"', () => {
    expect(isFleetBasis({ ...PAYLOAD.fleetAccuracy, basis: "single_instance_self_report" })).toBe(
      false,
    );
  });
  it("is false when fleetAccuracy has no basis field (deployment predating #9168)", () => {
    const { basis: _omitted, ...withoutBasis } = PAYLOAD.fleetAccuracy;
    expect(isFleetBasis(withoutBasis as PublicStats["fleetAccuracy"])).toBe(false);
  });
  it("is false when fleetAccuracy itself is undefined (deployment predating #9168 entirely)", () => {
    expect(isFleetBasis(undefined)).toBe(false);
  });
});

describe("formatTimeSaved", () => {
  it("uses days at scale, hours below 2 days, minutes below an hour", () => {
    expect(formatTimeSaved(54160)).toEqual({ value: 38, unit: "days" }); // 2708 × 20 min
    expect(formatTimeSaved(180)).toEqual({ value: 3, unit: "hrs" });
    expect(formatTimeSaved(90)).toEqual({ value: 2, unit: "hrs" });
    expect(formatTimeSaved(40)).toEqual({ value: 40, unit: "min" });
  });
});

// The payloads below are loose on purpose (a field missing to model an older backend, a partial
// fleetAccuracy), exactly as the fetched JSON used to arrive before the band became a static snapshot.
function renderStats(data: unknown) {
  return render(<ProofOfPowerStats data={data as PublicStats} />);
}

describe("ProofOfPowerStats", () => {
  it("renders the static snapshot by default, dated rather than labelled live", () => {
    render(<ProofOfPowerStats />);
    expect(screen.getByText("PRs reviewed")).toBeTruthy();
    expect(screen.getByText("as of Nov 30, 2026")).toBeTruthy();
    expect(screen.queryByText(/Live/)).toBeNull();
  });

  it("renders nothing when nothing has been reviewed yet", () => {
    const { container } = renderStats({ ...PAYLOAD, totals: { ...PAYLOAD.totals, handled: 0 } });
    expect(container.firstChild).toBeNull();
  });

  it("renders the five headline stats when data is live", () => {
    renderStats(PAYLOAD);
    expect(screen.getByText("PRs reviewed")).toBeTruthy();
    expect(screen.getByText("Filtered without merge")).toBeTruthy();
    expect(screen.getByText("Maintainer time saved")).toBeTruthy();
    expect(screen.getByText("Decision accuracy")).toBeTruthy();
    expect(screen.getByText("48.6%")).toBeTruthy();
    expect(screen.getByText("98.4%")).toBeTruthy();
    expect(screen.getByText("33 human-reversed")).toBeTruthy();
    expect(screen.getByText("1,316 closed, advised, or escalated")).toBeTruthy(); // 2708 − 1392
    // #4448: the fifth tile, its latest week's reuse rate, and its own sparkline.
    expect(screen.getByText("AI work reused")).toBeTruthy();
    expect(screen.getByText("83%")).toBeTruthy(); // reuseRateTrend's last entry
    expect(screen.getByText("avoided redoing prior AI work")).toBeTruthy();
  });

  it("REGRESSION: does not crash when the API response predates the fleetAccuracy field (old backend/new frontend deployment skew)", () => {
    const { fleetAccuracy: _omitted, ...payloadWithoutFleetAccuracy } = PAYLOAD;
    renderStats(payloadWithoutFleetAccuracy);
    expect(screen.getByText("Decision accuracy")).toBeTruthy();
    expect(screen.getByText("98.4%")).toBeTruthy(); // falls back to the own-ledger number
  });

  it("renders a sparkline beside all four trend-backed tiles, each labeled by its own week count", () => {
    renderStats(PAYLOAD);
    screen.getByText("Decision accuracy");
    const sparklines = screen.getAllByRole("img", { name: "Trend over the last 8 weeks" });
    // PRs reviewed + Filtered without merge + Decision accuracy + AI work reused, all 8-week payloads.
    expect(sparklines).toHaveLength(4);
  });

  it("prefers the live fleet accuracy over the own-ledger number once the fleet has eligible instances", () => {
    renderStats({
      ...PAYLOAD,
      fleetAccuracy: {
        accuracyPct: 80,
        coveragePct: 64.3,
        instanceCount: 3,
        windowDays: 90,
        gamingFlagsCaught: 2,
        basis: "fleet",
      },
    });
    screen.getByText("Decision accuracy");
    expect(screen.getByText("80%")).toBeTruthy();
    expect(screen.queryByText("98.4%")).toBeNull(); // the own-ledger number is no longer shown
    // #8820: the hint states WHAT is measured -- merge/close decisions confirmed by the realized outcome --
    // rather than the retired "reversal-grounded" formula the surface no longer publishes.
    expect(
      screen.getByText(
        "merge/close calls confirmed by outcome · at 64.3% coverage · 3 self-hosted instances · 2 gaming patterns flagged",
      ),
    ).toBeTruthy();
    // No fleet-accuracy trend exists yet -- the tile's sparkline is omitted rather than showing a mismatched one.
    expect(screen.getAllByRole("img", { name: "Trend over the last 8 weeks" })).toHaveLength(3);
  });

  it("REGRESSION #9673: discloses a single-instance self-report rather than presenting it as fleet corroboration", () => {
    renderStats({
      ...PAYLOAD,
      fleetAccuracy: {
        ...PAYLOAD.fleetAccuracy,
        accuracyPct: 92,
        instanceCount: 1,
        coveragePct: null,
        basis: "single_instance_self_report",
      },
    });
    screen.getByText("Decision accuracy");
    // The number itself is still shown -- basis changes the label, never the figure.
    expect(screen.getByText("92%")).toBeTruthy();
    expect(
      screen.getByText(
        "merge/close calls confirmed by outcome · self-reported by one self-hosted instance, not corroborated across operators",
      ),
    ).toBeTruthy();
    // Never the fleet-count phrasing that would overclaim cross-operator corroboration.
    expect(screen.queryByText(/1 self-hosted instance$/)).toBeNull();
  });

  it("#9050: disambiguates the published guarantee's coverage as the AI-judged sub-population, with the backfilled-vs-live split", () => {
    renderStats({
      ...PAYLOAD,
      fleetAccuracy: {
        accuracyPct: 80,
        coveragePct: 64.3,
        instanceCount: 3,
        windowDays: 90,
        gamingFlagsCaught: null, // #9068: below the fleet's own eligibility floor
        basis: "fleet",
        guaranteed: {
          close: {
            alpha: 0.05,
            lambda: 0.9,
            aiJudgedCoveragePct: 57.1,
            n: 129,
            backfilledPct: 98.7,
          },
          merge: null,
        },
      },
    });
    screen.getByText("Decision accuracy");
    expect(
      screen.getByText(
        "merge/close calls confirmed by outcome · at 64.3% coverage · closes ≥95% guaranteed at 57.1% coverage of AI-judged closes (98.7% backfilled) · 3 self-hosted instances",
      ),
    ).toBeTruthy();
  });

  it("settles the count-up on the real reviewed total (not stuck at 0 when rAF never fires)", () => {
    // Deterministic (#flake): force prefers-reduced-motion so useCountUp lands the final value synchronously on
    // mount, instead of running the requestAnimationFrame tween. jsdom has no matchMedia, so the unfixed test took
    // the animated path and raced the 3s findByText timeout under CI load. This still pins the intent — the count
    // settles on the real reviewed total, never stuck at 0 — without depending on animation-frame timing.
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    renderStats(PAYLOAD);
    expect(screen.getByText("2,708")).toBeTruthy();
  });
});
