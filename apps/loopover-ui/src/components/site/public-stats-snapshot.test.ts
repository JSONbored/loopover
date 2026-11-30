import { PublicStatsSchema } from "@loopover/contract/public-api";
import { describe, expect, it } from "vitest";

import { PUBLIC_STATS_SNAPSHOT } from "./public-stats-snapshot";
import snapshot from "./public-stats-snapshot.json";

describe("public stats snapshot", () => {
  it("is a payload the contract's own PublicStatsSchema accepts, so the static cast is checked", () => {
    const result = PublicStatsSchema.safeParse(snapshot);
    expect(result.error?.issues ?? []).toEqual([]);
  });

  it("is the payload the homepage band and the fairness report render, with reviews to show", () => {
    expect(PUBLIC_STATS_SNAPSHOT).toBe(snapshot);
    expect(PUBLIC_STATS_SNAPSHOT.totals.handled).toBeGreaterThan(0);
    expect(PUBLIC_STATS_SNAPSHOT.updatedAt).toBe("2026-11-30T12:32:22.889Z");
  });
});
