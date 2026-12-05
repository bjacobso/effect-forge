import { type AcpTransportFactory, makeAcpClient } from "@effect-forge/acp";
import { nowUnixSeconds } from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { AgentRunner, type AgentRunnerShape } from "./Runners.js";
import { AgentRunnerError } from "./Schema.js";

export * from "@effect-forge/acp";

export interface AcpAgentRunnerOptions {
  readonly name: string;
  readonly model?: string | undefined;
  readonly transportFactory: AcpTransportFactory;
  readonly autoApprovePermissions?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

const normalizeRepoPath = (rawPath: string, cwd: string): string => {
  let normalized = rawPath.replace(/\\/g, "/");
  const cleanCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (cleanCwd && normalized.startsWith(`${cleanCwd}/`)) {
    normalized = normalized.slice(cleanCwd.length + 1);
  }
  return normalized.replace(/^\.\//, "").replace(/^\/+/, "");
};

/**
 * Creates a pure `AgentRunnerShape` speaking the Agent Client Protocol (ACP)
 * via `@effect-forge/acp` over any pluggable `AcpTransportFactory` (HTTP, stdio
 * child process, etc.).
 */
export const makeAcpAgentRunner = (options: AcpAgentRunnerOptions): AgentRunnerShape => {
  const autoApprove = options.autoApprovePermissions !== false;

  return {
    name: options.name,
    ...(options.model !== undefined ? { model: options.model } : {}),
    runTurn: (ctx) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = options.cwd ?? `/workspace/${ctx.session.owner}/${ctx.session.repo}`;
          const transport = yield* options
            .transportFactory({
              cwd,
              env: {
                FORGE_REPO: `${ctx.session.owner}/${ctx.session.repo}`,
                FORGE_BRANCH: ctx.session.branch,
                FORGE_BASE_BRANCH: ctx.session.baseBranch,
                ...options.env,
              },
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new AgentRunnerError({
                    message: err.message,
                    cause: err,
                  }),
              ),
            );

          yield* Effect.addFinalizer(() => transport.close().pipe(Effect.ignore));

          const fileOverlay: Record<string, string> = { ...ctx.files };
          const writtenPaths = new Set<string>();
          const messageChunks: Array<string> = [];

          const acpClient = makeAcpClient(transport, {
            readTextFile: (rawPath) =>
              Effect.sync(() => fileOverlay[normalizeRepoPath(rawPath, cwd)]),

            writeTextFile: (rawPath, content) =>
              Effect.sync(() => {
                const relPath = normalizeRepoPath(rawPath, cwd);
                fileOverlay[relPath] = content;
                writtenPaths.add(relPath);
              }),

            requestPermission: (_params, permOptions) =>
              Effect.succeed(
                autoApprove
                  ? {
                      outcome: "selected" as const,
                      optionId:
                        permOptions.find(
                          (o) => o.kind === "allow_once" || o.kind === "allow_always",
                        )?.optionId ??
                        permOptions[0]?.optionId ??
                        "allow_once",
                    }
                  : { outcome: "cancelled" as const },
              ),

            onSessionUpdate: (update) => {
              switch (update.sessionUpdate) {
                case "agent_message_chunk": {
                  const text =
                    typeof update.content === "string"
                      ? update.content
                      : (update.content?.text ?? "");
                  if (text.length > 0) {
                    messageChunks.push(text);
                  }
                  return Effect.void;
                }
                case "tool_call":
                  return ctx
                    .emit("tool_call", {
                      tool: update.title ?? update.kind ?? "acp_tool",
                      toolCallId: update.toolCallId ?? null,
                      status: update.status ?? "in_progress",
                      args: update.rawInput ?? {},
                    })
                    .pipe(Effect.asVoid);
                case "tool_call_update":
                  return ctx
                    .emit("tool_result", {
                      tool: update.title ?? "acp_tool",
                      toolCallId: update.toolCallId ?? null,
                      status: update.status ?? "completed",
                      output: update.rawOutput ?? null,
                    })
                    .pipe(Effect.asVoid);
                case "plan": {
                  const summary = (update.entries ?? [])
                    .map((e) => `- [${e.status ?? "pending"}] ${e.content}`)
                    .join("\n");
                  return summary.length > 0
                    ? ctx
                        .emit("assistant_message", { content: `Plan:\n${summary}` })
                        .pipe(Effect.asVoid)
                    : Effect.void;
                }
              }
            },
          });

          const mapAcpError = <A>(
            eff: Effect.Effect<A, import("@effect-forge/acp").AcpError>,
          ): Effect.Effect<A, AgentRunnerError> =>
            eff.pipe(
              Effect.mapError((err) => new AgentRunnerError({ message: err.message, cause: err })),
            );

          // 1. initialize -> 2. session/new -> 3. session/prompt
          yield* mapAcpError(acpClient.initialize());
          const { sessionId } = yield* mapAcpError(acpClient.newSession({ cwd, mcpServers: [] }));
          yield* mapAcpError(
            acpClient.prompt({
              sessionId,
              prompt: [{ type: "text", text: ctx.prompt }],
            }),
          );

          // 4. Commit any files written by the ACP harness back to the session branch
          let headSha: string | undefined;
          if (writtenPaths.size > 0) {
            const changedFiles: Record<string, string> = {};
            for (const relPath of writtenPaths) {
              const content = fileOverlay[relPath];
              if (content !== undefined) {
                changedFiles[relPath] = content;
              }
            }
            const filesToCommit =
              ctx.session.headSha === null ? { ...ctx.files, ...changedFiles } : changedFiles;

            const commitMessage = `acp(${options.name}): ${ctx.prompt.slice(0, 72)}`;
            headSha = yield* ctx.forge
              .commitFiles(ctx.session.owner, ctx.session.repo, {
                branch: ctx.session.branch,
                message: commitMessage,
                author: {
                  name: ctx.actor,
                  email: `${ctx.actor}@effect-forge.local`,
                  timestamp: yield* nowUnixSeconds,
                  timezone: "+0000",
                },
                files: filesToCommit,
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new AgentRunnerError({
                      message: `Failed to commit ACP file changes: ${String(err)}`,
                      cause: err,
                    }),
                ),
              );

            yield* ctx.emit("commit_created", {
              sha: headSha,
              branch: ctx.session.branch,
              message: commitMessage,
              files: [...writtenPaths],
            });
          }

          const assistantMessage =
            messageChunks.join("").trim() ||
            (writtenPaths.size > 0
              ? `ACP runner "${options.name}" updated ${writtenPaths.size} file(s).`
              : `ACP runner "${options.name}" completed turn.`);
          yield* ctx.emit("assistant_message", { content: assistantMessage });

          return {
            assistantMessage,
            ...(headSha !== undefined ? { headSha } : {}),
          };
        }),
      ),
  };
};

/**
 * Layer wrapping `makeAcpAgentRunner` as an `AgentRunner` service.
 */
export const makeAcpAgentRunnerLayer = (options: AcpAgentRunnerOptions): Layer.Layer<AgentRunner> =>
  Layer.succeed(AgentRunner, makeAcpAgentRunner(options));
