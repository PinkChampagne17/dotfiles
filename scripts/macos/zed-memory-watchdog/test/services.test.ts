import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Option, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { defaultWatchdogConfig } from "../src/config.ts";
import {
  ProcessMonitor,
  SystemActivity,
  WatchdogConfigService,
  ZedController,
} from "../src/services.ts";
import { renderPlistTemplate } from "../../launchd/render-plist.mts";

const execFileAsync = promisify(execFile);
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WATCHDOG_ROOT = path.resolve(TEST_DIR, "..");
const LAUNCHD_DIR = path.resolve(TEST_DIR, "../../launchd");

interface MockCommandResponse {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

interface RecordedCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const textStream = (text: string) => {
  return Stream.make(new TextEncoder().encode(text));
};

const makeMockSpawnerLayer = (handler: (cmd: RecordedCommand) => MockCommandResponse) => {
  const calls: Array<RecordedCommand> = [];

  const spawner = ChildProcessSpawner.make((command) => {
    return Effect.sync(() => {
      if (command._tag !== "StandardCommand") {
        throw new Error(`Unexpected command tag: ${command._tag}`);
      }
      const recorded: RecordedCommand = {
        command: command.command,
        args: command.args.map((arg) => (typeof arg === "string" ? arg : "[REDACTED]")),
      };
      calls.push(recorded);
      const response = handler(recorded);
      const exitCode = ChildProcessSpawner.ExitCode(response.exitCode ?? 0);

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(4242),
        exitCode: Effect.succeed(exitCode),
        exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: textStream(response.stdout ?? ""),
        stderr: textStream(response.stderr ?? ""),
        all: textStream((response.stdout ?? "") + (response.stderr ?? "")),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    });
  });

  return {
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    getCalls: () => [...calls],
  };
};

describe("ProcessMonitor.live", () => {
  const makeMonitorLayer = (spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>) => {
    const configLayer = Layer.succeed(WatchdogConfigService, defaultWatchdogConfig("/tmp"));
    return ProcessMonitor.live.pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, configLayer, spawnerLayer)),
    );
  };

  it("reads footprint JSON from the temporary output path and removes the temp directory", async () => {
    let capturedJsonPath: string | undefined;

    const mock = makeMockSpawnerLayer(({ args }) => {
      const jsonFlagIndex = args.indexOf("--json");
      capturedJsonPath = jsonFlagIndex >= 0 ? args[jsonFlagIndex + 1] : undefined;
      if (capturedJsonPath !== undefined) {
        fsSync.writeFileSync(
          capturedJsonPath,
          JSON.stringify({
            "bytes per unit": 1,
            "total footprint": 1_500_000,
            processes: [
              { pid: 1000, footprint: 1_000_000 },
              { pid: 1001, footprint: 600_000 },
            ],
          }),
          "utf8",
        );
      }
      return { exitCode: 0 };
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const monitor = yield* ProcessMonitor;
        return yield* monitor.measureFootprint({ mainPid: 1000, allPids: [1000, 1001] });
      }).pipe(Effect.provide(makeMonitorLayer(mock.layer))),
    );

    assert.ok(Option.isSome(result));
    assert.equal(result.value.mainBytes, 1_000_000);
    assert.equal(result.value.treeBytes, 1_500_000);
    assert.ok(capturedJsonPath !== undefined);
    assert.equal(fsSync.existsSync(path.dirname(capturedJsonPath)), false);
  });

  it("handles footprint exit code 66 as none and fails with CommandError on other non-zero exits", async () => {
    const exit66Mock = makeMockSpawnerLayer(() => ({
      exitCode: 66,
      stderr: "No matching processes",
    }));
    const exit66Result = await Effect.runPromise(
      Effect.gen(function* () {
        const monitor = yield* ProcessMonitor;
        return yield* monitor.measureFootprint({ mainPid: 1000, allPids: [1000, 1001] });
      }).pipe(Effect.provide(makeMonitorLayer(exit66Mock.layer))),
    );
    assert.ok(Option.isNone(exit66Result));

    const exit1Mock = makeMockSpawnerLayer(() => ({ exitCode: 1, stderr: "permission denied" }));
    const exit1Error = await Effect.runPromise(
      Effect.gen(function* () {
        const monitor = yield* ProcessMonitor;
        return yield* monitor
          .measureFootprint({ mainPid: 1000, allPids: [1000] })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(makeMonitorLayer(exit1Mock.layer))),
    );
    assert.equal(exit1Error._tag, "CommandError");
    assert.equal(exit1Error.exitCode, 1);
  });

  it("checks live and exited PIDs via process.kill(pid, 0)", async () => {
    const spawnerMock = makeMockSpawnerLayer(() => ({ exitCode: 0 }));
    const monitorLayer = makeMonitorLayer(spawnerMock.layer);

    const exitedChild = await execFileAsync(process.execPath, ["-e", "console.log(process.pid)"]);
    const exitedPid = Number(exitedChild.stdout.trim());

    const [selfAlive, exitedAlive] = await Effect.runPromise(
      Effect.gen(function* () {
        const monitor = yield* ProcessMonitor;
        return [
          yield* monitor.isPidAlive(process.pid),
          yield* monitor.isPidAlive(exitedPid),
        ] as const;
      }).pipe(Effect.provide(monitorLayer)),
    );

    assert.equal(selfAlive, true);
    assert.equal(exitedAlive, false);
  });
});

