import { describe, expect, it } from "vitest";
import {
  classifyOutcome,
  computeSubmissionCadence,
  countOutcomes,
  DEFAULT_REPUTATION_CONFIG,
  getSubmitterCadence,
  getSubmitterReputation,
  getSubmitterReputationAcrossInstall,
  isMachinePacedCadence,
  listSubmitterCohortRows,
  recordSubmissionOutcome,
  REPUTATION_WINDOW_DAYS,
  type ReputationConfig,
  signalFromCounts,
} from "../../src/review/submitter-reputation";
import { createTestEnv, TestD1Database } from "../helpers/d1";

// NOTE: this is the SELF-CONTAINED native port of reviewbot's submitter-reputation test. The reviewbot
// original also exercised applyNonContentGate / decideNonContentGate (the gate wiring + owner exemption);
// those modules were NOT ported (out of scope — they'd drag in change-classifier / ai-review / github), so
// those suites are intentionally omitted. The pure classifiers + the D1 fail-safe reads are covered here.

// Build a list of (status, reasonCode) rows (the shape getSubmitterReputation pulls from review_targets).
type Row = { status: string; reasonCode: string | null };
const rows = (...specs: Array<[string, string | null, number]>): Row[] => {
  const out: Row[] = [];
  for (const [status, reasonCode, n] of specs) for (let i = 0; i < n; i++) out.push({ status, reasonCode });
  return out;
};
const signalOf = (...specs: Array<[string, string | null, number]>) => signalFromCounts(countOutcomes(rows(...specs)));

describe("classifyOutcome — reasonCode → quality bucket (#reputation-redesign)", () => {
  it("a merged row is always SUCCESS (even with a source_* code — it shipped)", () => {
    expect(classifyOutcome("merged", "dual_review_approved")).toBe("success");
    expect(classifyOutcome("merged", null)).toBe("success"); // merged-with-null-reasonCode
    expect(classifyOutcome("merged", "dual_review_approved_tiebreak")).toBe("success");
    expect(classifyOutcome("merged", "maintainer_cleanup")).toBe("success");
    expect(classifyOutcome("merged", "source_prompt_injection")).toBe("success");
  });
  it("conflict / out-of-band closes are EXCLUDED (a rebase artifact, not quality)", () => {
    expect(classifyOutcome("closed", "merge_conflict_closed")).toBe("exclude");
    expect(classifyOutcome("closed", "merge_conflict_close")).toBe("exclude");
    expect(classifyOutcome("closed", "pr_closed_before_merge")).toBe("exclude");
    expect(classifyOutcome("closed", null)).toBe("exclude"); // closed w/ null reasonCode = out-of-band
    expect(classifyOutcome("closed", "dual_review_approved")).toBe("exclude"); // approved-but-closed = out-of-band
  });
  it("manual / held rows are EXCLUDED (neutral)", () => {
    expect(classifyOutcome("manual", "merge_failed_manual")).toBe("exclude");
    expect(classifyOutcome("manual", null)).toBe("exclude");
  });
  it("genuine reviewer rejects are QUALITY_FAIL; checks_failed is the lighter bucket", () => {
    expect(classifyOutcome("closed", "dual_review_declined")).toBe("quality_fail");
    expect(classifyOutcome("closed", "scope_failure")).toBe("quality_fail");
    expect(classifyOutcome("closed", "thin_description")).toBe("quality_fail");
    expect(classifyOutcome("closed", "checks_failed")).toBe("quality_fail_light");
  });
  it("prompt-injection is the only HARD-abuse bucket; honest-collision / transient codes are LIGHT (#reputation-too-harsh)", () => {
    expect(classifyOutcome("closed", "source_prompt_injection")).toBe("prompt_injection");
    // Previously hard-ABUSE; now the LIGHT bucket — usually honest collisions / transient fetch failures.
    expect(classifyOutcome("closed", "strict_duplicate")).toBe("quality_fail_light");
    expect(classifyOutcome("closed", "source_unfetchable")).toBe("quality_fail_light");
    expect(classifyOutcome("closed", "source_archived")).toBe("quality_fail_light");
    expect(classifyOutcome("closed", "protected_metadata_edit")).toBe("quality_fail_light");
  });
  it("an unknown close reasonCode is EXCLUDED (be generous — never penalise on an unknown code)", () => {
    expect(classifyOutcome("closed", "some_future_reason")).toBe("exclude");
  });
});

