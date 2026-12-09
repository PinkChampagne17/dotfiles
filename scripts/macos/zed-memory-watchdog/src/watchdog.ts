import { Array as EffectArray, Clock, Duration, Effect, Option, Schedule } from "effect";
import { formatBytesAsGiB, formatDuration, type WatchdogConfig } from "./config.ts";
import type { FootprintMeasurement } from "./parsers.ts";
import {
  Notifier,
  ProcessMonitor,
  StateStore,
  SystemActivity,
  WatchdogConfigService,
  ZedController,
  type WatchdogState,
} from "./services.ts";

export type TriggerReason = "main-threshold" | "tree-threshold";
export type TriggerReasons = EffectArray.NonEmptyReadonlyArray<TriggerReason>;

export type WatchdogOutcome =
  | { readonly outcome: "not-running" }
  | {
      readonly outcome: "within-threshold";
      readonly mainPid: number;
      readonly processCount: number;
      readonly footprint: FootprintMeasurement;
    }
  | {
      readonly outcome: "restart-cooldown";
      readonly mainPid: number;
      readonly footprint: FootprintMeasurement;
      readonly triggerReasons: TriggerReasons;
      readonly remainingMs: number;
    }
  | {
      readonly outcome: "deferred-active";
      readonly mainPid: number;
      readonly footprint: FootprintMeasurement;
      readonly triggerReasons: TriggerReasons;
      readonly hidIdleTimeMs: number;
      readonly notified: boolean;
    }
  | {
      readonly outcome: "dry-run-deferred-active";
      readonly mainPid: number;
      readonly footprint: FootprintMeasurement;
      readonly triggerReasons: TriggerReasons;
      readonly hidIdleTimeMs: number;
      readonly wouldNotify: boolean;
    }
  | {
      readonly outcome: "dry-run-would-restart";
      readonly mainPid: number;
      readonly footprint: FootprintMeasurement;
      readonly triggerReasons: TriggerReasons;
    }
  | {
      readonly outcome: "quit-timeout";
      readonly mainPid: number;
      readonly footprint: FootprintMeasurement;
      readonly triggerReasons: TriggerReasons;
      readonly notified: boolean;
    }
  | {
      readonly outcome: "restarted";
      readonly mainPid: number;
      readonly footprint: FootprintMeasurement;
      readonly triggerReasons: TriggerReasons;
    };

export type ActiveUserCheck =
  | { readonly isFrontmost: false }
  | { readonly isFrontmost: true; readonly hidIdleTimeMs: number };

export type ActiveUserDecision =
  | {
      readonly _tag: "DeferActive";
      readonly hidIdleTimeMs: number;
      readonly canNotify: boolean;
    }
  | { readonly _tag: "Restart" };

const NOTIFICATION_TITLE = "Zed Memory Watchdog";

function* exceededTriggerReasons(
  footprint: FootprintMeasurement,
  mainThresholdBytes: number,
  treeThresholdBytes: number,
): Generator<TriggerReason> {
  if (footprint.mainBytes > mainThresholdBytes) {
    yield "main-threshold";
  }
  if (footprint.treeBytes > treeThresholdBytes) {
    yield "tree-threshold";
  }
}

const formatMemorySummary = (
  footprint: FootprintMeasurement,
  processCount: number,
): string => {
  return `main=${formatBytesAsGiB(footprint.mainBytes)}, tree=${formatBytesAsGiB(footprint.treeBytes)} (${processCount} procs)`;
};

const isNotifyCooldownElapsed = (
  state: WatchdogState,
  nowMs: number,
  notifyCooldownMs: number,
): boolean => {
  if (state.lastNotifyAtMs === null) {
    return true;
  }
  return nowMs - state.lastNotifyAtMs >= notifyCooldownMs;
};

const getRestartCooldownRemainingMs = (
  state: WatchdogState,
  nowMs: number,
  restartCooldownMs: number,
): Option.Option<number> => {
  if (state.lastRestartAtMs === null) {
    return Option.none();
  }
  const elapsedMs = nowMs - state.lastRestartAtMs;
  return elapsedMs < restartCooldownMs ? Option.some(restartCooldownMs - elapsedMs) : Option.none();
};

