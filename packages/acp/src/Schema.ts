import { Data, Schema } from "effect";

export class AcpError extends Data.TaggedError("AcpError")<{
  readonly message: string;
  readonly code?: number | undefined;
  readonly cause?: unknown;
}> {}

export const AcpJsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number]);
export type AcpJsonRpcId = typeof AcpJsonRpcIdSchema.Type;

export const AcpJsonRpcErrorSchema = Schema.Struct({
  code: Schema.Number,
  message: Schema.String,
  data: Schema.optional(Schema.Unknown),
});
export type AcpJsonRpcError = typeof AcpJsonRpcErrorSchema.Type;

export const AcpJsonRpcRequestSchema = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: AcpJsonRpcIdSchema,
  method: Schema.String,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type AcpJsonRpcRequest = typeof AcpJsonRpcRequestSchema.Type;

export const AcpJsonRpcResponseSchema = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: AcpJsonRpcIdSchema,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(AcpJsonRpcErrorSchema),
});
export type AcpJsonRpcResponse = typeof AcpJsonRpcResponseSchema.Type;

export const AcpJsonRpcNotificationSchema = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  method: Schema.String,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type AcpJsonRpcNotification = typeof AcpJsonRpcNotificationSchema.Type;

export type AcpJsonRpcMessage = AcpJsonRpcRequest | AcpJsonRpcResponse | AcpJsonRpcNotification;

export const AcpSessionUpdateSchema = Schema.Union([
  Schema.Struct({
    sessionUpdate: Schema.Literal("agent_message_chunk"),
    content: Schema.optional(
      Schema.Union([
        Schema.String,
        Schema.Struct({
          type: Schema.optional(Schema.String),
          text: Schema.optional(Schema.String),
        }),
      ]),
    ),
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("tool_call"),
    toolCallId: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    kind: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    rawInput: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("tool_call_update"),
    toolCallId: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    rawOutput: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("plan"),
    entries: Schema.optional(
      Schema.Array(
        Schema.Struct({
          content: Schema.String,
          status: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
]);
export type AcpSessionUpdate = typeof AcpSessionUpdateSchema.Type;

export const isAcpJsonRpcResponse = (msg: AcpJsonRpcMessage): msg is AcpJsonRpcResponse =>
  "id" in msg && !("method" in msg);

export const isAcpJsonRpcRequest = (msg: AcpJsonRpcMessage): msg is AcpJsonRpcRequest =>
  "id" in msg && "method" in msg;
