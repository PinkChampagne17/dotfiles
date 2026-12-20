import * as os from "node:os";
import * as path from "node:path";
import { Config, type Effect, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";

export const GIB = 1024 ** 3;
export const MINUTE_MS = 60 * 1000;
export const SECOND_MS = 1000;

export interface WatchdogConfig {
  readonly mainThresholdBytes: number;
  readonly treeThresholdBytes: number;
  readonly restartCooldownMs: number;
  readonly notifyCooldownMs: number;
  readonly activeIdleThresholdMs: number;
  readonly quitTimeoutMs: number;
  readonly quitPollIntervalMs: number;
  readonly dryRun: boolean;
  readonly runtimeDir: string;
  readonly zedExecutablePath: string;
  readonly zedBundleId: string;
}

export const defaultWatchdogConfig = (tmpDir: string = os.tmpdir()): WatchdogConfig => {
  return {
    mainThresholdBytes: 8 * GIB,
    treeThresholdBytes: 16 * GIB,
    restartCooldownMs: 60 * MINUTE_MS,
    notifyCooldownMs: 15 * MINUTE_MS,
    activeIdleThresholdMs: 5 * MINUTE_MS,
    quitTimeoutMs: 15 * SECOND_MS,
    quitPollIntervalMs: 500,
    dryRun: false,
    runtimeDir: path.join(tmpDir, "zed-memory-watchdog"),
    zedExecutablePath: "/Applications/Zed.app/Contents/MacOS/zed",
    zedBundleId: "dev.zed.Zed",
  };
};

export const formatBytesAsGiB = (bytes: number): string => {
  return `${(bytes / GIB).toFixed(2)} GiB`;
};

export const formatDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.round(ms / SECOND_MS));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) {
    return `${seconds}s`;
  }
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
};

const PositiveFinite = Schema.Finite.pipe(
  Schema.check(
    Schema.isGreaterThan(0, {
      message: "Expected a positive finite number",
    }),
  ),
);

const PositiveFiniteFromString = Schema.FiniteFromString.pipe(
  Schema.check(
    Schema.isGreaterThan(0, {
      message: "Expected a positive finite number",
    }),
  ),
);

const NonEmptyTrimmedString = Schema.Trim.pipe(Schema.decodeTo(Schema.NonEmptyString));

const positiveNumberFlag = (options: {
  readonly name: string;
  readonly env: string;
  readonly defaultValue: number;
  readonly description: string;
}) => {
  return Flag.Finite(options.name).pipe(
    Flag.withSchema(PositiveFinite),
    Flag.withFallbackConfig(Config.schema(PositiveFiniteFromString, options.env)),
    Flag.withDefault(options.defaultValue),
    Flag.withDescription(
      `${options.description} (env: ${options.env}, default: ${options.defaultValue})`,
    ),
  );
};

export const watchdogFlags = {
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withFallbackConfig(Config.Boolean("ZED_WATCHDOG_DRY_RUN")),
    Flag.withDefault(false),
    Flag.withDescription(
      "Check memory and log decision without quitting or notifying (env: ZED_WATCHDOG_DRY_RUN)",
    ),
  ),
  mainThresholdGiB: positiveNumberFlag({
    name: "main-threshold-gib",
    env: "ZED_WATCHDOG_MAIN_THRESHOLD_GIB",
    defaultValue: 8,
    description: "Main Zed process phys_footprint threshold in GiB",
  }),
  treeThresholdGiB: positiveNumberFlag({
    name: "tree-threshold-gib",
    env: "ZED_WATCHDOG_TREE_THRESHOLD_GIB",
    defaultValue: 16,
    description: "Total Zed process tree phys_footprint threshold in GiB",
  }),
  restartCooldownMinutes: positiveNumberFlag({
    name: "restart-cooldown-minutes",
    env: "ZED_WATCHDOG_RESTART_COOLDOWN_MINUTES",
    defaultValue: 60,
    description: "Minimum minutes between restarts",
  }),
  notifyCooldownMinutes: positiveNumberFlag({
    name: "notify-cooldown-minutes",
    env: "ZED_WATCHDOG_NOTIFY_COOLDOWN_MINUTES",
    defaultValue: 15,
    description: "Minimum minutes between notifications",
  }),
  activeIdleMinutes: positiveNumberFlag({
    name: "active-idle-minutes",
    env: "ZED_WATCHDOG_ACTIVE_IDLE_MINUTES",
    defaultValue: 5,
    description: "Defer restart if Zed is frontmost and HID idle time is below this",
  }),
  quitTimeoutSeconds: positiveNumberFlag({
    name: "quit-timeout-seconds",
    env: "ZED_WATCHDOG_QUIT_TIMEOUT_SECONDS",
    defaultValue: 15,
    description: "Max seconds to wait for graceful quit before aborting",
  }),
  runtimeDir: Flag.String("runtime-dir").pipe(
    Flag.withSchema(NonEmptyTrimmedString),
    Flag.withFallbackConfig(Config.schema(NonEmptyTrimmedString, "ZED_WATCHDOG_RUNTIME_DIR")),
    Flag.optional,
    Flag.withDescription(
      "Directory for state.json (env: ZED_WATCHDOG_RUNTIME_DIR, default: os.tmpdir()/zed-memory-watchdog)",
    ),
  ),
} as const;

export type WatchdogFlagValues = Command.Command.Config.Infer<typeof watchdogFlags>;

export const buildWatchdogConfig = (
  flags: WatchdogFlagValues,
  tmpDir: string = os.tmpdir(),
): WatchdogConfig => {
  const defaults = defaultWatchdogConfig(tmpDir);
  return {
    ...defaults,
    mainThresholdBytes: Math.round(flags.mainThresholdGiB * GIB),
    treeThresholdBytes: Math.round(flags.treeThresholdGiB * GIB),
    restartCooldownMs: Math.round(flags.restartCooldownMinutes * MINUTE_MS),
    notifyCooldownMs: Math.round(flags.notifyCooldownMinutes * MINUTE_MS),
    activeIdleThresholdMs: Math.round(flags.activeIdleMinutes * MINUTE_MS),
    quitTimeoutMs: Math.round(flags.quitTimeoutSeconds * SECOND_MS),
    dryRun: flags.dryRun,
    runtimeDir: Option.getOrElse(flags.runtimeDir, () => defaults.runtimeDir),
  };
};

export const makeWatchdogCommand = <E, R>(
  handler: (config: WatchdogConfig) => Effect.Effect<void, E, R>,
  tmpDir: string = os.tmpdir(),
) => {
  return Command.make("zed-memory-watchdog", watchdogFlags, (flags) => {
    return handler(buildWatchdogConfig(flags, tmpDir));
  }).pipe(
    Command.withDescription(
      "Monitor Zed macOS phys_footprint and gracefully restart Zed in the background when thresholds are exceeded.",
    ),
  );
};
