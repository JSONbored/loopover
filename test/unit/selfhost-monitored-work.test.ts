import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withPostHogMonitor: vi.fn(
    async (_name: string, _context: Record<string, unknown>, callback: () => Promise<unknown>) =>
      callback(),
  ),
}));

vi.mock("../../src/selfhost/posthog", () => ({
  withPostHogMonitor: mocks.withPostHogMonitor,
}));

import {
  drainOrbRelayWithMonitor,
  isOrbRelayRegistrationAlerting,
  ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS,
  registerOrbRelayWithMonitor,
  runOrbExportWithMonitor,
  runScheduledLoopWithMonitor,
  withOrbRelayDrainReentrancyGuard,
  type OrbRelayDrainState,
} from "../../src/selfhost/monitored-work";
import { drainOrbRelay, type OrbRelayRegistrationState } from "../../src/orb/broker-client";
import { renderMetrics, resetMetrics } from "../../src/selfhost/metrics";

beforeEach(() => {
  vi.clearAllMocks();
  resetMetrics();
});

describe("self-host monitored recurring work", () => {
  it("runs the scheduled loop through the PostHog monitor with cron context", async () => {
    const scheduled = vi.fn().mockResolvedValue("done");

    await expect(runScheduledLoopWithMonitor("*/2 * * * *", scheduled)).resolves.toBe(
      "done",
    );

    expect(mocks.withPostHogMonitor).toHaveBeenCalledWith(
      "scheduled-loop",
      { jobType: "scheduled-loop", cron: "*/2 * * * *" },
      expect.any(Function),
    );
    expect(scheduled).toHaveBeenCalledTimes(1);
  });

  it("logs Orb export counts only when the batch exported work", async () => {
    const exportBatch = vi.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(0);
    const log = vi.fn();

    await runOrbExportWithMonitor(exportBatch, log);
    expect(mocks.withPostHogMonitor).toHaveBeenLastCalledWith(
      "orb-export",
      { jobType: "orb-export" },
      expect.any(Function),
    );
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ event: "selfhost_orb_export", exported: 3 }),
    );

    log.mockClear();
    await runOrbExportWithMonitor(exportBatch, log);
    expect(log).not.toHaveBeenCalled();
  });

  it("uses console.log as the default export and relay drain logger", async () => {
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await runOrbExportWithMonitor(async () => 1);
      await drainOrbRelayWithMonitor({
        state: { pendingAck: [], lastDrainAtMs: null },
        relayEnv: {},
        env: {} as Env,
        drain: vi.fn().mockResolvedValue([
          { deliveryId: "queued-1", eventName: "pull_request", rawBody: "{}" },
        ]),
        enqueue: vi.fn().mockResolvedValue("queued"),
      });

      expect(consoleLog).toHaveBeenCalledWith(
        JSON.stringify({ event: "selfhost_orb_export", exported: 1 }),
      );
      expect(consoleLog).toHaveBeenCalledWith(
        JSON.stringify({ event: "orb_relay_drained", count: 1 }),
      );
    } finally {
      consoleLog.mockRestore();
    }
  });

  it("drains Orb relay events and retains acks only for durably handled deliveries", async () => {
    const state: OrbRelayDrainState = { pendingAck: ["previous-delivery"], lastDrainAtMs: null };
    const relayEnv = {
      ORB_ENROLLMENT_SECRET: "secret",
      ORB_BROKER_URL: "https://orb.example",
    };
    const env = {} as Env;
    const drain = vi.fn().mockResolvedValue([
      { deliveryId: "queued-1", eventName: "pull_request", rawBody: "{}" },
      { deliveryId: "failed-1", eventName: "push", rawBody: "{}" },
      { deliveryId: "duplicate-1", eventName: "check_suite", rawBody: "{}" },
    ]);
    const enqueue = vi
      .fn()
      .mockResolvedValueOnce("queued")
      .mockResolvedValueOnce("enqueue_failed")
      .mockResolvedValueOnce("duplicate");
    const log = vi.fn();

    await drainOrbRelayWithMonitor({
      state,
      relayEnv,
      env,
      drain,
      enqueue,
      log,
    });

    expect(mocks.withPostHogMonitor).toHaveBeenCalledWith(
      "orb-relay-drain",
      { jobType: "orb-relay-drain", pendingAckCount: 1 },
      expect.any(Function),
    );
    expect(drain).toHaveBeenCalledWith(relayEnv, ["previous-delivery"]);
    expect(enqueue).toHaveBeenNthCalledWith(
      1,
      env,
      "queued-1",
      "pull_request",
      "{}",
    );
    expect(enqueue).toHaveBeenNthCalledWith(2, env, "failed-1", "push", "{}");
    expect(enqueue).toHaveBeenNthCalledWith(
      3,
      env,
      "duplicate-1",
      "check_suite",
      "{}",
    );
    expect(state.pendingAck).toEqual(["queued-1", "duplicate-1"]);
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ event: "orb_relay_drained", count: 3 }),
    );
    const metrics = await renderMetrics();
    expect(metrics).toContain('loopover_orb_relay_drains_total{result="events"} 1');
    expect(metrics).toContain('loopover_orb_webhook_total{event="pull_request",result="queued"} 1');
    expect(metrics).toContain('loopover_orb_webhook_total{event="other",result="enqueue_failed"} 1');
    expect(metrics).toContain('loopover_orb_webhook_total{event="check_suite",result="duplicate"} 1');
  });

  it("REGRESSION (#audit-orb-relay-enqueue-isolation): an enqueue that throws for one event does not abort the rest of the batch", async () => {
    const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
    const drain = vi.fn().mockResolvedValue([
      { deliveryId: "ok-1", eventName: "pull_request", rawBody: "{}" },
      { deliveryId: "throws-2", eventName: "issues", rawBody: "{}" },
      { deliveryId: "ok-3", eventName: "check_suite", rawBody: "{}" },
    ]);
    const enqueue = vi
      .fn()
      .mockResolvedValueOnce("queued")
      .mockRejectedValueOnce(new Error("D1 write error"))
      .mockResolvedValueOnce("queued");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await drainOrbRelayWithMonitor({
      state,
      relayEnv: {},
      env: {} as Env,
      drain,
      enqueue,
    });

    // All 3 events were attempted -- ok-3 was still reached even though throws-2 (the 2nd) rejected.
    expect(enqueue).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenNthCalledWith(3, {}, "ok-3", "check_suite", "{}");
    // throws-2 is NOT acked (the relay redelivers it next drain), but both successful events are.
    expect(state.pendingAck).toEqual(["ok-1", "ok-3"]);
    const logged = errors.mock.calls.map((c) => String(c[0])).find((line) => line.includes("orb_relay_enqueue_threw"));
    expect(logged).toBeDefined();
    expect(JSON.parse(logged!)).toMatchObject({ level: "error", event: "orb_relay_enqueue_threw", eventName: "issues", error: "D1 write error" });
    const metrics = await renderMetrics();
    expect(metrics).toContain('loopover_orb_webhook_total{event="pull_request",result="queued"} 1');
    expect(metrics).toContain('loopover_orb_webhook_total{event="issues",result="enqueue_failed"} 1');
    expect(metrics).toContain('loopover_orb_webhook_total{event="check_suite",result="queued"} 1');
    errors.mockRestore();
  });

  it("logs a non-Error enqueue rejection by stringifying it (the false ternary arm)", async () => {
    const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
    const drain = vi.fn().mockResolvedValue([{ deliveryId: "throws-1", eventName: "pull_request", rawBody: "{}" }]);
    const enqueue = vi.fn().mockRejectedValueOnce("not an Error instance");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue });

    const logged = errors.mock.calls.map((c) => String(c[0])).find((line) => line.includes("orb_relay_enqueue_threw"));
    expect(JSON.parse(logged!)).toMatchObject({ error: "not an Error instance" });
    errors.mockRestore();
  });

  // #7523 (piece 2 of #4902's design): a config_push row must never reach args.enqueue (which unconditionally
  // does JSON.parse(rawBody) as GitHubWebhookPayload) and must route to the dedicated receive-and-log handler.
  describe("kind-based dispatch (#7523)", () => {
    it("routes a kind='github_webhook' row (and a legacy row with no kind set) through the EXISTING enqueue path, unchanged", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      const drain = vi.fn().mockResolvedValue([
        { deliveryId: "webhook-1", eventName: "pull_request", rawBody: "{}", kind: "github_webhook" },
        { deliveryId: "legacy-1", eventName: "issues", rawBody: "{}" }, // no kind field at all (pre-#7523 shape)
      ]);
      const enqueue = vi.fn().mockResolvedValue("queued");
      const log = vi.fn();

      await drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue, log });

      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenNthCalledWith(1, {}, "webhook-1", "pull_request", "{}");
      expect(enqueue).toHaveBeenNthCalledWith(2, {}, "legacy-1", "issues", "{}");
      expect(state.pendingAck).toEqual(["webhook-1", "legacy-1"]);
      const metrics = await renderMetrics();
      expect(metrics).toContain('loopover_orb_webhook_total{event="pull_request",result="queued"} 1');
      expect(metrics).not.toContain("loopover_orb_config_push_received_total");
    });

    it("routes a kind='config_push' row to the dedicated handler instead, and does NOT call enqueue", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      const payload = { pushId: "push-1", message: "capability x is now available", capability: "x" };
      const drain = vi.fn().mockResolvedValue([
        { deliveryId: "push-1:111", eventName: "config_push", rawBody: JSON.stringify(payload), kind: "config_push" },
      ]);
      const enqueue = vi.fn();
      const log = vi.fn();

      await drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue, log });

      expect(enqueue).not.toHaveBeenCalled();
      expect(state.pendingAck).toEqual(["push-1:111"]);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "orb_config_push_received", deliveryId: "push-1:111", payload }));
      const metrics = await renderMetrics();
      expect(metrics).toContain("loopover_orb_config_push_received_total 1");
      expect(metrics).not.toContain("loopover_orb_webhook_total");
    });

    it("surfaces (not null) a config_push row whose rawBody isn't valid JSON, instead of throwing", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      const drain = vi.fn().mockResolvedValue([{ deliveryId: "push-2:222", eventName: "config_push", rawBody: "{not json", kind: "config_push" }]);
      const log = vi.fn();

      await drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue: vi.fn(), log });

      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "orb_config_push_received", deliveryId: "push-2:222", payload: null }));
      expect(state.pendingAck).toEqual(["push-2:222"]);
    });

    it("REGRESSION: a config_push handler that throws does not abort the rest of the batch and is not acked", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      const drain = vi.fn().mockResolvedValue([
        { deliveryId: "push-throws", eventName: "config_push", rawBody: "{}", kind: "config_push" },
        { deliveryId: "webhook-after", eventName: "pull_request", rawBody: "{}", kind: "github_webhook" },
      ]);
      const enqueue = vi.fn().mockResolvedValue("queued");
      // Throws only for the config_push event's own log call -- the loop's trailing "orb_relay_drained"
      // summary log (unrelated pre-existing behavior, called once more after the loop) must stay unaffected.
      const log = vi.fn((line: string) => {
        if (JSON.parse(line).event === "orb_config_push_received") throw new Error("log sink down");
      });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue, log });

      // The throwing config_push event is NOT acked, but the webhook event after it is still reached and acked.
      expect(state.pendingAck).toEqual(["webhook-after"]);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const logged = errors.mock.calls.map((c) => String(c[0])).find((line) => line.includes("orb_config_push_handler_threw"));
      expect(logged).toBeDefined();
      expect(JSON.parse(logged!)).toMatchObject({ level: "error", event: "orb_config_push_handler_threw", deliveryId: "push-throws", error: "log sink down" });
      errors.mockRestore();
    });

    it("logs a non-Error config_push handler throw by stringifying it (the false ternary arm, mirrors the webhook path's own test)", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      const drain = vi.fn().mockResolvedValue([{ deliveryId: "push-throws-2", eventName: "config_push", rawBody: "{}", kind: "config_push" }]);
      // Throws only for the config_push event's own log call -- the loop's trailing "orb_relay_drained"
      // summary log (unrelated pre-existing behavior, called once more after the loop) must stay unaffected.
      const log = vi.fn((line: string) => {
        // eslint-disable-next-line no-throw-literal -- deliberately a non-Error throw, exercising the ternary's false arm
        if (JSON.parse(line).event === "orb_config_push_received") throw "not an Error instance";
      });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue: vi.fn(), log });

      const logged = errors.mock.calls.map((c) => String(c[0])).find((line) => line.includes("orb_config_push_handler_threw"));
      expect(JSON.parse(logged!)).toMatchObject({ error: "not an Error instance" });
      errors.mockRestore();
    });

    it("defaults the log sink to console.log for a config_push row too (mirrors the webhook path's own default)", async () => {
      const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        await drainOrbRelayWithMonitor({
          state: { pendingAck: [], lastDrainAtMs: null },
          relayEnv: {},
          env: {} as Env,
          drain: vi.fn().mockResolvedValue([{ deliveryId: "push-3:333", eventName: "config_push", rawBody: "{}", kind: "config_push" }]),
          enqueue: vi.fn(),
        });
        expect(consoleLog).toHaveBeenCalledWith(JSON.stringify({ event: "orb_config_push_received", deliveryId: "push-3:333", payload: {} }));
      } finally {
        consoleLog.mockRestore();
      }
    });
  });

  it("clears previous Orb relay acks and stays quiet when the broker has no events", async () => {
    const state: OrbRelayDrainState = { pendingAck: ["previous-delivery"], lastDrainAtMs: null };
    const drain = vi.fn().mockResolvedValue([]);
    const enqueue = vi.fn();
    const log = vi.fn();

    await drainOrbRelayWithMonitor({
      state,
      relayEnv: {},
      env: {} as Env,
      drain,
      enqueue,
      log,
      nowMs: 5_000,
    });

    expect(state.pendingAck).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(await renderMetrics()).toContain('loopover_orb_relay_drains_total{result="empty"} 1');
    // An empty poll still proves the broker round-trip succeeded -- stamped even with zero events.
    expect(state.lastDrainAtMs).toBe(5_000);
  });

  it("stamps lastDrainAtMs with the real clock when no nowMs override is given", async () => {
    const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
    const before = Date.now();

    await drainOrbRelayWithMonitor({
      state,
      relayEnv: {},
      env: {} as Env,
      drain: vi.fn().mockResolvedValue([]),
      enqueue: vi.fn(),
    });

    expect(state.lastDrainAtMs).toBeGreaterThanOrEqual(before);
  });

  it("does not stamp drain progress when the production broker drain gets a non-ok response", async () => {
    const state: OrbRelayDrainState = { pendingAck: ["previous-delivery"], lastDrainAtMs: 1_000 };

    await expect(
      drainOrbRelayWithMonitor({
        state,
        relayEnv: { ORB_ENROLLMENT_SECRET: "s", ORB_BROKER_URL: "https://orb.example" },
        env: {} as Env,
        drain: (relayEnv, ack) => drainOrbRelay(relayEnv, ack, (async () => new Response("down", { status: 503 })) as typeof fetch),
        enqueue: vi.fn(),
        nowMs: 5_000,
      }),
    ).rejects.toThrow("orb_relay_drain_http_503");

    expect(state.pendingAck).toEqual(["previous-delivery"]);
    expect(state.lastDrainAtMs).toBe(1_000);
  });

  it("preserves pending Orb relay acks and skips the drain-progress stamp when the broker drain throws", async () => {
    const state: OrbRelayDrainState = { pendingAck: ["previous-delivery"], lastDrainAtMs: null };
    const drain = vi.fn().mockRejectedValue(new Error("broker down"));

    await expect(
      drainOrbRelayWithMonitor({
        state,
        relayEnv: {},
        env: {} as Env,
        drain,
        enqueue: vi.fn(),
      }),
    ).rejects.toThrow("broker down");

    expect(state.pendingAck).toEqual(["previous-delivery"]);
    expect(state.lastDrainAtMs).toBeNull();
  });

  describe("drain failure counting (#9128)", () => {
    it("counts a drain throw: increments the failed result series and the consecutive-failure streak, then rethrows", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      const drain = vi.fn().mockRejectedValue(new Error("broker down"));

      await expect(
        drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue: vi.fn() }),
      ).rejects.toThrow("broker down");

      expect(state.consecutiveFailures).toBe(1);
      expect(await renderMetrics()).toContain('loopover_orb_relay_drains_total{result="failed"} 1');
    });

    it("accumulates the consecutive-failure streak across repeated throws (a drain that only ever throws)", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      const drain = vi.fn().mockRejectedValue(new Error("still down"));

      for (let i = 0; i < 3; i++) {
        await expect(
          drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue: vi.fn() }),
        ).rejects.toThrow("still down");
      }

      // REGRESSION (#9128): a drain that only ever throws must produce a firing condition -- both the
      // consecutive-failure streak and lastDrainAtMs staying null (ageable from boot, see server.ts's own
      // gauge and isOrbRelayRegistrationAlerting) are exactly that condition.
      expect(state.consecutiveFailures).toBe(3);
      expect(state.lastDrainAtMs).toBeNull();
      expect(await renderMetrics()).toContain('loopover_orb_relay_drains_total{result="failed"} 3');
    });

    it("resets the consecutive-failure streak to 0 on the next drain that completes without throwing", async () => {
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null, consecutiveFailures: 2 };
      const drain = vi.fn().mockResolvedValue([]);

      await drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue: vi.fn(), nowMs: 5_000 });

      expect(state.consecutiveFailures).toBe(0);
      expect(state.lastDrainAtMs).toBe(5_000);
    });

    it("treats an absent consecutiveFailures field as 0 on the first throw (the ?? nullish arm)", async () => {
      // No consecutiveFailures key at all -- mirrors every pre-existing state literal in this test file / server.ts.
      const state: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: null };
      expect(state.consecutiveFailures).toBeUndefined();
      const drain = vi.fn().mockRejectedValue(new Error("broker down"));

      await expect(
        drainOrbRelayWithMonitor({ state, relayEnv: {}, env: {} as Env, drain, enqueue: vi.fn() }),
      ).rejects.toThrow("broker down");

      expect(state.consecutiveFailures).toBe(1);
    });
  });

  describe("isOrbRelayRegistrationAlerting", () => {
    it("does not alert below the failure streak with no drain-progress evidence yet (a lone boot-time hiccup)", () => {
      expect(isOrbRelayRegistrationAlerting({ consecutiveFailures: 1, drainLastAtMs: null, bootAtMs: 1_000, nowMs: 1_000 })).toBe(false);
      expect(isOrbRelayRegistrationAlerting({ consecutiveFailures: 2, drainLastAtMs: null, bootAtMs: 1_000, nowMs: 1_000 })).toBe(false);
    });

    it("does not alert below the failure streak while a known drain is still fresh", () => {
      expect(
        isOrbRelayRegistrationAlerting({ consecutiveFailures: 1, drainLastAtMs: 1_000, bootAtMs: 0, nowMs: 1_000 + ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS }),
      ).toBe(false); // exactly at the window boundary — not yet OVER it
    });

    it("alerts once the consecutive-failure streak reaches the threshold, regardless of drain freshness", () => {
      expect(isOrbRelayRegistrationAlerting({ consecutiveFailures: 3, drainLastAtMs: Date.now(), bootAtMs: 0, nowMs: Date.now() })).toBe(true);
      expect(isOrbRelayRegistrationAlerting({ consecutiveFailures: 4, drainLastAtMs: null, bootAtMs: 1_000, nowMs: 1_000 })).toBe(true);
    });

    it("alerts once a known last-drain timestamp goes stale past the no-progress window, even below the streak threshold", () => {
      expect(
        isOrbRelayRegistrationAlerting({ consecutiveFailures: 1, drainLastAtMs: 0, bootAtMs: 0, nowMs: ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS + 1 }),
      ).toBe(true);
    });

    it("defaults nowMs to the real clock when omitted", () => {
      expect(isOrbRelayRegistrationAlerting({ consecutiveFailures: 0, drainLastAtMs: Date.now(), bootAtMs: 0 })).toBe(false);
      expect(isOrbRelayRegistrationAlerting({ consecutiveFailures: 0, drainLastAtMs: Date.now() - ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS - 1, bootAtMs: 0 })).toBe(true);
    });

    // REGRESSION (#9128): a pull-mode instance that has NEVER completed a single drain tick (every attempt
    // throws since boot) must still escalate once it's been stuck past the no-progress window -- the exact
    // "-1 never fires" hole this issue fixes. Ages from bootAtMs, not a flat "insufficient signal" false.
    describe("never-drained-since-boot ages from bootAtMs, not a permanent false (#9128)", () => {
      it("does not alert while still within the no-progress grace period since boot", () => {
        expect(
          isOrbRelayRegistrationAlerting({ consecutiveFailures: 1, drainLastAtMs: null, bootAtMs: 0, nowMs: ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS }),
        ).toBe(false); // exactly at the boundary — not yet OVER it
      });

      it("alerts once a NEVER-drained instance has been stuck past the no-progress window since boot", () => {
        expect(
          isOrbRelayRegistrationAlerting({ consecutiveFailures: 1, drainLastAtMs: null, bootAtMs: 0, nowMs: ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS + 1 }),
        ).toBe(true);
      });
    });
  });

  describe("registerOrbRelayWithMonitor", () => {
    const freshState = (): OrbRelayRegistrationState => ({ registered: false, lastAttemptAtMs: null, attempts: 0, consecutiveFailures: 0 });

    it("logs and records the registered metric on the first successful attempt", async () => {
      const log = vi.fn();
      const state = freshState();
      state.attempts = 1; // the injected register() already bumped attempts before returning
      const register = vi.fn().mockResolvedValue({ status: "registered" });

      await registerOrbRelayWithMonitor({ env: { ORB_RELAY_MODE: "push" }, state, register, bootAtMs: 0, log });

      expect(mocks.withPostHogMonitor).toHaveBeenCalledWith(
        "orb-relay-register",
        { jobType: "orb-relay-register" },
        expect.any(Function),
      );
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({ event: "selfhost_orb_relay_register", mode: "push", attempts: 1 }),
      );
      expect(await renderMetrics()).toContain('loopover_orb_relay_register_total{mode="push",result="registered"} 1');
      // A first-try success is not a recovery -- no recovered series at all.
      expect(await renderMetrics()).not.toContain('result="recovered"');
    });

    it("logs a distinct recovered event and records the recovered metric when registration succeeds after prior failures", async () => {
      const log = vi.fn();
      const state = freshState();
      state.attempts = 3; // two prior failed attempts before this one succeeded
      const register = vi.fn().mockResolvedValue({ status: "registered" });

      await registerOrbRelayWithMonitor({ env: { ORB_RELAY_MODE: "pull" }, state, register, bootAtMs: 0, log });

      expect(log).toHaveBeenCalledWith(
        JSON.stringify({ event: "selfhost_orb_relay_register_recovered", mode: "pull", attempts: 3 }),
      );
      expect(await renderMetrics()).toContain('loopover_orb_relay_register_total{mode="pull",result="recovered"} 1');
    });

    it("warns (not errors) on a single pull-mode failure below the streak threshold with no drain-progress evidence yet", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const state = freshState();
        state.attempts = 1;
        state.consecutiveFailures = 1;
        const register = vi.fn().mockResolvedValue({ status: "failed", reason: "http_500" });

        // bootAtMs = right now: the process just started, well inside the no-progress grace period (#9128).
        await registerOrbRelayWithMonitor({ env: { ORB_RELAY_MODE: "pull" }, state, register, bootAtMs: Date.now() });

        expect(warnSpy).toHaveBeenCalledWith(
          JSON.stringify({ level: "warn", event: "selfhost_orb_relay_register_failed", mode: "pull", error: "http_500", attempts: 1, consecutiveFailures: 1 }),
        );
        expect(errorSpy).not.toHaveBeenCalled();
        expect(await renderMetrics()).toContain('loopover_orb_relay_register_total{mode="pull",result="failed"} 1');
      } finally {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("stays a warning while orb_relay_drained keeps firing, even across several failures under the streak threshold", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const state = freshState();
        state.attempts = 1;
        state.consecutiveFailures = 1; // one hiccup, still under ORB_RELAY_REGISTER_UNHEALTHY_FAILURE_STREAK
        const drainState: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: 1_000 }; // relay drained recently
        const register = vi.fn().mockResolvedValue({ status: "failed", reason: "timeout" });

        await registerOrbRelayWithMonitor({
          env: { ORB_RELAY_MODE: "pull" },
          state,
          register,
          drainState,
          bootAtMs: 0,
          nowMs: 1_000 + 60_000, // well inside ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS
        });

        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it("escalates a pull-mode failure to an error once the consecutive-failure streak crosses the threshold", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const state = freshState();
        state.attempts = 3;
        state.consecutiveFailures = 3; // == ORB_RELAY_REGISTER_UNHEALTHY_FAILURE_STREAK
        const drainState: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: 1_000 }; // still draining fine
        const register = vi.fn().mockResolvedValue({ status: "failed", reason: "http_500" });

        await registerOrbRelayWithMonitor({ env: { ORB_RELAY_MODE: "pull" }, state, register, drainState, bootAtMs: 0, nowMs: 2_000 });

        expect(errorSpy).toHaveBeenCalledWith(
          JSON.stringify({ level: "error", event: "selfhost_orb_relay_register_failed", mode: "pull", error: "http_500", attempts: 3, consecutiveFailures: 3 }),
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("escalates a pull-mode failure to an error once the drain loop has gone quiet past the no-progress window", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const state = freshState();
        state.attempts = 1;
        state.consecutiveFailures = 1; // below the streak threshold on its own
        const drainState: OrbRelayDrainState = { pendingAck: [], lastDrainAtMs: 0 };
        const register = vi.fn().mockResolvedValue({ status: "failed", reason: "timeout" });

        await registerOrbRelayWithMonitor({
          env: { ORB_RELAY_MODE: "pull" },
          state,
          register,
          drainState,
          bootAtMs: 0,
          nowMs: ORB_RELAY_DRAIN_NO_PROGRESS_WINDOW_MS + 1,
        });

        expect(errorSpy).toHaveBeenCalledWith(
          JSON.stringify({ level: "error", event: "selfhost_orb_relay_register_failed", mode: "pull", error: "timeout", attempts: 1, consecutiveFailures: 1 }),
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("errors (not warns) on a push-mode failure, defaulting the reason to 'unknown' when absent", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const state = freshState();
        state.attempts = 1;
        state.consecutiveFailures = 1;
        const register = vi.fn().mockResolvedValue({ status: "failed" });

        await registerOrbRelayWithMonitor({ env: {}, state, register, bootAtMs: 0 });

        expect(errorSpy).toHaveBeenCalledWith(
          JSON.stringify({ level: "error", event: "selfhost_orb_relay_register_failed", mode: "push", error: "unknown", attempts: 1, consecutiveFailures: 1 }),
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("stays silent (no log, no metric) for skipped / already-registered / backoff outcomes", async () => {
      const log = vi.fn();
      for (const status of ["skipped", "already_registered", "backoff"] as const) {
        const register = vi.fn().mockResolvedValue({ status });
        await registerOrbRelayWithMonitor({ env: {}, state: freshState(), register, bootAtMs: 0, log });
      }
      expect(log).not.toHaveBeenCalled();
      expect(await renderMetrics()).not.toContain("loopover_orb_relay_register_total");
    });

    it("uses console.log as the default logger", async () => {
      const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const state = freshState();
        state.attempts = 1;
        await registerOrbRelayWithMonitor({
          env: { ORB_RELAY_MODE: "push" },
          state,
          register: vi.fn().mockResolvedValue({ status: "registered" }),
          bootAtMs: 0,
        });
        expect(consoleLog).toHaveBeenCalledWith(
          JSON.stringify({ event: "selfhost_orb_relay_register", mode: "push", attempts: 1 }),
        );
      } finally {
        consoleLog.mockRestore();
      }
    });
  });

  describe("withOrbRelayDrainReentrancyGuard (GITTENSORY-12 -- make a skipped-overlap tick observable, not silent)", () => {
    it("skips a concurrent call while the wrapped run is still in flight, counting + logging the overlap instead of staying silent", async () => {
      let resolveFirst: () => void = () => {};
      const first = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      const run = vi.fn(() => first);
      const guarded = withOrbRelayDrainReentrancyGuard(run);
      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const firstCall = guarded(); // not yet resolved -- run() is "in flight"
      expect(run).toHaveBeenCalledTimes(1);

      await guarded(); // fires while the first call is still pending
      expect(run).toHaveBeenCalledTimes(1); // the real work was NOT invoked a second time
      expect(consoleWarn).toHaveBeenCalledWith(
        JSON.stringify({ level: "warn", event: "orb_relay_drain_skipped_overlap" }),
      );
      expect(await renderMetrics()).toContain("loopover_orb_relay_drain_skipped_total 1");

      consoleWarn.mockRestore();
      resolveFirst();
      await firstCall;
    });

    it("runs the real work again once the previous tick has completed -- no overlap once nothing is in flight", async () => {
      const run = vi.fn().mockResolvedValue(undefined);
      const guarded = withOrbRelayDrainReentrancyGuard(run);

      await guarded();
      await guarded();
      expect(run).toHaveBeenCalledTimes(2); // sequential calls each reach the real work -- no overlap to skip
      expect(await renderMetrics()).not.toContain("loopover_orb_relay_drain_skipped_total");
    });

    it("REGRESSION: clears the in-flight flag even when the wrapped run throws, so the NEXT tick is not skipped forever", async () => {
      const run = vi.fn().mockRejectedValueOnce(new Error("broker down")).mockResolvedValueOnce(undefined);
      const guarded = withOrbRelayDrainReentrancyGuard(run);

      // The guard itself doesn't swallow errors (the finally only resets the flag) -- callers still see and
      // handle failures exactly like before this was extracted (server.ts's own .catch() around drainRelay()).
      await expect(guarded()).rejects.toThrow("broker down");
      await guarded(); // the flag was still cleared, so this reaches the real work again instead of skipping
      expect(run).toHaveBeenCalledTimes(2);
    });
  });
});
