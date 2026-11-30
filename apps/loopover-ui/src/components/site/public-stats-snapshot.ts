import type { PublicStats } from "@/components/site/proof-of-power-stats-model";
import snapshot from "./public-stats-snapshot.json";

// The last /v1/public/stats payload api.loopover.ai served (2026-11-30), kept as plain data when the site
// became a static portfolio with no backend behind it. The homepage stats band and the fairness report both
// render this snapshot; public-stats-snapshot.test.ts parses it with the contract's own PublicStatsSchema,
// so the cast below is checked against the wire shape rather than trusted.
export const PUBLIC_STATS_SNAPSHOT = snapshot as unknown as PublicStats;
