import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Duration, Effect, Fiber, Layer, Logger, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  GIB,
  MINUTE_MS,
  SECOND_MS,
  defaultWatchdogConfig,
  type WatchdogConfig,
} from "../src/config.ts";
import { CommandError } from "../src/errors.ts";
import type { FootprintMeasurement, ZedProcessTree } from "../src/parsers.ts";
import {
  EMPTY_WATCHDOG_STATE,
  Notifier,
  ProcessMonitor,
  StateStore,
  SystemActivity,
  WatchdogConfigService,
  ZedController,
  type WatchdogState,
} from "../src/services.ts";
import { runWatchdogOnce, type TriggerReason } from "../src/watchdog.ts";

const START_TIME_MS = 1_700_000_000_000;

interface HarnessOptions {
  readonly config?: Partial<WatchdogConfig>;
  readonly processTree?: Option.Option<ZedProcessTree>;
  readonly footprint?: Option.Option<FootprintMeasurement>;
  readonly isPidAliveSequence?: ReadonlyArray<boolean>;
  readonly isFrontmost?: boolean;
  readonly hidIdleTimeMs?: number;
  readonly initialState?: WatchdogState;
  readonly notifyError?: CommandError;
  readonly quitError?: CommandError;
  readonly relaunchError?: CommandError;
}

interface RecordedSideEffects {
  readonly quitCalls: number;
  readonly relaunchCalls: number;
  readonly hidIdleCalls: number;
  readonly notifications: ReadonlyArray<{ readonly title: string; readonly message: string }>;
  readonly savedStates: ReadonlyArray<WatchdogState>;
  readonly currentState: WatchdogState;
}

const makeFootprint = (mainGiB: number, treeGiB: number, mainPid = 1000): FootprintMeasurement => {
  const mainBytes = Math.round(mainGiB * GIB);
  const treeBytes = Math.round(treeGiB * GIB);
  return {
    mainBytes,
    treeBytes,
    byPid: new Map([[mainPid, mainBytes]]),
  };
};

const makeCommandError = (command: string, message = "boom"): CommandError => {
  return new CommandError({
    command,
    message,
    exitCode: 1,
    stderr: message,
  });
};

const createHarness = (options: HarnessOptions = {}) => {
  const config: WatchdogConfig = {
    ...defaultWatchdogConfig("/tmp"),
    ...options.config,
  };
  const tree =
    options.processTree !== undefined
      ? options.processTree
      : Option.some<ZedProcessTree>({ mainPid: 1000, allPids: [1000, 1001, 1002] });
  const mainPid = Option.isSome(tree) ? tree.value.mainPid : 1000;
  const footprint =
    options.footprint !== undefined
      ? options.footprint
      : Option.some(makeFootprint(9, 17, mainPid));
  const aliveSeq = options.isPidAliveSequence ?? [false];

  let aliveIndex = 0;
  let quitCalls = 0;
  let relaunchCalls = 0;
  let hidIdleCalls = 0;
  let currentState: WatchdogState = options.initialState ?? EMPTY_WATCHDOG_STATE;
  const notifications: Array<{ readonly title: string; readonly message: string }> = [];
  const savedStates: Array<WatchdogState> = [];

  const layer = Layer.mergeAll(
    TestClock.layer(),
    Logger.layer([]),
    Layer.succeed(WatchdogConfigService, config),
    Layer.succeed(
      ProcessMonitor,
      ProcessMonitor.of({
        findZedProcessTree: () => Effect.succeed(tree),
        measureFootprint: () => Effect.succeed(footprint),
        isPidAlive: () => {
          return Effect.sync(() => {
            const next = aliveSeq[Math.min(aliveIndex, aliveSeq.length - 1)] ?? false;
            aliveIndex += 1;
            return next;
          });
        },
      }),
    ),
    Layer.succeed(
      SystemActivity,
      SystemActivity.of({
        isZedFrontmost: () => Effect.succeed(options.isFrontmost ?? false),
        getHidIdleTimeMs: () => {
          return Effect.sync(() => {
            hidIdleCalls += 1;
            return options.hidIdleTimeMs ?? 10 * MINUTE_MS;
          });
        },
      }),
    ),
    Layer.succeed(
      ZedController,
      ZedController.of({
        requestGracefulQuit: () => {
          return Effect.suspend(() => {
            quitCalls += 1;
            return options.quitError !== undefined ? Effect.fail(options.quitError) : Effect.void;
          });
        },
        relaunchInBackground: () => {
          return Effect.suspend(() => {
            relaunchCalls += 1;
            return options.relaunchError !== undefined
              ? Effect.fail(options.relaunchError)
              : Effect.void;
          });
        },
      }),
    ),
    Layer.succeed(
      Notifier,
      Notifier.of({
        notify: (title, message) => {
          return Effect.suspend(() => {
            if (options.notifyError !== undefined) {
              return Effect.fail(options.notifyError);
            }
            notifications.push({ title, message });
            return Effect.void;
          });
        },
      }),
    ),
    Layer.succeed(
      StateStore,
      StateStore.of({
        load: () => Effect.sync(() => currentState),
        save: (nextState) => {
          return Effect.sync(() => {
            currentState = nextState;
            savedStates.push(nextState);
          });
        },
      }),
    ),
  );

  const getEffects = (): RecordedSideEffects => {
    return {
      quitCalls,
      relaunchCalls,
      hidIdleCalls,
      notifications: [...notifications],
      savedStates: [...savedStates],
      currentState,
    };
  };

  return { layer, getEffects };
};