describe("signalFromCounts — generous, quality-weighted, recency-aware (#reputation-redesign)", () => {
  it("neutral below the minimum quality sample (a small history never brands anyone)", () => {
    // 2 merges + 1 decline = sample 3 < MIN_SAMPLE → neutral, even though it's >50% fail.
    expect(signalOf(["merged", "dual_review_approved", 2], ["closed", "dual_review_declined", 1])).toBe("neutral");
  });

  it("high-volume contributor WITH merges → never 'low' (the core fix)", () => {
    // Lots of recent merges plus several declines: failRate 8/28 ≈ 0.29 (> trusted 0.2, < low 0.7) → neutral.
    // The KEY property is it is NOT 'low' despite the absolute fail count, because the success guard holds.
    expect(signalOf(["merged", "dual_review_approved", 20], ["closed", "dual_review_declined", 8])).toBe("neutral");
    // Even a rougher mix (nearly as many fails as merges) with solid successes stays neutral, never low.
    expect(signalOf(["merged", "dual_review_approved", 10], ["closed", "dual_review_declined", 9])).toBe("neutral");
  });

  it("high-volume contributor with MANY duplicates / unfetchable → neutral, NOT low (#reputation-too-harsh)", () => {
    // The live false-positive cases: lots of recent merges + a pile of strict_duplicate / source_unfetchable
    // closes. These are now the LIGHT bucket (0.5 weight) AND the success guard holds → neutral, never 'low'.
    expect(signalOf(["merged", "dual_review_approved", 127], ["closed", "strict_duplicate", 5])).not.toBe("low");
    // many merges + a big batch of soft signals. weightedFails = 30*0.5 = 15; sample 199; rate ≈ 0.075 < 0.7.
    expect(signalOf(["merged", "dual_review_approved", 169], ["closed", "strict_duplicate", 20], ["closed", "source_unfetchable", 10])).not.toBe("low");
    // Even an extreme duplicate-only batch (no merges) stays out of 'low' on its own: 8 dups → weightedFails
    // 4, rate 0.5 < 0.7 → neutral. (Honest collisions never brand alone.)
    expect(signalOf(["closed", "strict_duplicate", 8])).toBe("neutral");
  });

  it("genuine serial spam — prompt-injection with ~no merges → low", () => {
    expect(signalOf(["merged", "dual_review_approved", 1], ["closed", "source_prompt_injection", 1], ["closed", "dual_review_declined", 5])).toBe("low");
  });
  it("any single prompt-injection (over a sufficient sample) → low", () => {
    expect(signalOf(["closed", "source_prompt_injection", 1], ["closed", "dual_review_declined", 4])).toBe("low");
  });
  it("a single prompt-injection from a LOW-sample account → low (hard override precedes minSample, #5940)", () => {
    // sample = 1 < minSample (5): the prompt-injection hard override must still fire. A brand-new,
    // low-history account attempting a single injection is the worst case — previously the small-sample
    // "neutral" shortcut masked it and returned "neutral".
    expect(signalOf(["closed", "source_prompt_injection", 1])).toBe("low");
  });
  it("a serial quality-failure history with very few successes → low", () => {
    // 1 success, 7 genuine declines: failRate 7/8 = 0.875 >= 0.7 AND success < 2 → low.
    expect(signalOf(["merged", "dual_review_approved", 1], ["closed", "dual_review_declined", 7])).toBe("low");
  });
  it("serial SOFT-fails with ~no merges → low (rate clears 0.7 once they dominate)", () => {
    // 6 declines + 4 duplicates, 1 merge: weightedFails 6 + 4*0.5 = 8; sample 11; rate ≈ 0.73 ≥ 0.7,
    // success 1 < 2 → low.
    expect(signalOf(["merged", "dual_review_approved", 1], ["closed", "dual_review_declined", 6], ["closed", "strict_duplicate", 4])).toBe("low");
  });

  it("flaky CI alone (checks_failed) is the LIGHTER weight — does not brand 'low' by itself", () => {
    // 0 merges, 6 checks_failed: weighted fails = 6*0.5 = 3, rate 3/6 = 0.5 < 0.7 → NOT low. Neutral.
    expect(signalOf(["closed", "checks_failed", 6])).toBe("neutral");
  });

  it("conflict-only / artifact-only history → neutral (excluded rows never reach the sample)", () => {
    // All EXCLUDE-bucket rows → quality sample is 0 < MIN_SAMPLE → neutral, never low.
    expect(signalOf(["closed", "merge_conflict_closed", 8], ["closed", null, 5], ["manual", null, 3])).toBe("neutral");
  });

  it("trusted when recent successes are solid and the fail rate is low", () => {
    expect(signalOf(["merged", "dual_review_approved", 12], ["closed", "dual_review_declined", 1])).toBe("trusted");
  });
  it("a mixed mid-band contributor → neutral", () => {
    expect(signalOf(["merged", "dual_review_approved", 6], ["closed", "dual_review_declined", 4])).toBe("neutral");
  });
});