const evaluateActiveUserDecision = (params: {
  readonly state: WatchdogState;
  readonly config: WatchdogConfig;
  readonly nowMs: number;
  readonly activity: ActiveUserCheck;
}): ActiveUserDecision => {
  const { state, config, nowMs, activity } = params;
  if (activity.isFrontmost && activity.hidIdleTimeMs < config.activeIdleThresholdMs) {
    return {
      _tag: "DeferActive",
      hidIdleTimeMs: activity.hidIdleTimeMs,
      canNotify: isNotifyCooldownElapsed(state, nowMs, config.notifyCooldownMs),
    };
  }
  return { _tag: "Restart" };
};

const waitForProcessExit = Effect.fn("waitForProcessExit")(function*(
  mainPid: number,
  timeoutMs: number,
  pollIntervalMs: number,
) {
  const processMonitor = yield* ProcessMonitor;
  const exited = yield* processMonitor.isPidAlive(mainPid).pipe(
    Effect.repeat(($) =>
      $(Schedule.spaced(Duration.millis(pollIntervalMs))).pipe(
        Schedule.while(({ input: alive }) => alive),
      ),
    ),
    Effect.as(true),
    Effect.timeoutOption(Duration.millis(timeoutMs)),
  );
  return Option.isSome(exited);
});