const runOnceAtStartTime = (harness: ReturnType<typeof createHarness>) => {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(START_TIME_MS);
      return yield* runWatchdogOnce();
    }).pipe(Effect.provide(harness.layer)),
  );
};

describe("runWatchdogOnce", () => {
  it("reports not-running and performs no side effects when Zed is absent or exits during measurement", async () => {
    const absentHarness = createHarness({ processTree: Option.none() });
    const absentResult = await runOnceAtStartTime(absentHarness);
    assert.equal(absentResult.outcome, "not-running");
    assert.equal(absentHarness.getEffects().quitCalls, 0);
    assert.equal(absentHarness.getEffects().relaunchCalls, 0);
    assert.equal(absentHarness.getEffects().notifications.length, 0);
    assert.equal(absentHarness.getEffects().savedStates.length, 0);

    const exitedMidCheckHarness = createHarness({ footprint: Option.none() });
    const exitedResult = await runOnceAtStartTime(exitedMidCheckHarness);
    assert.equal(exitedResult.outcome, "not-running");
    assert.equal(exitedMidCheckHarness.getEffects().quitCalls, 0);
    assert.equal(exitedMidCheckHarness.getEffects().relaunchCalls, 0);
    assert.equal(exitedMidCheckHarness.getEffects().savedStates.length, 0);
  });

  it("does not restart when both main and tree footprints stay within thresholds", async () => {
    const harness = createHarness({
      footprint: Option.some(makeFootprint(8, 16)),
    });
    const result = await runOnceAtStartTime(harness);

    assert.equal(result.outcome, "within-threshold");
    const effects = harness.getEffects();
    assert.equal(effects.quitCalls, 0);
    assert.equal(effects.relaunchCalls, 0);
  });

  it("triggers restart for main-only, tree-only, and combined threshold breaches", async () => {
    const cases: ReadonlyArray<{
      readonly mainGiB: number;
      readonly treeGiB: number;
      readonly expectedReasons: ReadonlyArray<TriggerReason>;
    }> = [
      { mainGiB: 8.5, treeGiB: 10, expectedReasons: ["main-threshold"] },
      { mainGiB: 4, treeGiB: 16.5, expectedReasons: ["tree-threshold"] },
      { mainGiB: 9, treeGiB: 18, expectedReasons: ["main-threshold", "tree-threshold"] },
    ];

    for (const testCase of cases) {
      const harness = createHarness({
        footprint: Option.some(makeFootprint(testCase.mainGiB, testCase.treeGiB)),
        isFrontmost: false,
        isPidAliveSequence: [false],
      });
      const result = await runOnceAtStartTime(harness);

      assert.equal(result.outcome, "restarted");
      assert.deepEqual(result.triggerReasons, testCase.expectedReasons);
      const effects = harness.getEffects();
      assert.equal(effects.quitCalls, 1);
      assert.equal(effects.relaunchCalls, 1);
      assert.equal(effects.notifications.length, 1);
      assert.equal(effects.currentState.lastRestartAtMs, START_TIME_MS);
    }
  });

  it("skips restart while within the 60-minute restart cooldown and restarts after it expires", async () => {
    const harness = createHarness({
      footprint: Option.some(makeFootprint(10, 20)),
      isFrontmost: false,
      isPidAliveSequence: [false],
      initialState: {
        lastRestartAtMs: START_TIME_MS - 20 * MINUTE_MS,
        lastNotifyAtMs: null,
      },
    });

    const program = Effect.gen(function* () {
      yield* TestClock.setTime(START_TIME_MS);
      const duringCooldown = yield* runWatchdogOnce();
      yield* TestClock.adjust(Duration.minutes(40));
      const afterCooldown = yield* runWatchdogOnce();
      return { duringCooldown, afterCooldown };
    });

    const { duringCooldown, afterCooldown } = await Effect.runPromise(
      program.pipe(Effect.provide(harness.layer)),
    );

    assert.equal(duringCooldown.outcome, "restart-cooldown");
    assert.equal(duringCooldown.remainingMs, 40 * MINUTE_MS);
    assert.equal(afterCooldown.outcome, "restarted");
    assert.equal(harness.getEffects().relaunchCalls, 1);
  });

  it("defers restart when Zed is frontmost and idle < 5m, enforcing 15m notification cooldown", async () => {
    const harness = createHarness({
      footprint: Option.some(makeFootprint(11, 22)),
      isFrontmost: true,
      hidIdleTimeMs: 2 * MINUTE_MS,
    });

    const program = Effect.gen(function* () {
      yield* TestClock.setTime(START_TIME_MS);
      const first = yield* runWatchdogOnce();

      yield* TestClock.adjust(Duration.minutes(10));
      const second = yield* runWatchdogOnce();

      yield* TestClock.adjust(Duration.minutes(6));
      const third = yield* runWatchdogOnce();

      return { first, second, third };
    });

    const { first, second, third } = await Effect.runPromise(
      program.pipe(Effect.provide(harness.layer)),
    );

    assert.equal(first.outcome, "deferred-active");
    assert.equal(first.notified, true);
    assert.equal(second.outcome, "deferred-active");
    assert.equal(second.notified, false);
    assert.equal(third.outcome, "deferred-active");
    assert.equal(third.notified, true);

    const effects = harness.getEffects();
    assert.equal(effects.quitCalls, 0);
    assert.equal(effects.relaunchCalls, 0);
    assert.equal(effects.notifications.length, 2);
  });

  it("restarts when user is active in another app without querying HID idle time", async () => {
    const harness = createHarness({
      footprint: Option.some(makeFootprint(10, 18)),
      isFrontmost: false,
      hidIdleTimeMs: 30 * SECOND_MS,
      isPidAliveSequence: [false],
    });

    const result = await runOnceAtStartTime(harness);
    assert.equal(result.outcome, "restarted");
    assert.equal(harness.getEffects().relaunchCalls, 1);
    assert.equal(harness.getEffects().hidIdleCalls, 0);
  });

  it("restarts when Zed is frontmost but user has been idle for at least 5 minutes", async () => {
    const harness = createHarness({
      footprint: Option.some(makeFootprint(10, 18)),
      isFrontmost: true,
      hidIdleTimeMs: 5 * MINUTE_MS,
      isPidAliveSequence: [false],
    });

    const result = await runOnceAtStartTime(harness);

    assert.equal(result.outcome, "restarted");
    assert.equal(harness.getEffects().relaunchCalls, 1);
    assert.equal(harness.getEffects().hidIdleCalls, 1);
  });

  it("waits for graceful quit across poll intervals and relaunches once Zed exits", async () => {
    const harness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
      isPidAliveSequence: [true, true, false],
    });

    const program = Effect.gen(function* () {
      yield* TestClock.setTime(START_TIME_MS);
      const fiber = yield* runWatchdogOnce().pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(500));
      yield* TestClock.adjust(Duration.millis(500));
      return yield* Fiber.join(fiber);
    });

    const result = await Effect.runPromise(program.pipe(Effect.provide(harness.layer)));

    assert.equal(result.outcome, "restarted");
    const effects = harness.getEffects();
    assert.equal(effects.quitCalls, 1);
    assert.equal(effects.relaunchCalls, 1);
    assert.equal(effects.currentState.lastRestartAtMs, START_TIME_MS + 1000);
    assert.equal(effects.notifications.length, 1);
  });

  it("aborts restart and respects notify cooldown when graceful quit times out after 15s", async () => {
    const freshHarness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
      isPidAliveSequence: [true],
    });

    const runTimeout = (harness: ReturnType<typeof createHarness>) => {
      return Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(START_TIME_MS);
          const fiber = yield* runWatchdogOnce().pipe(Effect.forkChild);
          yield* TestClock.adjust(Duration.seconds(15));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(harness.layer)),
      );
    };

    const freshResult = await runTimeout(freshHarness);
    assert.equal(freshResult.outcome, "quit-timeout");
    assert.equal(freshResult.notified, true);
    assert.equal(freshHarness.getEffects().quitCalls, 1);
    assert.equal(freshHarness.getEffects().relaunchCalls, 0);
    assert.equal(freshHarness.getEffects().currentState.lastRestartAtMs, null);
    assert.equal(
      freshHarness.getEffects().currentState.lastNotifyAtMs,
      START_TIME_MS + 15 * SECOND_MS,
    );

    const recentNotifyAt = START_TIME_MS - 5 * MINUTE_MS;
    const cooledHarness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
      isPidAliveSequence: [true],
      initialState: {
        lastRestartAtMs: null,
        lastNotifyAtMs: recentNotifyAt,
      },
    });
    const cooledResult = await runTimeout(cooledHarness);
    assert.equal(cooledResult.outcome, "quit-timeout");
    assert.equal(cooledResult.notified, false);
    assert.equal(cooledHarness.getEffects().notifications.length, 0);
    assert.equal(cooledHarness.getEffects().savedStates.length, 0);
  });

  it("handles notification failures gracefully without corrupting persisted timestamps", async () => {
    const notifyError = makeCommandError("osascript", "notification denied");
    const priorNotifyAt = START_TIME_MS - 30 * MINUTE_MS;

    const deferredHarness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: true,
      hidIdleTimeMs: 30 * SECOND_MS,
      notifyError,
    });
    const deferredResult = await runOnceAtStartTime(deferredHarness);
    assert.equal(deferredResult.outcome, "deferred-active");
    assert.equal(deferredResult.notified, false);
    assert.equal(deferredHarness.getEffects().savedStates.length, 0);

    const timeoutHarness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
      isPidAliveSequence: [true],
      notifyError,
    });
    const timeoutResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        const fiber = yield* runWatchdogOnce().pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(15));
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(timeoutHarness.layer)),
    );
    assert.equal(timeoutResult.outcome, "quit-timeout");
    assert.equal(timeoutResult.notified, false);
    assert.equal(timeoutHarness.getEffects().savedStates.length, 0);

    const restartHarness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
      isPidAliveSequence: [false],
      initialState: {
        lastRestartAtMs: null,
        lastNotifyAtMs: priorNotifyAt,
      },
      notifyError,
    });
    const restartResult = await runOnceAtStartTime(restartHarness);
    assert.equal(restartResult.outcome, "restarted");
    assert.equal(restartHarness.getEffects().currentState.lastRestartAtMs, START_TIME_MS);
    assert.equal(restartHarness.getEffects().currentState.lastNotifyAtMs, priorNotifyAt);
  });

  it("propagates quit and relaunch errors without recording a restart", async () => {
    const quitFailHarness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
      quitError: makeCommandError("osascript", "quit failed"),
    });
    const quitError = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        return yield* runWatchdogOnce().pipe(Effect.flip);
      }).pipe(Effect.provide(quitFailHarness.layer)),
    );
    assert.equal(quitError._tag, "CommandError");
    assert.equal(quitFailHarness.getEffects().relaunchCalls, 0);
    assert.equal(quitFailHarness.getEffects().savedStates.length, 0);

    const relaunchFailHarness = createHarness({
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
      isPidAliveSequence: [false],
      relaunchError: makeCommandError("open", "open failed"),
    });
    const relaunchError = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        return yield* runWatchdogOnce().pipe(Effect.flip);
      }).pipe(Effect.provide(relaunchFailHarness.layer)),
    );
    assert.equal(relaunchError._tag, "CommandError");
    assert.equal(relaunchFailHarness.getEffects().quitCalls, 1);
    assert.equal(relaunchFailHarness.getEffects().relaunchCalls, 1);
    assert.equal(relaunchFailHarness.getEffects().savedStates.length, 0);
  });

  it("performs no quit, relaunch, notification, or state write in --dry-run mode", async () => {
    const restartHarness = createHarness({
      config: { dryRun: true },
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: false,
    });
    const wouldRestart = await runOnceAtStartTime(restartHarness);
    assert.equal(wouldRestart.outcome, "dry-run-would-restart");
    assert.equal(restartHarness.getEffects().quitCalls, 0);
    assert.equal(restartHarness.getEffects().relaunchCalls, 0);
    assert.equal(restartHarness.getEffects().notifications.length, 0);
    assert.equal(restartHarness.getEffects().savedStates.length, 0);

    const activeHarness = createHarness({
      config: { dryRun: true },
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: true,
      hidIdleTimeMs: 30 * SECOND_MS,
    });
    const wouldDefer = await runOnceAtStartTime(activeHarness);
    assert.equal(wouldDefer.outcome, "dry-run-deferred-active");
    assert.equal(wouldDefer.wouldNotify, true);
    assert.equal(activeHarness.getEffects().notifications.length, 0);
    assert.equal(activeHarness.getEffects().savedStates.length, 0);

    const cooledActiveHarness = createHarness({
      config: { dryRun: true },
      footprint: Option.some(makeFootprint(12, 26)),
      isFrontmost: true,
      hidIdleTimeMs: 30 * SECOND_MS,
      initialState: {
        lastRestartAtMs: null,
        lastNotifyAtMs: START_TIME_MS - 5 * MINUTE_MS,
      },
    });
    const cooledDefer = await runOnceAtStartTime(cooledActiveHarness);
    assert.equal(cooledDefer.outcome, "dry-run-deferred-active");
    assert.equal(cooledDefer.wouldNotify, false);
  });
});