describe("signalFromCounts — config-overridable thresholds (#private-config params)", () => {
  it("defaults to DEFAULT_REPUTATION_CONFIG when no config is passed (behavior-preserving)", () => {
    const c = countOutcomes(rows(["merged", "dual_review_approved", 12], ["closed", "dual_review_declined", 1]));
    expect(signalFromCounts(c)).toBe("trusted");
    expect(signalFromCounts(c, DEFAULT_REPUTATION_CONFIG)).toBe("trusted"); // identical
  });
  it("an override changes the outcome — a stricter trusted bar demotes a would-be 'trusted' to neutral", () => {
    const c = countOutcomes(rows(["merged", "dual_review_approved", 12], ["closed", "dual_review_declined", 1]));
    const strict: ReputationConfig = { ...DEFAULT_REPUTATION_CONFIG, trustedMinSuccess: 50 };
    expect(signalFromCounts(c, DEFAULT_REPUTATION_CONFIG)).toBe("trusted");
    expect(signalFromCounts(c, strict)).toBe("neutral");
  });
  it("a higher minSample keeps a small history neutral that a lower one would brand", () => {
    // 1 merge + 4 genuine declines: sample 5 ≥ default minSample → 'low'. Raise minSample to 6 → neutral.
    const c = countOutcomes(rows(["merged", "dual_review_approved", 1], ["closed", "dual_review_declined", 4]));
    expect(signalFromCounts(c, DEFAULT_REPUTATION_CONFIG)).toBe("low");
    expect(signalFromCounts(c, { ...DEFAULT_REPUTATION_CONFIG, minSample: 6 })).toBe("neutral");
  });

  it("an empty sample with minSample 0 exercises the failRate sample-0 guard → neutral (not low/trusted)", () => {
    // With minSample lowered to 0, an all-EXCLUDE (sample 0) history passes the `sample < minSample` floor
    // (0 < 0 is false) and reaches `failRate = sample > 0 ? … : 0`, taking the `: 0` (sample === 0) branch.
    // failRate 0 → not 'low'; success 0 < trustedMinSuccess → not 'trusted'; stays neutral.
    const c = countOutcomes(rows(["closed", "merge_conflict_closed", 3], ["manual", null, 2]));
    expect(c).toEqual({ success: 0, qualityFail: 0, qualityFailLight: 0, promptInjection: 0 });
    expect(signalFromCounts(c, { ...DEFAULT_REPUTATION_CONFIG, minSample: 0 })).toBe("neutral");
  });
});

