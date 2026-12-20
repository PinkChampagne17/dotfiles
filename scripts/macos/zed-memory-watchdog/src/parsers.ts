import { Array as EffectArray, Effect, Option, Predicate, Schema } from "effect";
import { ParseError } from "./errors.ts";

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

export interface ZedProcessTree {
  readonly mainPid: number;
  readonly allPids: EffectArray.NonEmptyReadonlyArray<number>;
}

export interface FootprintMeasurement {
  readonly mainBytes: number;
  readonly treeBytes: number;
  readonly byPid: ReadonlyMap<number, number>;
}

export interface FrontmostAppInfo {
  readonly bundleId: string | null;
  readonly pid: number | null;
}

const PS_LINE_PATTERN = /^\s*(\d+)\s+(\d+)\s+(.+)$/;

const NonNegativeFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
const PositiveFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)));

const FootprintProcessSchema = Schema.Struct({
  pid: Schema.Int,
  footprint: NonNegativeFinite,
});

const FootprintJsonSchema = Schema.Struct({
  "bytes per unit": Schema.optionalKey(PositiveFinite),
  processes: Schema.Array(FootprintProcessSchema),
  "total footprint": Schema.optionalKey(NonNegativeFinite),
});

const FrontmostAppSchema = Schema.Struct({
  bundleId: Schema.NullOr(Schema.String),
  pid: Schema.NullOr(Schema.Int),
});

const HidIdleTimeSchema = Schema.Struct({
  idleSeconds: NonNegativeFinite,
});

const decodeFootprintJson = Schema.decodeUnknownEffect(Schema.fromJsonString(FootprintJsonSchema));
const decodeFrontmostAppJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FrontmostAppSchema),
);
const decodeHidIdleTimeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HidIdleTimeSchema));

export const parsePsOutput = (output: string): ReadonlyArray<ProcessEntry> => {
  return output
    .split(/\r?\n/)
    .map((line) => {
      const match = PS_LINE_PATTERN.exec(line);
      if (match === null) {
        return undefined;
      }
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const args = (match[3] ?? "").trim();
      if (!Number.isInteger(pid) || !Number.isInteger(ppid) || args.length === 0) {
        return undefined;
      }
      return { pid, ppid, args } satisfies ProcessEntry;
    })
    .filter(Predicate.isNotUndefined);
};

const isMainZedCandidate = (entry: ProcessEntry, zedExecutablePath: string): boolean => {
  const matchesPath =
    entry.args === zedExecutablePath || entry.args.startsWith(`${zedExecutablePath} `);
  if (!matchesPath) {
    return false;
  }
  return !entry.args.includes("--crash-handler");
};

function* descendantPids(
  rootPid: number,
  childrenByParent: ReadonlyMap<number, ReadonlyArray<ProcessEntry>>,
  visited: Set<number> = new Set([rootPid]),
): Generator<number> {
  const children = childrenByParent.get(rootPid) ?? [];
  for (const child of children) {
    if (visited.has(child.pid)) {
      continue;
    }
    visited.add(child.pid);
    yield child.pid;
    yield* descendantPids(child.pid, childrenByParent, visited);
  }
}

export const findZedProcessTreeFromPs = (
  entries: ReadonlyArray<ProcessEntry>,
  zedExecutablePath: string,
): Option.Option<ZedProcessTree> => {
  const candidates = entries.filter((entry) => isMainZedCandidate(entry, zedExecutablePath));
  if (!EffectArray.isReadonlyArrayNonEmpty(candidates)) {
    return Option.none();
  }

  const candidatePids = new Set(candidates.map((entry) => entry.pid));
  const rootCandidates = candidates.filter((entry) => !candidatePids.has(entry.ppid));
  const pool = EffectArray.isReadonlyArrayNonEmpty(rootCandidates) ? rootCandidates : candidates;
  const mainEntry = pool.reduce((lowest, current) => (current.pid < lowest.pid ? current : lowest));

  const childrenByParent = Map.groupBy(entries, (entry) => entry.ppid);
  const allPids: EffectArray.NonEmptyReadonlyArray<number> = [
    mainEntry.pid,
    ...descendantPids(mainEntry.pid, childrenByParent),
  ];

  return Option.some({
    mainPid: mainEntry.pid,
    allPids,
  });
};

export const parseFootprintJson = Effect.fnUntraced(function* (
  jsonText: string,
  mainPid: number,
): Effect.fn.Return<Option.Option<FootprintMeasurement>, ParseError> {
  const report = yield* decodeFootprintJson(jsonText).pipe(
    Effect.mapError((error) => {
      return new ParseError({
        source: "footprint",
        message: error.message,
      });
    }),
  );

  if (report.processes.length === 0) {
    return yield* new ParseError({
      source: "footprint",
      message: "No process entries found in footprint JSON output",
    });
  }

  const bytesPerUnit = report["bytes per unit"] ?? 1;
  const byPid: ReadonlyMap<number, number> = new Map(
    report.processes.map((entry) => [entry.pid, Math.round(entry.footprint * bytesPerUnit)]),
  );

  const mainBytes = byPid.get(mainPid);
  if (mainBytes === undefined) {
    return Option.none();
  }

  const summedBytes = byPid.values().reduce((sum, value) => sum + value, 0);
  const totalBytes =
    report["total footprint"] !== undefined
      ? Math.round(report["total footprint"] * bytesPerUnit)
      : undefined;
  const treeBytes = totalBytes !== undefined ? Math.max(totalBytes, mainBytes) : summedBytes;

  return Option.some({
    mainBytes,
    treeBytes,
    byPid,
  });
});

export const parseFrontmostAppJson = Effect.fnUntraced(function* (
  jsonText: string,
): Effect.fn.Return<FrontmostAppInfo, ParseError> {
  return yield* decodeFrontmostAppJson(jsonText).pipe(
    Effect.mapError((error) => {
      return new ParseError({
        source: "nsworkspace",
        message: error.message,
      });
    }),
  );
});

export const parseHidIdleTimeJson = Effect.fnUntraced(function* (
  jsonText: string,
): Effect.fn.Return<number, ParseError> {
  const parsed = yield* decodeHidIdleTimeJson(jsonText).pipe(
    Effect.mapError((error) => {
      return new ParseError({
        source: "coregraphics",
        message: error.message,
      });
    }),
  );
  return Math.floor(parsed.idleSeconds * 1_000);
});