describe("SystemActivity.live", () => {
  it("handles null frontmost app, bundleId matches, pid-only matches, and non-Zed frontmost apps", async () => {
    const configLayer = Layer.succeed(WatchdogConfigService, defaultWatchdogConfig("/tmp"));

    const runFrontmost = async (
      payload: { bundleId: string | null; pid: number | null },
      mainPid = 59610,
    ) => {
      const mock = makeMockSpawnerLayer(() => ({ stdout: `${JSON.stringify(payload)}\n` }));
      return Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* SystemActivity;
          return yield* activity.isZedFrontmost(mainPid);
        }).pipe(
          Effect.provide(
            SystemActivity.live.pipe(Layer.provide(Layer.merge(configLayer, mock.layer))),
          ),
        ),
      );
    };

    assert.equal(await runFrontmost({ bundleId: null, pid: null }), false);
    assert.equal(await runFrontmost({ bundleId: "dev.zed.Zed", pid: 999 }), true);
    assert.equal(await runFrontmost({ bundleId: null, pid: 59610 }, 59610), true);
    assert.equal(await runFrontmost({ bundleId: "com.apple.Finder", pid: 200 }), false);
  });

  it("decodes HID idle time from CoreGraphics JSON output", async () => {
    const configLayer = Layer.succeed(WatchdogConfigService, defaultWatchdogConfig("/tmp"));
    const mock = makeMockSpawnerLayer(() => ({
      stdout: `${JSON.stringify({ idleSeconds: 12.75 })}\n`,
    }));

    const idleMs = await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* SystemActivity;
        return yield* activity.getHidIdleTimeMs();
      }).pipe(
        Effect.provide(
          SystemActivity.live.pipe(Layer.provide(Layer.merge(configLayer, mock.layer))),
        ),
      ),
    );

    assert.equal(idleMs, 12750);
  });
});

describe("ZedController.live", () => {
  it("targets Zed by bundleId via osascript argv and open -g -b", async () => {
    const configLayer = Layer.succeed(WatchdogConfigService, defaultWatchdogConfig("/tmp"));
    const mock = makeMockSpawnerLayer(() => ({ exitCode: 0 }));

    await Effect.runPromise(
      Effect.gen(function* () {
        const controller = yield* ZedController;
        yield* controller.requestGracefulQuit();
        yield* controller.relaunchInBackground();
      }).pipe(
        Effect.provide(
          ZedController.live.pipe(Layer.provide(Layer.merge(configLayer, mock.layer))),
        ),
      ),
    );

    const calls = mock.getCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.command, "/usr/bin/osascript");
    assert.equal(calls[0]?.args.at(-1), "dev.zed.Zed");
    assert.ok(calls[0]?.args.includes("tell application id (item 1 of argv) to quit"));
    assert.deepEqual(calls[1], {
      command: "/usr/bin/open",
      args: ["-g", "-b", "dev.zed.Zed"],
    });
  });
});

describe("CLI entrypoint smoke test", () => {
  it("prints help and exits 0 for --help, and exits non-zero for unknown flags", async () => {
    const cliPath = path.join(WATCHDOG_ROOT, "src/cli.ts");

    const helpResult = await execFileAsync(process.execPath, [cliPath, "--help"]);
    assert.match(helpResult.stdout, /zed-memory-watchdog/);
    assert.match(helpResult.stdout, /--dry-run/);

    let failedExitCode: number | null = null;
    let failedStderr = "";
    try {
      await execFileAsync(process.execPath, [cliPath, "--definitely-unknown"]);
    } catch (error) {
      const execErr = error as {
        readonly code?: number;
        readonly stderr?: string;
        readonly stdout?: string;
      };
      failedExitCode = typeof execErr.code === "number" ? execErr.code : 1;
      failedStderr = `${execErr.stderr ?? ""}${execErr.stdout ?? ""}`;
    }

    assert.ok(failedExitCode !== null && failedExitCode !== 0);
    assert.ok(failedStderr.length > 0);
  });
});

describe("launchd plist template rendering", () => {
  it("escapes XML special characters, leaves zero unmapped placeholders, and passes plutil -lint", async (t) => {
    const templatePath = path.join(
      LAUNCHD_DIR,
      "com.pinkchampagne.dotfiles.zed-memory-watchdog.plist.tmpl",
    );
    const template = await fs.readFile(templatePath, "utf8");

    const rendered = renderPlistTemplate(template, {
      __LABEL__: "com.pinkchampagne.dotfiles.zed-memory-watchdog",
      __NODE_BIN__: "/Users/a&b/o'clock/.proto/shims/node",
      __SCRIPT_PATH__: "/Users/a&b/<repo>/src/cli.ts",
      __WORKDIR__: "/Users/a&b/<repo>",
      __HOME__: "/Users/a&b",
      __PROTO_HOME__: "/Users/a&b/.proto",
      __PATH__: "/Users/a&b/.proto/shims:/usr/bin:/bin",
      __TMPDIR__: "/var/folders/tmp&1",
      __LOG_PATH__: "/var/folders/tmp&1/zed-memory-watchdog/launchd.log",
    });

    assert.equal(/__[A-Z0-9_]+__/.test(rendered), false);
    assert.match(rendered, /&amp;/);
    assert.match(rendered, /&lt;repo&gt;/);
    assert.match(rendered, /&apos;/);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "launchd-plist-test-"));
    t.after(async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    });
    const outPlist = path.join(tempDir, "test.plist");
    await fs.writeFile(outPlist, rendered, "utf8");

    const lintResult = await execFileAsync("/usr/bin/plutil", ["-lint", outPlist]);
    assert.match(lintResult.stdout, /: OK/);

    assert.throws(() => {
      renderPlistTemplate("<string>__MISSING__</string>", {});
    }, /Unmapped plist template placeholder: __MISSING__/);
  });
});
