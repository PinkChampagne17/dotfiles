import {
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { WatchdogConfig } from "./config.ts";
import { CommandError, ParseError, StateStoreError } from "./errors.ts";
import {
  findZedProcessTreeFromPs,
  parseFootprintJson,
  parseFrontmostAppJson,
  parseHidIdleTimeJson,
  parsePsOutput,
  type FootprintMeasurement,
  type ZedProcessTree,
} from "./parsers.ts";

export const WatchdogStateSchema = Schema.Struct({
  lastRestartAtMs: Schema.NullOr(Schema.Finite),
  lastNotifyAtMs: Schema.NullOr(Schema.Finite),
});

export type WatchdogState = (typeof WatchdogStateSchema)["Type"];

export const EMPTY_WATCHDOG_STATE: WatchdogState = {
  lastRestartAtMs: null,
  lastNotifyAtMs: null,
};

const WatchdogStateJson = Schema.fromJsonString(WatchdogStateSchema, { space: 2 });
const decodeWatchdogStateJson = Schema.decodeUnknownEffect(WatchdogStateJson);
const encodeWatchdogStateJson = Schema.encodeUnknownEffect(WatchdogStateJson);

interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const COMMAND_TIMEOUT_MS = 10_000;

const runCommandAllowNonZero = Effect.fn("runCommandAllowNonZero")(function* (
  command: string,
  args: ReadonlyArray<string>,
): Effect.fn.Return<ExecResult, CommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const commandLabel = `${command} ${args.join(" ")}`.trim();

  return yield* Effect.gen(function* () {
    const handle = yield* spawner.spawn(ChildProcess.make(command, args));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return {
      stdout,
      stderr,
      exitCode: Number(exitCode),
    };
  }).pipe(
    Effect.scoped,
    Effect.timeout(Duration.millis(COMMAND_TIMEOUT_MS)),
    Effect.mapError((error) => {
      return new CommandError({
        command: commandLabel,
        message: error.message,
        exitCode: null,
        stderr: "",
      });
    }),
  );
});

const runCommand = Effect.fn("runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
): Effect.fn.Return<string, CommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const result = yield* runCommandAllowNonZero(command, args);
  if (result.exitCode !== 0) {
    return yield* new CommandError({
      command: `${command} ${args.join(" ")}`.trim(),
      message: `Command exited with code ${result.exitCode}`,
      exitCode: result.exitCode,
      stderr: result.stderr.trim(),
    });
  }
  return result.stdout;
});

const getNodeErrorCode = (error: unknown): string | null => {
  if (Predicate.isObject(error) && Predicate.isString(error.code)) {
    return error.code;
  }
  return null;
};

export class WatchdogConfigService extends Context.Service<WatchdogConfigService, WatchdogConfig>()(
  "zed-memory-watchdog/services/WatchdogConfigService",
) {}

const FRONTMOST_APP_JXA = [
  'ObjC.import("AppKit");',
  "const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
  "const hasApp = app && !app.isNil();",
  "JSON.stringify({",
  "  bundleId: hasApp ? (ObjC.unwrap(app.bundleIdentifier) ?? null) : null,",
  "  pid: hasApp ? Number(app.processIdentifier) : null,",
  "});",
].join(" ");

const HID_IDLE_TIME_JXA = [
  'ObjC.import("CoreGraphics");',
  // kCGAnyInputEventType (~(CGEventType)0) is missing from JXA BridgeSupport.
  "const idleSeconds = Number($.CGEventSourceSecondsSinceLastEventType($.kCGEventSourceStateHIDSystemState, 0xFFFFFFFF));",
  "JSON.stringify({ idleSeconds });",
].join(" ");

export class ProcessMonitor extends Context.Service<
  ProcessMonitor,
  {
    readonly findZedProcessTree: () => Effect.Effect<Option.Option<ZedProcessTree>, CommandError>;
    readonly measureFootprint: (
      tree: ZedProcessTree,
    ) => Effect.Effect<Option.Option<FootprintMeasurement>, CommandError | ParseError>;
    readonly isPidAlive: (pid: number) => Effect.Effect<boolean, CommandError>;
  }
