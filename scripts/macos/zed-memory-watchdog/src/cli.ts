import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, Logger } from "effect";
import { Command } from "effect/cli";
import { makeWatchdogCommand } from "./config.ts";
import { makeLiveWatchdogLayer } from "./services.ts";
import { runWatchdogOnce } from "./watchdog.ts";

const command = makeWatchdogCommand((config) => {
  return runWatchdogOnce().pipe(
    Effect.asVoid,
    Effect.provide(makeLiveWatchdogLayer(config)),
  );
});

const main = command.pipe(
  Command.run({ version: "1.0.0" }),
  Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.consoleLogFmt]))),
);

NodeRuntime.runMain(main);