describe("StateStore.live", () => {
  it("persists state, recovers from malformed or schema-invalid JSON, and surfaces filesystem errors", async (t) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "zed-watchdog-test-"));
    t.after(async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    const configLayer = Layer.succeed(WatchdogConfigService, {
      ...defaultWatchdogConfig(tempDir),
      runtimeDir: tempDir,
    });
    const storeLayer = StateStore.live.pipe(
      Layer.provide(Layer.mergeAll(configLayer, NodeServices.layer)),
      Layer.merge(Logger.layer([])),
    );

    const roundTrip = Effect.gen(function* () {
      const store = yield* StateStore;
      const initial = yield* store.load();
      const updated: WatchdogState = {
        lastRestartAtMs: START_TIME_MS,
        lastNotifyAtMs: START_TIME_MS + 1000,
      };
      yield* store.save(updated);
      const reloaded = yield* store.load();
      return { initial, updated, reloaded };
    });

    const { initial, updated, reloaded } = await Effect.runPromise(
      roundTrip.pipe(Effect.provide(storeLayer)),
    );
    assert.deepEqual(initial, EMPTY_WATCHDOG_STATE);
    assert.deepEqual(reloaded, updated);

    const statePath = path.join(tempDir, "state.json");
    await fs.writeFile(statePath, "{invalid json", "utf8");
    const recoveredSyntax = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        return yield* store.load();
      }).pipe(Effect.provide(storeLayer)),
    );
    assert.deepEqual(recoveredSyntax, EMPTY_WATCHDOG_STATE);

    await fs.writeFile(
      statePath,
      JSON.stringify({ lastRestartAtMs: "not-a-number", lastNotifyAtMs: null }),
      "utf8",
    );
    const recoveredSchema = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        return yield* store.load();
      }).pipe(Effect.provide(storeLayer)),
    );
    assert.deepEqual(recoveredSchema, EMPTY_WATCHDOG_STATE);

    // Non-ENOENT read error (state.json is a directory) -> StateStoreError
    await fs.rm(statePath, { force: true });
    await fs.mkdir(statePath);
    const readError = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        return yield* store.load().pipe(Effect.flip);
      }).pipe(Effect.provide(storeLayer)),
    );
    assert.equal(readError._tag, "StateStoreError");

    // Rename failure (target is a non-empty directory) -> StateStoreError + no orphan .tmp file
    await fs.writeFile(path.join(statePath, "blocker"), "x", "utf8");
    const saveError = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        return yield* store.save(EMPTY_WATCHDOG_STATE).pipe(Effect.flip);
      }).pipe(Effect.provide(storeLayer)),
    );
    assert.equal(saveError._tag, "StateStoreError");
    const leftoverFiles = (await fs.readdir(tempDir)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftoverFiles, []);
  });
});