>()("zed-memory-watchdog/services/ProcessMonitor") {
  static readonly live = Layer.effect(
    ProcessMonitor,
    Effect.gen(function* () {
      const config = yield* WatchdogConfigService;
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const provideSpawner = Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        spawner,
      );

      const findZedProcessTree = Effect.fn("ProcessMonitor.findZedProcessTree")(function* () {
        const psOutput = yield* runCommand("/bin/ps", ["-axo", "pid=,ppid=,args="]).pipe(
          provideSpawner,
        );
        const entries = parsePsOutput(psOutput);
        return findZedProcessTreeFromPs(entries, config.zedExecutablePath);
      });

      const measureFootprint = Effect.fn("ProcessMonitor.measureFootprint")(function* (
        tree: ZedProcessTree,
      ) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const tempDir = yield* fs
              .makeTempDirectoryScoped({ prefix: "zed-watchdog-footprint-" })
              .pipe(
                Effect.mapError((error) => {
                  return new CommandError({
                    command: "/usr/bin/footprint",
                    message: error.message,
                    exitCode: null,
                    stderr: "",
                  });
                }),
              );
            const jsonPath = pathService.join(tempDir, "footprint.json");
            const args = [
              "--noCategories",
              "--json",
              jsonPath,
              ...tree.allPids.map((pid) => String(pid)),
            ];
            const result = yield* runCommandAllowNonZero("/usr/bin/footprint", args).pipe(
              provideSpawner,
            );
            // Exit code 66 (EX_NOINPUT) means none of the requested PIDs exist anymore.
            if (result.exitCode === 66) {
              return Option.none();
            }
            if (result.exitCode !== 0) {
              return yield* new CommandError({
                command: `/usr/bin/footprint ${args.join(" ")}`,
                message: `Command exited with code ${result.exitCode}`,
                exitCode: result.exitCode,
                stderr: result.stderr.trim(),
              });
            }
            const jsonText = yield* fs.readFileString(jsonPath).pipe(
              Effect.mapError((error) => {
                return new CommandError({
                  command: `/usr/bin/footprint ${args.join(" ")}`,
                  message: `Failed to read footprint JSON output: ${error.message}`,
                  exitCode: result.exitCode,
                  stderr: result.stderr.trim(),
                });
              }),
            );
            return yield* parseFootprintJson(jsonText, tree.mainPid);
          }),
        );
      });

      const isPidAlive = Effect.fn("ProcessMonitor.isPidAlive")(function* (pid: number) {
        return yield* Effect.try({
          try: () => {
            process.kill(pid, 0);
            return true;
          },
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) => {
            const code = getNodeErrorCode(error);
            if (code === "ESRCH") {
              return Effect.succeed(false);
            }
            if (code === "EPERM") {
              return Effect.succeed(true);
            }
            return Effect.fail(
              new CommandError({
                command: `kill -0 ${pid}`,
                message: error instanceof Error ? error.message : String(error),
                exitCode: null,
                stderr: "",
              }),
            );
          }),
        );
      });

      return ProcessMonitor.of({
        findZedProcessTree,
        measureFootprint,
        isPidAlive,
      });
    }),
  );
}

export class SystemActivity extends Context.Service<
  SystemActivity,
  {
    readonly isZedFrontmost: (mainPid: number) => Effect.Effect<boolean, CommandError | ParseError>;
    readonly getHidIdleTimeMs: () => Effect.Effect<number, CommandError | ParseError>;
  }
>()("zed-memory-watchdog/services/SystemActivity") {
  static readonly live = Layer.effect(
    SystemActivity,
    Effect.gen(function* () {
      const config = yield* WatchdogConfigService;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const provideSpawner = Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        spawner,
      );

      const isZedFrontmost = Effect.fn("SystemActivity.isZedFrontmost")(function* (
        mainPid: number,
      ) {
        const output = yield* runCommand("/usr/bin/osascript", [
          "-l",
          "JavaScript",
          "-e",
          FRONTMOST_APP_JXA,
        ]).pipe(provideSpawner);
        const info = yield* parseFrontmostAppJson(output);
        return info.bundleId === config.zedBundleId || info.pid === mainPid;
      });

      const getHidIdleTimeMs = Effect.fn("SystemActivity.getHidIdleTimeMs")(function* () {
        const output = yield* runCommand("/usr/bin/osascript", [
          "-l",
          "JavaScript",
          "-e",
          HID_IDLE_TIME_JXA,
        ]).pipe(provideSpawner);
        return yield* parseHidIdleTimeJson(output);
      });

      return SystemActivity.of({
        isZedFrontmost,
        getHidIdleTimeMs,
      });
    }),
  );
}

