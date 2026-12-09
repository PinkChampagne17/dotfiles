import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, Effect, Layer, Logger, Option, Stdio, Terminal } from "effect";
import { CliOutput, Command } from "effect/cli";
import {
  GIB,
  MINUTE_MS,
  SECOND_MS,
  formatBytesAsGiB,
  formatDuration,
  makeWatchdogCommand,
  type WatchdogConfig,
} from "../src/config.ts";
import {
  findZedProcessTreeFromPs,
  parseFootprintJson,
  parseFrontmostAppJson,
  parseHidIdleTimeJson,
  parsePsOutput,
} from "../src/parsers.ts";

const ZED_EXEC = "/Applications/Zed.app/Contents/MacOS/zed";

const silentTerminalLayer = Layer.succeed(
  Terminal.Terminal,
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die("unused"),
    readInput: Effect.die("unused"),
    readLine: Effect.die("unused"),
    display: () => Effect.void,
  }),
);

const silentCliLayers = Layer.mergeAll(
  NodeServices.layer,
  Stdio.layerTest({}),
  silentTerminalLayer,
  CliOutput.layerPresenter({ present: () => Effect.void }),
  Logger.layer([]),
);

const runConfigCommand = async (
  argv: ReadonlyArray<string>,
  env: Record<string, string | undefined> = {},
  tmpDir = "/var/tmp/test",
) => {
  let captured: WatchdogConfig | undefined;
  const cmd = makeWatchdogCommand((config) => {
    return Effect.sync(() => {
      captured = config;
    });
  }, tmpDir);

  const envLayer = Layer.mergeAll(
    silentCliLayers,
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
  );

  await Effect.runPromise(
    Command.runWith(cmd, { version: "1.0.0", renderErrors: false })(argv).pipe(
      Effect.provide(envLayer),
    ),
  );
  return captured;
};

const runConfigCommandFailure = async (
  argv: ReadonlyArray<string>,
  env: Record<string, string | undefined> = {},
  tmpDir = "/var/tmp/test",
) => {
  const cmd = makeWatchdogCommand(() => Effect.void, tmpDir);
  const envLayer = Layer.mergeAll(
    silentCliLayers,
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
  );

  const error = await Effect.runPromise(
    Command.runWith(cmd, { version: "1.0.0", renderErrors: false })(argv).pipe(
      Effect.flip,
      Effect.provide(envLayer),
    ),
  );
  return error._tag === "ShowHelp" && error.errors[0] !== undefined ? error.errors[0] : error;
};

describe("ps process tree discovery", () => {
  it("finds main Zed process and recursively collects all descendant PIDs", () => {
    const psOutput = [
      "    1     0 /sbin/launchd",
      "47839     1 /Applications/Zed.app/Contents/MacOS/cli /tmp/file.ts",
      "59610     1 /Applications/Zed.app/Contents/MacOS/zed",
      "59613 59610 /Applications/Zed.app/Contents/MacOS/zed --crash-handler /tmp/crash",
      "59790 59610 /Users/me/.proto/tools/node/26.14.0/bin/node vtsls.js --stdio",
      "59853 59790 /Users/me/.proto/tools/node/26.14.0/bin/node tsserver.js",
      "60006 59853 /Users/me/.proto/tools/node/26.14.0/bin/node typingsInstaller.js",
      "59848 59610 /Users/me/Library/Application Support/Zed/extensions/work/tsgo/tsc --lsp",
      "70000     1 /Applications/Ghostty.app/Contents/MacOS/ghostty",
    ].join("\n");

    const entries = parsePsOutput(psOutput);
    const tree = findZedProcessTreeFromPs(entries, ZED_EXEC);

    assert.ok(Option.isSome(tree));
    assert.equal(tree.value.mainPid, 59610);
    assert.deepEqual(
      tree.value.allPids.toSorted((a, b) => a - b),
      [59610, 59613, 59790, 59848, 59853, 60006],
    );
  });

  it("returns none when only Zed CLI, crash-handler, or prefix-colliding binaries are present", () => {
    const psOutput = [
      "47839     1 /Applications/Zed.app/Contents/MacOS/cli /tmp/file.ts",
      "59613     1 /Applications/Zed.app/Contents/MacOS/zed --crash-handler /tmp/crash",
      "59614     1 /Applications/Zed.app/Contents/MacOS/zed-helper --daemon",
      "70000     1 /Applications/Ghostty.app/Contents/MacOS/ghostty",
    ].join("\n");

    const entries = parsePsOutput(psOutput);
    const tree = findZedProcessTreeFromPs(entries, ZED_EXEC);

    assert.ok(Option.isNone(tree));
  });

  it("matches Zed launched with arguments, prefers parent over child candidate, and breaks ties by lowest PID", () => {
    const withParentChild = parsePsOutput(
      [
        "400     1 /Applications/Zed.app/Contents/MacOS/zed /workspace",
        "350   400 /Applications/Zed.app/Contents/MacOS/zed --worker",
        "401   350 /usr/bin/python3 helper.py",
      ].join("\n"),
    );
    const parentTree = findZedProcessTreeFromPs(withParentChild, ZED_EXEC);
    assert.ok(Option.isSome(parentTree));
    assert.equal(parentTree.value.mainPid, 400);
    assert.deepEqual(
      parentTree.value.allPids.toSorted((a, b) => a - b),
      [350, 400, 401],
    );

    const independentRoots = parsePsOutput(
      [
        "520     1 /Applications/Zed.app/Contents/MacOS/zed /repo-b",
        "410     1 /Applications/Zed.app/Contents/MacOS/zed /repo-a",
      ].join("\n"),
    );
    const tieBreakTree = findZedProcessTreeFromPs(independentRoots, ZED_EXEC);
    assert.ok(Option.isSome(tieBreakTree));
    assert.equal(tieBreakTree.value.mainPid, 410);
  });
});