describe("getSubmitterReputation / getSubmitterReputationAcrossInstall / listSubmitterCohortRows — live-ledger repoint (#9136)", () => {
  it("query the live review_audit/pull_requests ledgers, not the frozen review_targets table", async () => {
    const seenSql: string[] = [];
    const spyEnv = (): Env =>
      ({
        DB: {
          prepare: (sql: string) => {
            seenSql.push(sql);
            return {
              bind: () => ({
                first: async () => null,
                all: async () => ({ results: [] }),
              }),
            };
          },
        },
      }) as unknown as Env;

    await getSubmitterReputation(spyEnv(), "acme/widgets", "farmer99");
    await getSubmitterReputationAcrossInstall(spyEnv(), 123, "farmer99");
    await listSubmitterCohortRows(spyEnv(), "acme/widgets");

    for (const sql of seenSql) expect(sql).not.toContain("review_targets");
    expect(seenSql.some((sql) => sql.includes("FROM review_audit") && sql.includes("pull_requests"))).toBe(true);
  });

  // The ledger reads window pr_outcome rows against SQLite's own datetime('now') -- node:sqlite's real clock, which
  // no fake timer reaches -- so a literal July 2026 timestamp ages out of the 90-day window as the calendar moves.
  // Each fixture keeps its literal date, re-based so the fixtures' "today" (2026-07-12, the day after the newest
  // of them) is the UTC day this suite was collected on: every gap between rows, and every row's place inside the
  // window, is the same on whatever day the suite runs. Whole days, so a re-based timestamp stays at midnight like
  // its literal and the julianday() differences the cohort read takes stay exact.
  const DAY_MS = 86_400_000;
  const FIXTURE_TODAY_MS = Date.parse("2026-07-12T00:00:00.000Z");
  const REBASE_MS = Math.floor((Date.now() - FIXTURE_TODAY_MS) / DAY_MS) * DAY_MS;
  const rebased = (iso: string): string => new Date(Date.parse(iso) + REBASE_MS).toISOString();

  async function seedPullRequest(env: Env, args: { repo: string; number: number; author: string; state?: string; mergedAt?: string | null; createdAt?: string; mergeAttemptCount?: number }): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO pull_requests (repo_full_name, number, title, state, author_login, merged_at, created_at, merge_attempt_count)
       VALUES (?, ?, 't', ?, ?, ?, ?, ?)`,
    )
      .bind(args.repo, args.number, args.state ?? (args.mergedAt ? "closed" : "open"), args.author, args.mergedAt ?? null, args.createdAt ?? rebased("2026-07-01T00:00:00.000Z"), args.mergeAttemptCount ?? 0)
      .run();
  }

  async function seedGateDecision(env: Env, args: { repo: string; number: number; decision: string; summary?: string | null; createdAt?: string }): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO review_audit (id, project, target_id, event_type, decision, source, summary, created_at)
       VALUES (?, ?, ?, 'gate_decision', ?, 'gittensory-native', ?, ?)`,
    )
      .bind(`gd:${args.repo}#${args.number}:${Math.random()}`, args.repo, `${args.repo}#${args.number}`, args.decision, args.summary ?? null, args.createdAt ?? rebased("2026-07-10T00:00:00.000Z"))
      .run();
  }

  async function seedPrOutcome(env: Env, args: { repo: string; number: number; decision: "merged" | "closed"; createdAt?: string }): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO review_audit (id, project, target_id, event_type, decision, source, created_at)
       VALUES (?, ?, ?, 'pr_outcome', ?, 'gittensory-native', ?)`,
    )
      .bind(`po:${args.repo}#${args.number}:${Math.random()}`, args.repo, `${args.repo}#${args.number}`, args.decision, args.createdAt ?? rebased("2026-07-11T00:00:00.000Z"))
      .run();
  }

  it("derives the quality signal from real review_audit pr_outcome rows joined to pull_requests", async () => {
    const env = createTestEnv();
    // 1 genuine decline + 7 merges for "farmer99" -- a healthy contributor, must NOT be 'low' (success guard).
    await seedPullRequest(env, { repo: "acme/widgets", number: 1, author: "Farmer99", mergedAt: rebased("2026-07-05T00:00:00.000Z") });
    await seedGateDecision(env, { repo: "acme/widgets", number: 1, decision: "merge" });
    await seedPrOutcome(env, { repo: "acme/widgets", number: 1, decision: "merged" });
    for (let n = 2; n <= 8; n++) {
      await seedPullRequest(env, { repo: "acme/widgets", number: n, author: "farmer99", mergedAt: rebased(`2026-07-0${Math.min(n, 9)}T00:00:00.000Z`) });
      await seedGateDecision(env, { repo: "acme/widgets", number: n, decision: "merge" });
      await seedPrOutcome(env, { repo: "acme/widgets", number: n, decision: "merged" });
    }
    await seedPullRequest(env, { repo: "acme/widgets", number: 9, author: "farmer99" });
    await seedGateDecision(env, { repo: "acme/widgets", number: 9, decision: "close", summary: "dual_review_declined" });
    await seedPrOutcome(env, { repo: "acme/widgets", number: 9, decision: "closed" });

    const rep = await getSubmitterReputation(env, "acme/widgets", "farmer99");
    expect(rep.signal).toBe("trusted"); // login match is case-insensitive (Farmer99 vs farmer99)
  });

  it("reads a submitter's login case-insensitively, and scopes strictly to the requested project", async () => {
    const env = createTestEnv();
    await seedPullRequest(env, { repo: "acme/widgets", number: 1, author: "farmer99" });
    await seedGateDecision(env, { repo: "acme/widgets", number: 1, decision: "close", summary: "source_prompt_injection" });
    await seedPrOutcome(env, { repo: "acme/widgets", number: 1, decision: "closed" });
    // A same-named submitter in a DIFFERENT repo must not leak into this project's signal.
    await seedPullRequest(env, { repo: "other/repo", number: 1, author: "farmer99" });
    await seedGateDecision(env, { repo: "other/repo", number: 1, decision: "merge" });
    await seedPrOutcome(env, { repo: "other/repo", number: 1, decision: "merged" });

    const rep = await getSubmitterReputation(env, "acme/widgets", "farmer99");
    expect(rep.signal).toBe("low"); // prompt-injection is a hard override, unaffected by minSample
  });

  it("only counts the LATEST pr_outcome row per target when a duplicate write exists", async () => {
    const env = createTestEnv();
    await seedPullRequest(env, { repo: "acme/widgets", number: 1, author: "farmer99" });
    await seedGateDecision(env, { repo: "acme/widgets", number: 1, decision: "close", summary: "dual_review_declined" });
    // Simulate the recordPrOutcome-vs-recordTerminalActionOutcome double-write race (#9136): an EARLIER
    // "closed" row and a LATER "merged" row for the SAME target. Only the latest should be counted.
    await seedPrOutcome(env, { repo: "acme/widgets", number: 1, decision: "closed", createdAt: rebased("2026-07-01T00:00:00.000Z") });
    await seedPrOutcome(env, { repo: "acme/widgets", number: 1, decision: "merged", createdAt: rebased("2026-07-02T00:00:00.000Z") });

    const rep = await getSubmitterReputation(env, "acme/widgets", "farmer99");
    // If both rows were counted, this would be sample=2 (merged=1, closed=1). Counting only the LATEST
    // ("merged") leaves a sample of 1 success and 0 fails -- below minSample, so 'neutral', not 'low'/'trusted'.
    expect(rep.signal).toBe("neutral");
  });

  it("getSubmitterReputationAcrossInstall aggregates across every repo the installation owns, via `repositories`", async () => {
    const env = createTestEnv();
    await env.DB.prepare(`INSERT INTO repositories (full_name, owner, name, installation_id) VALUES (?, ?, ?, ?)`).bind("acme/widgets", "acme", "widgets", 555).run();
    await env.DB.prepare(`INSERT INTO repositories (full_name, owner, name, installation_id) VALUES (?, ?, ?, ?)`).bind("acme/other", "acme", "other", 555).run();
    for (const [repo, n] of [["acme/widgets", 1], ["acme/other", 1]] as const) {
      await seedPullRequest(env, { repo, number: n, author: "farmer99" });
      await seedGateDecision(env, { repo, number: n, decision: "close", summary: "source_prompt_injection" });
      await seedPrOutcome(env, { repo, number: n, decision: "closed" });
    }
    const rep = await getSubmitterReputationAcrossInstall(env, 555, "farmer99");
    expect(rep.signal).toBe("low");
    // A different installation_id must not see this submitter's activity.
    expect((await getSubmitterReputationAcrossInstall(env, 999, "farmer99")).signal).toBe("neutral");
  });

  it("listSubmitterCohortRows groups real ledger rows by submitter with pull_requests-sourced merge timing", async () => {
    const env = createTestEnv();
    await seedPullRequest(env, { repo: "acme/widgets", number: 1, author: "alice", mergedAt: rebased("2026-07-02T00:00:00.000Z"), createdAt: rebased("2026-07-01T00:00:00.000Z"), mergeAttemptCount: 2 });
    await seedGateDecision(env, { repo: "acme/widgets", number: 1, decision: "merge" });
    await seedPrOutcome(env, { repo: "acme/widgets", number: 1, decision: "merged" });
    await seedPullRequest(env, { repo: "acme/widgets", number: 2, author: "alice" });
    await seedGateDecision(env, { repo: "acme/widgets", number: 2, decision: "close", summary: "dual_review_declined" });
    await seedPrOutcome(env, { repo: "acme/widgets", number: 2, decision: "closed" });

    const rows = await listSubmitterCohortRows(env, "acme/widgets");
    expect(rows).toEqual([
      expect.objectContaining({ submitter: "alice", submissions: 2, merged: 1, closed: 1, avgAttemptCount: 1, avgMergeMs: 86_400_000 }),
    ]);
  });
});