export class ZedController extends Context.Service<
  ZedController,
  {
    readonly requestGracefulQuit: () => Effect.Effect<void, CommandError>;
    readonly relaunchInBackground: () => Effect.Effect<void, CommandError>;
  }
>()("zed-memory-watchdog/services/ZedController") {
  static readonly live = Layer.effect(
    ZedController,
    Effect.gen(function* () {
      const config = yield* WatchdogConfigService;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const provideSpawner = Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        spawner,
      );

      const requestGracefulQuit = Effect.fn("ZedController.requestGracefulQuit")(function* () {
        yield* runCommand("/usr/bin/osascript", [
          "-e",
          "on run argv",
          "-e",
          "tell application id (item 1 of argv) to quit",
          "-e",
          "end run",
          "--",
          config.zedBundleId,
        ]).pipe(provideSpawner);
      });

      const relaunchInBackground = Effect.fn("ZedController.relaunchInBackground")(function* () {
        yield* runCommand("/usr/bin/open", ["-g", "-b", config.zedBundleId]).pipe(provideSpawner);
      });

      return ZedController.of({
        requestGracefulQuit,
        relaunchInBackground,
      });
    }),
  );
}

export class Notifier extends Context.Service<
  Notifier,
  {
    readonly notify: (title: string, message: string) => Effect.Effect<void, CommandError>;
  }
>()("zed-memory-watchdog/services/Notifier") {
  static readonly live = Layer.effect(
    Notifier,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const provideSpawner = Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        spawner,
      );

      const notify = Effect.fn("Notifier.notify")(function* (title: string, message: string) {
        yield* runCommand("/usr/bin/osascript", [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e",
          "end run",
          "--",
          title,
          message,
        ]).pipe(provideSpawner);
      });

      return Notifier.of({ notify });
    }),
  );
}

export class StateStore extends Context.Service<
  StateStore,
  {
    readonly load: () => Effect.Effect<WatchdogState, StateStoreError>;
    readonly save: (state: WatchdogState) => Effect.Effect<void, StateStoreError>;
  }
>()("zed-memory-watchdog/services/StateStore") {
  static readonly live = Layer.effect(
    StateStore,
    Effect.gen(function* () {
      const config = yield* WatchdogConfigService;
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const stateFilePath = pathService.join(config.runtimeDir, "state.json");

      const toStateStoreError = (error: { readonly message: string }) => {
        return new StateStoreError({
          path: stateFilePath,
          message: error.message,
        });
      };

      const load = Effect.fn("StateStore.load")(function* () {
        const rawOption = yield* fs.readFileString(stateFilePath).pipe(
          Effect.map(Option.some),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none())),
          Effect.mapError(toStateStoreError),
        );

        if (Option.isNone(rawOption)) {
          return EMPTY_WATCHDOG_STATE;
        }

        return yield* decodeWatchdogStateJson(rawOption.value).pipe(
          Effect.catch(() => {
            return Effect.logWarning(
              `Ignoring invalid or corrupted state file at ${stateFilePath}`,
            ).pipe(Effect.as(EMPTY_WATCHDOG_STATE));
          }),
        );
      });

      const save = Effect.fn("StateStore.save")(function* (state: WatchdogState) {
        const serialized = yield* encodeWatchdogStateJson(state).pipe(
          Effect.map((json) => `${json}\n`),
          Effect.mapError(toStateStoreError),
        );
        const tempFilePath = `${stateFilePath}.${process.pid}.tmp`;

        yield* fs.makeDirectory(config.runtimeDir, { recursive: true }).pipe(
          Effect.andThen(fs.writeFileString(tempFilePath, serialized)),
          Effect.andThen(fs.rename(tempFilePath, stateFilePath)),
          Effect.onError(() => {
            return fs.remove(tempFilePath, { force: true }).pipe(Effect.ignore);
          }),
          Effect.mapError(toStateStoreError),
        );
      });

      return StateStore.of({ load, save });
    }),
  );
}

export const makeLiveWatchdogLayer = (config: WatchdogConfig) => {
  const configLayer = Layer.succeed(WatchdogConfigService, config);
  const serviceLayers = Layer.mergeAll(
    StateStore.live,
    ProcessMonitor.live,
    SystemActivity.live,
    ZedController.live,
    Notifier.live,
  );

  return serviceLayers.pipe(Layer.provideMerge(configLayer));
};