describe("footprint JSON parsing", () => {
  it("parses multi-process footprint JSON, respects bytes per unit, and prefers deduplicated total footprint", async () => {
    const json = JSON.stringify({
      unit: "byte",
      "bytes per unit": 1,
      "total footprint": 12556368640,
      processes: [
        { name: "zed", pid: 59610, footprint: 12504412760 },
        { name: "node", pid: 59707, footprint: 49317432 },
        { name: "zed", pid: 59613, footprint: 2703984 },
      ],
    });

    const result = await Effect.runPromise(parseFootprintJson(json, 59610));

    assert.ok(Option.isSome(result));
    assert.equal(result.value.mainBytes, 12504412760);
    assert.equal(result.value.treeBytes, 12556368640);
    assert.equal(result.value.byPid.get(59707), 49317432);
    assert.equal(result.value.byPid.get(59613), 2703984);

    const kibJson = JSON.stringify({
      "bytes per unit": 1024,
      "total footprint": 300,
      processes: [
        { pid: 10, footprint: 200 },
        { pid: 11, footprint: 120 },
      ],
    });
    const kibResult = await Effect.runPromise(parseFootprintJson(kibJson, 10));
    assert.ok(Option.isSome(kibResult));
    assert.equal(kibResult.value.mainBytes, 200 * 1024);
    assert.equal(kibResult.value.treeBytes, 300 * 1024);
  });

  it("falls back to summing all process footprints when total footprint is absent", async () => {
    const json = JSON.stringify({
      processes: [
        { pid: 59610, footprint: 2000000 },
        { pid: 59707, footprint: 500000 },
      ],
    });

    const result = await Effect.runPromise(parseFootprintJson(json, 59610));

    assert.ok(Option.isSome(result));
    assert.equal(result.value.mainBytes, 2000000);
    assert.equal(result.value.treeBytes, 2500000);
  });

  it("clamps treeBytes to at least mainBytes if total footprint is smaller", async () => {
    const json = JSON.stringify({
      "total footprint": 4000000,
      processes: [
        { pid: 59610, footprint: 5000000 },
        { pid: 59707, footprint: 1000000 },
      ],
    });

    const result = await Effect.runPromise(parseFootprintJson(json, 59610));

    assert.ok(Option.isSome(result));
    assert.equal(result.value.mainBytes, 5000000);
    assert.equal(result.value.treeBytes, 5000000);
  });

  it("returns none when the main PID is absent from footprint JSON", async () => {
    const json = JSON.stringify({
      processes: [{ pid: 59707, footprint: 49317432 }],
    });

    const result = await Effect.runPromise(parseFootprintJson(json, 59610));
    assert.ok(Option.isNone(result));
  });

  it("fails with ParseError when footprint JSON is invalid or has no process entries", async () => {
    const invalidError = await Effect.runPromise(
      parseFootprintJson("not json", 59610).pipe(Effect.flip),
    );
    assert.equal(invalidError._tag, "ParseError");
    assert.equal(invalidError.source, "footprint");

    const emptyError = await Effect.runPromise(
      parseFootprintJson(JSON.stringify({ processes: [] }), 59610).pipe(Effect.flip),
    );
    assert.equal(emptyError._tag, "ParseError");
    assert.equal(emptyError.source, "footprint");
  });
});

describe("macOS system activity JSON parsers", () => {
  it("converts CoreGraphics idleSeconds JSON to floored milliseconds", async () => {
    const idleMs = await Effect.runPromise(
      parseHidIdleTimeJson(JSON.stringify({ idleSeconds: 305.1239 })),
    );
    assert.equal(idleMs, 305123);

    const zeroIdleMs = await Effect.runPromise(
      parseHidIdleTimeJson(JSON.stringify({ idleSeconds: 0 })),
    );
    assert.equal(zeroIdleMs, 0);
  });

  it("fails with ParseError when idleSeconds JSON is invalid or negative", async () => {
    const missingError = await Effect.runPromise(
      parseHidIdleTimeJson("{}").pipe(Effect.flip),
    );
    assert.equal(missingError._tag, "ParseError");
    assert.equal(missingError.source, "coregraphics");

    const negativeError = await Effect.runPromise(
      parseHidIdleTimeJson(JSON.stringify({ idleSeconds: -1 })).pipe(Effect.flip),
    );
    assert.equal(negativeError._tag, "ParseError");
    assert.equal(negativeError.source, "coregraphics");
  });

  it("decodes NSWorkspace frontmost app JSON including null fields and rejects invalid payloads", async () => {
    assert.deepEqual(
      await Effect.runPromise(
        parseFrontmostAppJson(JSON.stringify({ bundleId: "dev.zed.Zed", pid: 59610 })),
      ),
      { bundleId: "dev.zed.Zed", pid: 59610 },
    );

    assert.deepEqual(
      await Effect.runPromise(
        parseFrontmostAppJson(JSON.stringify({ bundleId: null, pid: null })),
      ),
      { bundleId: null, pid: null },
    );

    const invalidError = await Effect.runPromise(
      parseFrontmostAppJson("not json").pipe(Effect.flip),
    );
    assert.equal(invalidError._tag, "ParseError");
    assert.equal(invalidError.source, "nsworkspace");
  });
});