describe("getSubmitterReputation — recency window (#reputation-redesign)", () => {
  it("OLD closes outside the window are not in the query result → they don't count (auto-correct)", async () => {
    // Simulate the DB returning ONLY in-window rows (the SQL `terminal_at >= datetime('now', -90 days)` filters
    // the old over-strict closes out). In-window: 10 merges, 1 decline → trusted, NOT trapped at 'low'.
    const inWindow = rows(["merged", "dual_review_approved", 10], ["closed", "dual_review_declined", 1]);
    const env = makeEnv({ statRow: { submissions: 100, merged: 10, closed: 90, manual: 0 }, windowRows: inWindow });
    const rep = await getSubmitterReputation(env, "p", "u");
    expect(rep.signal).toBe("trusted");
    // closeRate still reflects the all-time submitter_stats aggregate (for /stats), independent of the signal.
    expect(rep.closeRate).toBeCloseTo(0.9);
  });
  it("exposes the window constant for the SQL cutoff", () => {
    expect(REPUTATION_WINDOW_DAYS).toBe(90);
  });
});

describe("recordSubmissionOutcome / getSubmitterReputation (D1, fail-safe)", () => {
  it("getSubmitterReputation → neutral with no DB or no row", async () => {
    expect((await getSubmitterReputation({} as Env, "p", "u")).signal).toBe("neutral");
    const env = makeEnv({ statRow: null, windowRows: [] });
    expect((await getSubmitterReputation(env, "p", "u")).signal).toBe("neutral");
  });
  it("derives a LOW signal from the windowed review_targets rows (not the all-time ratio)", async () => {
    // submitter_stats says lots of closes, but the in-window quality rows are genuine serial declines → low.
    const env = makeEnv({ statRow: { submissions: 10, merged: 1, closed: 9, manual: 0 }, windowRows: rows(["merged", "dual_review_approved", 1], ["closed", "dual_review_declined", 7]) });
    const rep = await getSubmitterReputation(env, "p", "u");
    expect(rep.signal).toBe("low");
    expect(rep.closeRate).toBeCloseTo(0.9); // aggregate closeRate is still surfaced for /stats
  });
  it("fail-safe → neutral when the window query throws (never throws into the gate)", async () => {
    const env = {
      DB: {
        prepare: (_sql: string) => ({
          bind: () => ({
            first: async () => ({ submissions: 5, merged: 5, closed: 0, manual: 0 }),
            all: async () => {
              throw new Error("D1 boom");
            },
          }),
        }),
      },
    } as unknown as Env;
    const rep = await getSubmitterReputation(env, "p", "u");
    expect(rep.signal).toBe("neutral");
  });
  it("recordSubmissionOutcome never throws (no submitter / no DB / DB ok)", async () => {
    await expect(recordSubmissionOutcome({} as Env, "p", undefined, 1, "merged")).resolves.toBeUndefined();
    await expect(
      recordSubmissionOutcome(
        { DB: { prepare: () => ({ bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) }) } } as unknown as Env,
        "p",
        "u",
        1,
        "closed",
      ),
    ).resolves.toBeUndefined();
  });

  it("recordSubmissionOutcome binds the right column per outcome (merged / closed / manual ternary)", async () => {
    // Capture the prepared SQL so we can assert the `${col}` interpolation picks the correct column for each
    // outcome — exercises both ternary arms of `col` (merged → "merged", closed → "closed", manual → "manual").
    // #9131: the FIRST prepare is now the idempotency-log INSERT OR IGNORE; the SECOND (only reached when that
    // insert reports a real change) is the submitter_stats upsert this test cares about.
    const seen: string[] = [];
    const mkEnv = () =>
      ({
        DB: {
          prepare: (sql: string) => {
            seen.push(sql);
            return { bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) };
          },
        },
      }) as unknown as Env;

    await recordSubmissionOutcome(mkEnv(), "p", "u", 1, "merged");
    expect(seen[0]).toContain("submitter_outcome_log");
    expect(seen[1]).toContain(", merged, last_seen)");
    expect(seen[1]).toContain("submissions = submitter_stats.submissions + 1");
    expect(seen[1]).toContain("merged = submitter_stats.merged + 1");

    seen.length = 0;
    await recordSubmissionOutcome(mkEnv(), "p", "u", 2, "closed");
    expect(seen[1]).toContain(", closed, last_seen)");
    expect(seen[1]).toContain("submissions = submitter_stats.submissions + 1");
    expect(seen[1]).toContain("closed = submitter_stats.closed + 1");

    seen.length = 0;
    await recordSubmissionOutcome(mkEnv(), "p", "u", 3, "manual");
    expect(seen[1]).toContain(", manual, last_seen)");
    expect(seen[1]).toContain("submissions = submitter_stats.submissions + 1");
    expect(seen[1]).toContain("manual = submitter_stats.manual + 1");
  });

  it("recordSubmissionOutcome is idempotent per (project, submitter, pullNumber, outcome) — N re-gates of one PR count once (#9131)", async () => {
    const db = new TestD1Database() as unknown as D1Database;
    const env = { DB: db } as unknown as Env;
    const statRow = async () =>
      (await (db as unknown as TestD1Database).prepare("SELECT submissions, manual FROM submitter_stats WHERE project=? AND submitter=?").bind("p", "u").first<{ submissions: number; manual: number }>())!;

    // Five re-gates of the SAME still-open PR (the self-inflicted #9131 shape: a body edit or push re-gating
    // a held PR) all record "manual" — must count exactly once, not five times.
    for (let i = 0; i < 5; i++) await recordSubmissionOutcome(env, "p", "u", 42, "manual");
    expect((await statRow()).submissions).toBe(1);
    expect((await statRow()).manual).toBe(1);

    // A DIFFERENT pull_number for the same submitter is a genuinely new submission and counts again.
    await recordSubmissionOutcome(env, "p", "u", 43, "manual");
    expect((await statRow()).submissions).toBe(2);
    expect((await statRow()).manual).toBe(2);

    // A different OUTCOME on the same PR (e.g. eventually merged) is also a new, distinct key.
    await recordSubmissionOutcome(env, "p", "u", 42, "merged");
    expect((await statRow()).submissions).toBe(3);
  });

  it("recordSubmissionOutcome swallows a DB error fail-safe (logs, never throws)", async () => {
    // Exercises the catch path (the console.log fail-safe branch) — a throwing .run() must degrade to a no-op.
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            run: async () => {
              throw new Error("D1 write boom");
            },
          }),
        }),
      },
    } as unknown as Env;
    await expect(recordSubmissionOutcome(env, "p", "u", 1, "merged")).resolves.toBeUndefined();
  });

  it("getSubmitterReputation → neutral with no submitter (early return guard)", async () => {
    // The `if (!submitter) return neutral` early-return branch: undefined submitter never touches the DB.
    const rep = await getSubmitterReputation({} as Env, "p", undefined);
    expect(rep).toEqual({ submissions: 0, merged: 0, closed: 0, manual: 0, closeRate: 0, signal: "neutral" });
  });

  it("getSubmitterReputation → neutral when the window query returns a malformed result (?? [] fallback)", async () => {
    // `.all()` resolves to undefined (no `results` key) → `result?.results ?? []` takes the `?? []` fallback,
    // so countOutcomes sees an empty list and the signal degrades to neutral — never throws.
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => ({ submissions: 3, merged: 2, closed: 1, manual: 0 }),
            all: async () => undefined,
          }),
        }),
      },
    } as unknown as Env;
    const rep = await getSubmitterReputation(env, "p", "u");
    expect(rep.signal).toBe("neutral");
    expect(rep.closeRate).toBeCloseTo(1 / 3); // closed 1 / (merged 2 + closed 1)
  });
});

