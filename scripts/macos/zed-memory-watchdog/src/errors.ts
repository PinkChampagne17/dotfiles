import { Schema } from "effect";

export class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {
  command: Schema.String,
  message: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  stderr: Schema.String,
}) {}

export class ParseError extends Schema.TaggedError<ParseError>()("ParseError", {
  source: Schema.String,
  message: Schema.String,
}) {}

export class StateStoreError extends Schema.TaggedError<StateStoreError>()("StateStoreError", {
  path: Schema.String,
  message: Schema.String,
}) {}