export const runWatchdogOnce = Effect.fn("runWatchdogOnce")(function*() {
  const config = yield* WatchdogConfigService;
  const processMonitor = yield* ProcessMonitor;
  const systemActivity = yield* SystemActivity;
  const zedController = yield* ZedController;
  const notifier = yield* Notifier;
  const stateStore = yield* StateStore;

  const tryNotify = Effect.fnUntraced(function*(message: string) {
    return yield* notifier.notify(NOTIFICATION_TITLE, message).pipe(
      Effect.as(true),
      Effect.catchTag("CommandError", (error) => {
        return Effect.logWarning(`Failed to send macOS notification: ${error.message}`).pipe(
          Effect.as(false),
        );
      }),
    );
  });

  const treeOption = yield* processMonitor.findZedProcessTree();
  if (Option.isNone(treeOption)) {
    yield* Effect.logInfo("Zed is not running; nothing to check.");
    return { outcome: "not-running" } satisfies WatchdogOutcome;
  }
  const tree = treeOption.value;

  const footprintOption = yield* processMonitor.measureFootprint(tree);
  if (Option.isNone(footprintOption)) {
    yield* Effect.logInfo(`Zed (pid=${tree.mainPid}) exited during footprint measurement.`);
    return { outcome: "not-running" } satisfies WatchdogOutcome;
  }
  const footprint = footprintOption.value;

  const processCount = tree.allPids.length;
  const memorySummary = formatMemorySummary(footprint, processCount);
  const triggerReasons = [
    ...exceededTriggerReasons(footprint, config.mainThresholdBytes, config.treeThresholdBytes),
  ];

  if (!EffectArray.isReadonlyArrayNonEmpty(triggerReasons)) {
    yield* Effect.logInfo(
      `Memory within thresholds: ${memorySummary} (limits: main<=${formatBytesAsGiB(config.mainThresholdBytes)}, tree<=${formatBytesAsGiB(config.treeThresholdBytes)})`,
    );
    return {
      outcome: "within-threshold",
      mainPid: tree.mainPid,
      processCount,
      footprint,
    } satisfies WatchdogOutcome;
  }

  const nowMs = yield* Clock.currentTimeMillis;
  const state = yield* stateStore.load();

  const cooldownRemaining = getRestartCooldownRemainingMs(state, nowMs, config.restartCooldownMs);
  if (Option.isSome(cooldownRemaining)) {
    yield* Effect.logInfo(
      `Threshold exceeded (${triggerReasons.join(", ")}, ${memorySummary}), skipping restart during cooldown (${formatDuration(cooldownRemaining.value)} remaining).`,
    );
    return {
      outcome: "restart-cooldown",
      mainPid: tree.mainPid,
      footprint,
      triggerReasons,
      remainingMs: cooldownRemaining.value,
    } satisfies WatchdogOutcome;
  }

  const isFrontmost = yield* systemActivity.isZedFrontmost(tree.mainPid);
  const activity: ActiveUserCheck = isFrontmost
    ? {
        isFrontmost: true,
        hidIdleTimeMs: yield* systemActivity.getHidIdleTimeMs(),
      }
    : { isFrontmost: false };

  const decision = evaluateActiveUserDecision({
    state,
    config,
    nowMs,
    activity,
  });

  if (decision._tag === "DeferActive") {
    if (config.dryRun) {
      yield* Effect.logInfo(
        `[dry-run] Threshold exceeded (${memorySummary}), would defer restart because Zed is frontmost (idle=${formatDuration(decision.hidIdleTimeMs)}, wouldNotify=${String(decision.canNotify)}).`,
      );
      return {
        outcome: "dry-run-deferred-active",
        mainPid: tree.mainPid,
        footprint,
        triggerReasons,
        hidIdleTimeMs: decision.hidIdleTimeMs,
        wouldNotify: decision.canNotify,
      } satisfies WatchdogOutcome;
    }

    const notified = decision.canNotify
      ? yield* tryNotify(
          `Zed memory high (${formatBytesAsGiB(footprint.mainBytes)} main / ${formatBytesAsGiB(footprint.treeBytes)} total). Restart deferred while you are active.`,
        )
      : false;

    if (notified) {
      yield* stateStore.save({
        ...state,
        lastNotifyAtMs: nowMs,
      });
    }

    yield* Effect.logInfo(
      `Threshold exceeded (${memorySummary}), deferred restart because Zed is frontmost (idle=${formatDuration(decision.hidIdleTimeMs)}, notified=${String(notified)}).`,
    );
    return {
      outcome: "deferred-active",
      mainPid: tree.mainPid,
      footprint,
      triggerReasons,
      hidIdleTimeMs: decision.hidIdleTimeMs,
      notified,
    } satisfies WatchdogOutcome;
  }

  if (config.dryRun) {
    const activitySummary = activity.isFrontmost
      ? `frontmost=true, idle=${formatDuration(activity.hidIdleTimeMs)}`
      : "frontmost=false";
    yield* Effect.logInfo(
      `[dry-run] Threshold exceeded (${triggerReasons.join(", ")}, ${memorySummary}), would gracefully quit and relaunch Zed (${activitySummary}).`,
    );
    return {
      outcome: "dry-run-would-restart",
      mainPid: tree.mainPid,
      footprint,
      triggerReasons,
    } satisfies WatchdogOutcome;
  }

  yield* Effect.logWarning(
    `Threshold exceeded (${triggerReasons.join(", ")}, ${memorySummary}). Requesting graceful quit for Zed (pid=${tree.mainPid}).`,
  );
  yield* zedController.requestGracefulQuit();

  const exited = yield* waitForProcessExit(
    tree.mainPid,
    config.quitTimeoutMs,
    config.quitPollIntervalMs,
  );

  if (!exited) {
    const afterTimeoutMs = yield* Clock.currentTimeMillis;
    const canNotify = isNotifyCooldownElapsed(state, afterTimeoutMs, config.notifyCooldownMs);
    const timeoutLabel = formatDuration(config.quitTimeoutMs);
    const notified = canNotify
      ? yield* tryNotify(
          `Zed did not quit within ${timeoutLabel} (possible unsaved changes). Restart aborted.`,
        )
      : false;

    if (notified) {
      yield* stateStore.save({
        ...state,
        lastNotifyAtMs: afterTimeoutMs,
      });
    }

    yield* Effect.logWarning(
      `Graceful quit timed out after ${timeoutLabel} for Zed (pid=${tree.mainPid}); restart aborted without force-killing (notified=${String(notified)}).`,
    );
    return {
      outcome: "quit-timeout",
      mainPid: tree.mainPid,
      footprint,
      triggerReasons,
      notified,
    } satisfies WatchdogOutcome;
  }

  yield* zedController.relaunchInBackground();
  const restartedAtMs = yield* Clock.currentTimeMillis;
  const restartMessage = `Restarted Zed in background after memory reached ${formatBytesAsGiB(footprint.mainBytes)} main / ${formatBytesAsGiB(footprint.treeBytes)} total.`;
  const notified = yield* tryNotify(restartMessage);
  yield* stateStore.save({
    lastRestartAtMs: restartedAtMs,
    lastNotifyAtMs: notified ? restartedAtMs : state.lastNotifyAtMs,
  });

  yield* Effect.logInfo(`Successfully restarted Zed in background (${memorySummary}).`);

  return {
    outcome: "restarted",
    mainPid: tree.mainPid,
    footprint,
    triggerReasons,
  } satisfies WatchdogOutcome;
});