describe("listSubmitterCohortRows (D1, fail-safe) (#6488)", () => {
  it("passes the project + window-days binding and maps the aggregate row shape through unchanged", async () => {
    const seen: { sql: string; bindArgs: unknown[] }[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...bindArgs: unknown[]) => {
            seen.push({ sql, bindArgs });
            return {
              all: async () => ({
                results: [
                  { submitter: "alice", submissions: 10, merged: 7, closed: 3, avgAttemptCount: 1.5, avgMergeMs: 3_600_000 },
                  { submitter: "bob", submissions: 2, merged: 0, closed: 2, avgAttemptCount: 3, avgMergeMs: null },
                ],
              }),
            };
          },
        }),
      },
    } as unknown as Env;

    const rows = await listSubmitterCohortRows(env, "acme/widgets", 30);

    expect(seen[0]?.bindArgs).toEqual(["acme/widgets", "-30 days"]);
    expect(seen[0]?.sql).toContain("GROUP BY submitter");
    expect(rows).toEqual([
      { submitter: "alice", submissions: 10, merged: 7, closed: 3, avgAttemptCount: 1.5, avgMergeMs: 3_600_000 },
      { submitter: "bob", submissions: 2, merged: 0, closed: 2, avgAttemptCount: 3, avgMergeMs: null },
    ]);
  });

  it("defaults windowDays to REPUTATION_WINDOW_DAYS when omitted", async () => {
    const seen: unknown[][] = [];
    const env = {
      DB: {
        prepare: () => ({
          bind: (...bindArgs: unknown[]) => {
            seen.push(bindArgs);
            return { all: async () => ({ results: [] }) };
          },
        }),
      },
    } as unknown as Env;

    await listSubmitterCohortRows(env, "acme/widgets");

    expect(seen[0]).toEqual(["acme/widgets", `-${REPUTATION_WINDOW_DAYS} days`]);
  });

  it("degrades to an empty array (never throws) when the query itself throws", async () => {
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            all: async () => {
              throw new Error("D1 boom");
            },
          }),
        }),
      },
    } as unknown as Env;

    await expect(listSubmitterCohortRows(env, "acme/widgets")).resolves.toEqual([]);
  });

  it("degrades to an empty array when the query resolves malformed (no results key, ?? [] fallback)", async () => {
    const env = { DB: { prepare: () => ({ bind: () => ({ all: async () => undefined }) }) } } as unknown as Env;
    await expect(listSubmitterCohortRows(env, "acme/widgets")).resolves.toEqual([]);
  });
});

