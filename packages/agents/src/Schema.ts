import { Data, Schema } from "effect";

export const AgentSessionStatusSchema = Schema.Literals([
  "idle",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type AgentSessionStatus = typeof AgentSessionStatusSchema.Type;

export const AgentSessionSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  owner: Schema.String,
  repo: Schema.String,
  branch: Schema.String,
  baseBranch: Schema.String,
  title: Schema.String,
  status: AgentSessionStatusSchema,
  runner: Schema.String,
  model: Schema.NullOr(Schema.String),
  changeNumber: Schema.NullOr(Schema.Number),
  headSha: Schema.NullOr(Schema.String),
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type AgentSession = typeof AgentSessionSchema.Type;

export const AgentEventTypeSchema = Schema.Literals([
  "user_message",
  "assistant_message",
  "tool_call",
  "tool_result",
  "commit_created",
  "checks_updated",
  "change_opened",
  "status_changed",
  "error",
]);
export type AgentEventType = typeof AgentEventTypeSchema.Type;

export const AgentEventSchema = Schema.Struct({
  seq: Schema.Number,
  sessionId: Schema.String,
  type: AgentEventTypeSchema,
  payload: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Schema.String,
});
export type AgentEvent = typeof AgentEventSchema.Type;

export class AgentNotFoundError extends Data.TaggedError("AgentNotFoundError")<{
  readonly entity: string;
  readonly key: string;
}> {}

export class AgentValidationError extends Data.TaggedError("AgentValidationError")<{
  readonly message: string;
}> {}

export class AgentStorageError extends Data.TaggedError("AgentStorageError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class AgentRunnerError extends Data.TaggedError("AgentRunnerError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type AgentError =
  | AgentNotFoundError
  | AgentValidationError
  | AgentStorageError
  | AgentRunnerError;