describe("formatting helpers", () => {
  it("formats GiB and durations across boundary cases", () => {
    assert.equal(formatBytesAsGiB(0), "0.00 GiB");
    assert.equal(formatBytesAsGiB(8.5 * GIB), "8.50 GiB");

    const cases: ReadonlyArray<readonly [number, string]> = [
      [-5_000, "0s"],
      [0, "0s"],
      [45 * SECOND_MS, "45s"],
      [2 * MINUTE_MS, "2m"],
      [2 * MINUTE_MS + 15 * SECOND_MS, "2m 15s"],
    ];

    cases.forEach(([ms, expected]) => {
      assert.equal(formatDuration(ms), expected);
    });
  });
});

describe("CLI and environment configuration resolution", () => {
  it("uses expected defaults and applies env and CLI overrides in precedence order", async () => {
    const defaults = await runConfigCommand([]);
    assert.ok(defaults !== undefined);
    assert.equal(defaults.mainThresholdBytes, 8 * GIB);
    assert.equal(defaults.treeThresholdBytes, 16 * GIB);
    assert.equal(defaults.restartCooldownMs, 60 * MINUTE_MS);
    assert.equal(defaults.notifyCooldownMs, 15 * MINUTE_MS);
    assert.equal(defaults.activeIdleThresholdMs, 5 * MINUTE_MS);
    assert.equal(defaults.quitTimeoutMs, 15 * SECOND_MS);
    assert.equal(defaults.dryRun, false);
    assert.equal(defaults.runtimeDir, "/var/tmp/test/zed-memory-watchdog");

    const overridden = await runConfigCommand(
      [
        "--dry-run",
        "--main-threshold-gib",
        "10",
        "--quit-timeout-seconds=20",
        "--runtime-dir",
        "  /var/tmp/custom  ",
      ],
      {
        ZED_WATCHDOG_MAIN_THRESHOLD_GIB: "6",
        ZED_WATCHDOG_TREE_THRESHOLD_GIB: "18",
        ZED_WATCHDOG_RESTART_COOLDOWN_MINUTES: "30",
        ZED_WATCHDOG_DRY_RUN: "false",
      },
    );
    assert.ok(overridden !== undefined);
    assert.equal(overridden.dryRun, true);
    assert.equal(overridden.mainThresholdBytes, 10 * GIB);
    assert.equal(overridden.treeThresholdBytes, 18 * GIB);
    assert.equal(overridden.restartCooldownMs, 30 * MINUTE_MS);
    assert.equal(overridden.quitTimeoutMs, 20 * SECOND_MS);
    assert.equal(overridden.runtimeDir, "/var/tmp/custom");

    const negatedDryRun = await runConfigCommand(["--no-dry-run"], {
      ZED_WATCHDOG_DRY_RUN: "true",
    });
    assert.ok(negatedDryRun !== undefined);
    assert.equal(negatedDryRun.dryRun, false);
  });

  it("handles --help without failing on invalid environment variables", async () => {
    const captured = await runConfigCommand(["--help"], {
      ZED_WATCHDOG_MAIN_THRESHOLD_GIB: "not-a-number",
    });
    assert.equal(captured, undefined);
  });

  it("rejects non-positive numbers, blank runtime-dir, invalid env values, and unknown flags", async () => {
    const negativeError = await runConfigCommandFailure(["--main-threshold-gib=-5"]);
    assert.equal(negativeError._tag, "InvalidValue");

    const zeroError = await runConfigCommandFailure(["--main-threshold-gib", "0"]);
    assert.equal(zeroError._tag, "InvalidValue");

    const blankDirError = await runConfigCommandFailure(["--runtime-dir", "   "]);
    assert.equal(blankDirError._tag, "InvalidValue");

    const badEnvError = await runConfigCommandFailure([], {
      ZED_WATCHDOG_DRY_RUN: "definitely-not-bool",
    });
    assert.equal(badEnvError._tag, "InvalidValue");

    const unknownFlagError = await runConfigCommandFailure(["--unknown-flag"]);
    assert.equal(unknownFlagError._tag, "UnrecognizedOption");
  });
});