describe("computeSubmissionCadence (pure) (#4514)", () => {
  it("returns count and null medianGapMs for 0 or 1 samples (nothing to measure a gap between)", () => {
    expect(computeSubmissionCadence([])).toEqual({ count: 0, medianGapMs: null });
    expect(computeSubmissionCadence(["2026-01-01T00:00:00.000Z"])).toEqual({ count: 1, medianGapMs: null });
  });

  it("computes the median gap between consecutive submissions, order-independent", () => {
    // Gaps: 10min, 20min, 30min -> sorted [10,20,30] -> median 20min.
    const t0 = new Date("2026-01-01T00:00:00.000Z").getTime();
    const timestamps = [t0, t0 + 10 * 60_000, t0 + 30 * 60_000, t0 + 60 * 60_000].map((ms) => new Date(ms).toISOString());
    // Shuffle the input order -- the function must sort internally, not assume caller ordering.
    const shuffled = [timestamps[2]!, timestamps[0]!, timestamps[3]!, timestamps[1]!];
    expect(computeSubmissionCadence(shuffled)).toEqual({ count: 4, medianGapMs: 20 * 60_000 });
  });

  it("averages the two middle gaps for an even number of gaps", () => {
    // 3 timestamps -> 2 gaps: 10min, 30min -> even count -> average = 20min.
    const t0 = new Date("2026-01-01T00:00:00.000Z").getTime();
    const timestamps = [t0, t0 + 10 * 60_000, t0 + 40 * 60_000].map((ms) => new Date(ms).toISOString());
    expect(computeSubmissionCadence(timestamps)).toEqual({ count: 3, medianGapMs: 20 * 60_000 });
  });
});

describe("isMachinePacedCadence (pure) (#4514)", () => {
  it("requires BOTH the minimum sample size AND a sub-threshold median gap", () => {
    // Below minSample (5) -- fast, but not enough samples to call it a pattern.
    expect(isMachinePacedCadence({ count: 4, medianGapMs: 60_000 })).toBe(false);
    // Enough samples, but the gap is comfortably human (well over 10min).
    expect(isMachinePacedCadence({ count: 10, medianGapMs: 60 * 60_000 })).toBe(false);
    // No gap at all to measure (count < 2 internally, or explicitly null).
    expect(isMachinePacedCadence({ count: 8, medianGapMs: null })).toBe(false);
    // Enough samples AND a tight gap -- machine-paced.
    expect(isMachinePacedCadence({ count: 5, medianGapMs: 5 * 60_000 })).toBe(true);
    expect(isMachinePacedCadence({ count: 20, medianGapMs: 60_000 })).toBe(true);
  });

  it("is a boundary at exactly the configured thresholds", () => {
    // Exactly at minSample, exactly under the max gap -- still counts.
    expect(isMachinePacedCadence({ count: 5, medianGapMs: 10 * 60_000 - 1 })).toBe(true);
    // Exactly AT the max gap -- not strictly under, so not machine-paced.
    expect(isMachinePacedCadence({ count: 5, medianGapMs: 10 * 60_000 })).toBe(false);
  });
});

describe("getSubmitterCadence (D1, fail-safe) (#4514)", () => {
  function makeCadenceEnv(createdAts: string[]): Env {
    return {
      DB: {
        prepare: () => ({
          bind: () => ({
            all: async () => ({ results: createdAts.map((createdAt) => ({ createdAt })) }),
          }),
        }),
      },
    } as unknown as Env;
  }

  it("returns count 0 / null with no submitter (early return, no DB touch)", async () => {
    expect(await getSubmitterCadence({} as Env, "p", undefined)).toEqual({ count: 0, medianGapMs: null });
  });

  it("#9015: queries the LIVE pull_requests ledger, not the frozen review_targets table", async () => {
    let sql = "";
    const env = {
      DB: {
        prepare: (query: string) => {
          sql = query;
          return { bind: () => ({ all: async () => ({ results: [] }) }) };
        },
      },
    } as unknown as Env;
    await getSubmitterCadence(env, "acme/widgets", "farmer99");
    expect(sql).toContain("FROM pull_requests");
    expect(sql).not.toContain("review_targets");
    expect(sql).toContain("author_login");
  });

  it("derives cadence from the queried created_at timestamps", async () => {
    const t0 = new Date("2026-01-01T00:00:00.000Z").getTime();
    const env = makeCadenceEnv([t0, t0 + 5 * 60_000, t0 + 10 * 60_000, t0 + 15 * 60_000, t0 + 20 * 60_000].map((ms) => new Date(ms).toISOString()));
    const cadence = await getSubmitterCadence(env, "p", "farmer99");
    expect(cadence).toEqual({ count: 5, medianGapMs: 5 * 60_000 });
    expect(isMachinePacedCadence(cadence)).toBe(true);
  });

  it("fail-safe: degrades to count 0 / null when the query throws, never throws into the caller", async () => {
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            all: async () => {
              throw new Error("D1 boom");
            },
          }),
        }),
      },
    } as unknown as Env;
    expect(await getSubmitterCadence(env, "p", "farmer99")).toEqual({ count: 0, medianGapMs: null });
  });

  it("fail-safe: degrades to count 0 / null when the query returns a malformed result (?? [] fallback)", async () => {
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            all: async () => undefined,
          }),
        }),
      },
    } as unknown as Env;
    expect(await getSubmitterCadence(env, "p", "farmer99")).toEqual({ count: 0, medianGapMs: null });
  });
});

describe("getSubmitterReputationAcrossInstall (#4513)", () => {
  function makeInstallEnv(opts: { windowRows: Row[]; boundInstallationId?: number[]; throwOnAll?: boolean }): Env {
    return {
      DB: {
        prepare: () => ({
          bind: (installationId: number, _submitter: string, ..._rest: unknown[]) => {
            opts.boundInstallationId?.push(installationId);
            return {
              all: async () => {
                if (opts.throwOnAll) throw new Error("D1 boom");
                return { results: opts.windowRows.map((r) => ({ status: r.status, reasonCode: r.reasonCode })) };
              },
            };
          },
        }),
      },
    } as unknown as Env;
  }

  it("returns neutral with no submitter (early return, no DB touch)", async () => {
    const rep = await getSubmitterReputationAcrossInstall({} as Env, 123, undefined);
    expect(rep).toEqual({ submissions: 0, merged: 0, closed: 0, manual: 0, closeRate: 0, signal: "neutral" });
  });

  it("derives the SAME quality-weighted signal as the per-project function, from installation-scoped rows", async () => {
    // 8 recent submissions across (implicitly) many repos in the install, almost all genuine declines -> low.
    const env = makeInstallEnv({ windowRows: rows(["merged", "dual_review_approved", 1], ["closed", "dual_review_declined", 7]) });
    const rep = await getSubmitterReputationAcrossInstall(env, 123, "farmer99");
    expect(rep.signal).toBe("low");
  });

  it("binds the installation_id (not a project string) as the scoping parameter", async () => {
    const bound: number[] = [];
    const env = makeInstallEnv({ windowRows: [], boundInstallationId: bound });
    await getSubmitterReputationAcrossInstall(env, 456, "farmer99");
    expect(bound).toEqual([456]);
  });

  it("does NOT widen the all-time submitter_stats aggregate -- submissions/merged/closed/manual stay zero (signal-only)", async () => {
    const env = makeInstallEnv({ windowRows: rows(["merged", "dual_review_approved", 6]) });
    const rep = await getSubmitterReputationAcrossInstall(env, 123, "farmer99");
    expect(rep.submissions).toBe(0);
    expect(rep.merged).toBe(0);
    expect(rep.closeRate).toBe(0);
  });

  it("fail-safe: degrades to neutral when the install-wide query throws, never throws into the caller", async () => {
    const env = makeInstallEnv({ windowRows: [], throwOnAll: true });
    const rep = await getSubmitterReputationAcrossInstall(env, 123, "farmer99");
    expect(rep.signal).toBe("neutral");
  });

  it("respects a custom windowDays/minSample config the same way the per-project function does", async () => {
    const cfg: ReputationConfig = { ...DEFAULT_REPUTATION_CONFIG, minSample: 100 };
    const env = makeInstallEnv({ windowRows: rows(["closed", "dual_review_declined", 8]) });
    const rep = await getSubmitterReputationAcrossInstall(env, 123, "farmer99", cfg);
    // Only 8 samples, well under the raised minSample of 100 -> neutral regardless of how bad they look.
    expect(rep.signal).toBe("neutral");
  });
});

// A minimal D1 stub: the first query (.first) returns submitter_stats; the window query (.all) returns the
// review_targets rows. Both come off the same prepared-statement stub (the two call sites use .first vs .all).
function makeEnv(opts: { statRow: { submissions: number; merged: number; closed: number; manual: number } | null; windowRows: Row[] }): Env {
  return {
    DB: {
      prepare: () => ({
        bind: () => ({
          first: async () => opts.statRow,
          all: async () => ({ results: opts.windowRows.map((r) => ({ status: r.status, reasonCode: r.reasonCode })) }),
        }),
      }),
    },
  } as unknown as Env;
}
