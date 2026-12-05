import type { ActionsServiceShape } from "@effect-forge/actions";
import { type ForgeServiceShape, nowUnixSeconds } from "@effect-forge/core";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { LanguageModel, Tool, Toolkit } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  type AgentEvent,
  type AgentEventType,
  AgentRunnerError,
  type AgentSession,
} from "./Schema.js";

export interface AgentTurnContext {
  readonly session: AgentSession;
  readonly prompt: string;
  readonly history: ReadonlyArray<AgentEvent>;
  readonly emit: (
    type: AgentEventType,
    payload: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<AgentEvent>;
  readonly forge: ForgeServiceShape;
  readonly actions?: ActionsServiceShape | undefined;
  readonly files: Readonly<Record<string, string>>;
  readonly autoOpenChange?: boolean | undefined;
  readonly actor: string;
}

export interface AgentTurnResult {
  readonly assistantMessage?: string | undefined;
  readonly headSha?: string | undefined;
  readonly changeNumber?: number | undefined;
}

export interface AgentRunnerShape {
  readonly name: string;
  readonly model?: string | undefined;
  readonly runTurn: (ctx: AgentTurnContext) => Effect.Effect<AgentTurnResult, AgentRunnerError>;
}

export class AgentRunner extends Context.Service<AgentRunner, AgentRunnerShape>()(
  "@effect-forge/agents/AgentRunner",
) {}

// ---------------------------------------------------------------------------
// 1. Effect AI Runner (`effect/ai`: LanguageModel + Tool + Toolkit)
// ---------------------------------------------------------------------------

const ListFilesTool = Tool.make("list_files", {
  description: "List file paths in the repository on the current agent branch",
  parameters: Schema.Struct({
    prefix: Schema.optional(Schema.String),
  }),
  success: Schema.Array(Schema.String),
});

const ReadFileTool = Tool.make("read_file", {
  description: "Read a UTF-8 text file from the repository on the current agent branch",
  parameters: Schema.Struct({
    path: Schema.String,
  }),
  success: Schema.Struct({
    path: Schema.String,
    content: Schema.NullOr(Schema.String),
  }),
});

const CommitFilesTool = Tool.make("commit_files", {
  description: "Commit one or more created/updated files to the current agent branch",
  parameters: Schema.Struct({
    message: Schema.String,
    files: Schema.Record(Schema.String, Schema.String),
  }),
  success: Schema.Struct({
    commitOid: Schema.String,
  }),
});

const ListChecksTool = Tool.make("list_checks", {
  description: "List commit status checks for a commit SHA on the current repository",
  parameters: Schema.Struct({
    sha: Schema.optional(Schema.String),
  }),
  success: Schema.Array(
    Schema.Struct({
      context: Schema.String,
      state: Schema.String,
      description: Schema.String,
    }),
  ),
});

const OpenChangeTool = Tool.make("open_change", {
  description: "Open a Change (pull request) from the current agent branch to the base branch",
  parameters: Schema.Struct({
    title: Schema.String,
    body: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    number: Schema.Number,
    title: Schema.String,
  }),
});

export const AgentRepoToolkit = Toolkit.make(
  ListFilesTool,
  ReadFileTool,
  CommitFilesTool,
  ListChecksTool,
  OpenChangeTool,
);

export interface EffectAiAgentRunnerOptions {
  readonly name?: string | undefined;
  readonly modelName?: string | undefined;
  readonly systemPrompt?: string | undefined;
}

/**
 * In-process Coding Agent runner backed by Effect 4.2 `effect/ai`
 * (`LanguageModel`, `Tool`, `Toolkit`). Runs cleanly on both Node and
 * Cloudflare Workers.
 */
export const makeEffectAiAgentRunnerLayer = (
  options?: EffectAiAgentRunnerOptions,
): Layer.Layer<AgentRunner, never, LanguageModel.LanguageModel> =>
  Layer.effect(
    AgentRunner,
    Effect.gen(function* () {
      const model = yield* LanguageModel.LanguageModel;

      return {
        name: options?.name ?? "effect-ai",
        model: options?.modelName ?? "language-model",
        runTurn: (ctx) =>
          Effect.gen(function* () {
            const workingFiles: Record<string, string> = { ...ctx.files };
            let latestSha: string | undefined = ctx.session.headSha ?? undefined;
            let latestChangeNumber: number | undefined = ctx.session.changeNumber ?? undefined;

            const handlersLayer = AgentRepoToolkit.toLayer({
              list_files: ({ prefix }) =>
                Effect.gen(function* () {
                  yield* ctx.emit("tool_call", { tool: "list_files", args: { prefix } });
                  const allPaths = Object.keys(workingFiles).sort();
                  const filtered = prefix ? allPaths.filter((p) => p.startsWith(prefix)) : allPaths;
                  yield* ctx.emit("tool_result", {
                    tool: "list_files",
                    count: filtered.length,
                    files: filtered,
                  });
                  return filtered;
                }),

              read_file: ({ path }) =>
                Effect.gen(function* () {
                  yield* ctx.emit("tool_call", { tool: "read_file", args: { path } });
                  const content = workingFiles[path] ?? null;
                  yield* ctx.emit("tool_result", {
                    tool: "read_file",
                    path,
                    found: content !== null,
                    bytes: content?.length ?? 0,
                  });
                  return { path, content };
                }),

              commit_files: ({ message, files }) =>
                Effect.gen(function* () {
                  yield* ctx.emit("tool_call", {
                    tool: "commit_files",
                    args: { message, paths: Object.keys(files) },
                  });
                  const filesToCommit =
                    latestSha === undefined ? { ...workingFiles, ...files } : files;
                  const author = {
                    name: ctx.actor,
                    email: `${ctx.actor}@effect-forge.local`,
                    timestamp: yield* nowUnixSeconds,
                    timezone: "+0000",
                  };
                  const commitOid = yield* ctx.forge
                    .commitFiles(ctx.session.owner, ctx.session.repo, {
                      branch: ctx.session.branch,
                      message,
                      author,
                      files: filesToCommit,
                    })
                    .pipe(
                      Effect.catch((err) =>
                        Effect.die(
                          new AgentRunnerError({
                            message: `commit_files failed: ${String(err)}`,
                            cause: err,
                          }),
                        ),
                      ),
                    );
                  for (const [k, v] of Object.entries(files)) {
                    workingFiles[k] = v;
                  }
                  latestSha = commitOid;
                  yield* ctx.emit("commit_created", {
                    sha: commitOid,
                    branch: ctx.session.branch,
                    message,
                    files: Object.keys(files),
                  });
                  yield* ctx.emit("tool_result", { tool: "commit_files", commitOid });
                  return { commitOid };
                }),

              list_checks: ({ sha }) =>
                Effect.gen(function* () {
                  const targetSha = sha ?? latestSha ?? "";
                  yield* ctx.emit("tool_call", {
                    tool: "list_checks",
                    args: { sha: targetSha },
                  });
                  const statuses = targetSha
                    ? yield* ctx.forge
                        .listCommitStatuses(ctx.session.owner, ctx.session.repo, targetSha)
                        .pipe(Effect.catch(() => Effect.succeed([] as const)))
                    : ([] as const);
                  const checks = statuses.map((s) => ({
                    context: s.context,
                    state: s.state,
                    description: s.description,
                  }));
                  yield* ctx.emit("checks_updated", { sha: targetSha, checks });
                  yield* ctx.emit("tool_result", { tool: "list_checks", checks });
                  return checks;
                }),

              open_change: ({ title, body }) =>
                Effect.gen(function* () {
                  yield* ctx.emit("tool_call", { tool: "open_change", args: { title } });
                  const pr = yield* ctx.forge
                    .createPullRequest(ctx.session.owner, ctx.session.repo, {
                      title,
                      body: body ?? `Opened by agent session ${ctx.session.id}`,
                      headRef: ctx.session.branch,
                      baseRef: ctx.session.baseBranch,
                      authorUsername: ctx.actor,
                    })
                    .pipe(
                      Effect.catch((err) =>
                        Effect.die(
                          new AgentRunnerError({
                            message: `open_change failed: ${String(err)}`,
                            cause: err,
                          }),
                        ),
                      ),
                    );
                  latestChangeNumber = pr.number;
                  yield* ctx.emit("change_opened", { number: pr.number, title: pr.title });
                  yield* ctx.emit("tool_result", {
                    tool: "open_change",
                    number: pr.number,
                    title: pr.title,
                  });
                  return { number: pr.number, title: pr.title };
                }),
            });

            const systemPrefix =
              options?.systemPrompt ??
              `You are an autonomous coding agent working on ${ctx.session.owner}/${ctx.session.repo} (branch ${ctx.session.branch}, base ${ctx.session.baseBranch}). Use the provided repository tools to inspect files, commit changes, check CI statuses, and open a Change when requested.`;

            const response = yield* model
              .generateText({
                prompt: `${systemPrefix}\n\nUser request:\n${ctx.prompt}`,
                toolkit: AgentRepoToolkit,
                concurrency: 1,
              })
              .pipe(
                Effect.provide(handlersLayer),
                Effect.mapError(
                  (err) =>
                    new AgentRunnerError({
                      message: `LanguageModel turn failed: ${String(err)}`,
                      cause: err,
                    }),
                ),
              );

            const assistantMessage =
              response.text.trim() || "Completed agent turn using repository tools.";
            yield* ctx.emit("assistant_message", { content: assistantMessage });

            return {
              assistantMessage,
              ...(latestSha !== undefined ? { headSha: latestSha } : {}),
              ...(latestChangeNumber !== undefined ? { changeNumber: latestChangeNumber } : {}),
            };
          }),
      };
    }),
  );

// ---------------------------------------------------------------------------
// 2. Remote HTTP Agent Runner (`effect/http` HttpClient)
// ---------------------------------------------------------------------------

export interface HttpAgentRunnerOptions {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
  readonly name?: string | undefined;
  readonly model?: string | undefined;
}

interface HttpAgentResponse {
  readonly assistantMessage?: string | undefined;
  readonly headSha?: string | undefined;
  readonly changeNumber?: number | undefined;
  readonly events?:
    | ReadonlyArray<{
        readonly type: AgentEventType;
        readonly payload?: Readonly<Record<string, unknown>> | undefined;
      }>
    | undefined;
  readonly commit?:
    | {
        readonly message: string;
        readonly files: Readonly<Record<string, string>>;
      }
    | undefined;
}

/**
 * Remote HTTP Coding Agent runner backed by `effect/http` `HttpClient`
 * (targeting any external agent service, Cloudflare Container, or Sandbox).
 */
export const makeHttpAgentRunnerLayer = (
  options: HttpAgentRunnerOptions,
): Layer.Layer<AgentRunner> =>
  Layer.effect(
    AgentRunner,
    Effect.gen(function* () {
      const maybeClient = yield* Effect.serviceOption(HttpClient.HttpClient);
      const getFetchClient = Effect.gen(function* () {
        return yield* HttpClient.HttpClient;
      }).pipe(Effect.provide(FetchHttpClient.layer));

      const client =
        options.fetcher !== undefined
          ? yield* getFetchClient.pipe(
              Effect.provideService(FetchHttpClient.Fetch, options.fetcher),
            )
          : Option.isSome(maybeClient)
            ? maybeClient.value
            : yield* getFetchClient;

      return {
        name: options.name ?? "http-agent",
        ...(options.model !== undefined ? { model: options.model } : {}),
        runTurn: (ctx) =>
          Effect.gen(function* () {
            const req = HttpClientRequest.post(options.endpoint).pipe(
              HttpClientRequest.setHeaders({
                "content-type": "application/json",
                ...options.headers,
              }),
              HttpClientRequest.bodyJsonUnsafe({
                session: ctx.session,
                prompt: ctx.prompt,
                history: ctx.history,
                files: ctx.files,
                actor: ctx.actor,
              }),
            );

            const res = yield* client.execute(req).pipe(
              Effect.mapError(
                (err) =>
                  new AgentRunnerError({
                    message: `HTTP agent runner request failed: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );

            if (res.status < 200 || res.status >= 300) {
              const text = yield* res.text.pipe(Effect.catch(() => Effect.succeed("")));
              return yield* Effect.fail(
                new AgentRunnerError({
                  message: `HTTP agent runner returned status ${res.status}${text ? `: ${text}` : ""}`,
                }),
              );
            }

            const data = yield* res.json.pipe(
              Effect.map((v) => v as HttpAgentResponse),
              Effect.mapError(
                (err) =>
                  new AgentRunnerError({
                    message: `Invalid JSON response from HTTP agent runner: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );

            for (const ev of data.events ?? []) {
              yield* ctx.emit(ev.type, ev.payload ?? {});
            }

            let headSha = data.headSha;
            if (data.commit) {
              const filesToCommit =
                ctx.session.headSha === null
                  ? { ...ctx.files, ...data.commit.files }
                  : data.commit.files;
              const author = {
                name: ctx.actor,
                email: `${ctx.actor}@effect-forge.local`,
                timestamp: yield* nowUnixSeconds,
                timezone: "+0000",
              };
              headSha = yield* ctx.forge
                .commitFiles(ctx.session.owner, ctx.session.repo, {
                  branch: ctx.session.branch,
                  message: data.commit.message,
                  author,
                  files: filesToCommit,
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new AgentRunnerError({
                        message: `Failed to commit files from HTTP agent: ${String(err)}`,
                        cause: err,
                      }),
                  ),
                );
              yield* ctx.emit("commit_created", {
                sha: headSha,
                branch: ctx.session.branch,
                message: data.commit.message,
                files: Object.keys(data.commit.files),
              });
            }

            if (data.assistantMessage) {
              yield* ctx.emit("assistant_message", { content: data.assistantMessage });
            }

            return {
              ...(data.assistantMessage !== undefined
                ? { assistantMessage: data.assistantMessage }
                : {}),
              ...(headSha !== undefined ? { headSha } : {}),
              ...(data.changeNumber !== undefined ? { changeNumber: data.changeNumber } : {}),
            };
          }),
      };
    }),
  );

// ---------------------------------------------------------------------------
// 3. Deterministic Scripted Agent Runner (Zero-API-Key Demos & Tests)
// ---------------------------------------------------------------------------

export type ScriptedAgentHandler = (
  ctx: AgentTurnContext,
) => Effect.Effect<AgentTurnResult, AgentRunnerError>;

const defaultScriptedHandler: ScriptedAgentHandler = (ctx) =>
  Effect.gen(function* () {
    const filePaths = Object.keys(ctx.files).sort();
    yield* ctx.emit("tool_call", { tool: "list_files", args: {} });
    yield* ctx.emit("tool_result", {
      tool: "list_files",
      count: filePaths.length,
      files: filePaths,
    });

    const firstJsonPath = filePaths.find((p) => p.endsWith(".json"));
    const targetReadPath = firstJsonPath ?? filePaths[0];
    if (targetReadPath !== undefined) {
      yield* ctx.emit("tool_call", { tool: "read_file", args: { path: targetReadPath } });
      yield* ctx.emit("tool_result", {
        tool: "read_file",
        path: targetReadPath,
        bytes: ctx.files[targetReadPath]?.length ?? 0,
      });
    }

    const turnNumber = ctx.history.filter((e) => e.type === "user_message").length || 1;
    const commitPath = firstJsonPath ?? "agent-changes.md";
    let nextContent: string;
    if (firstJsonPath !== undefined) {
      let existingObj: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(ctx.files[firstJsonPath] ?? "{}");
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          existingObj = { ...(parsed as Record<string, unknown>) };
        }
      } catch {
        existingObj = {};
      }
      existingObj["lastAgentTurn"] = turnNumber;
      existingObj["lastPrompt"] = ctx.prompt;
      nextContent = `${JSON.stringify(existingObj, null, 2)}\n`;
    } else {
      const prev = ctx.files[commitPath] ?? "# Agent Changes\n";
      nextContent = `${prev}\n- Turn ${turnNumber}: ${ctx.prompt}\n`;
    }

    const commitMessage = `agent(turn ${turnNumber}): ${ctx.prompt.slice(0, 72)}`;
    yield* ctx.emit("tool_call", {
      tool: "commit_files",
      args: { message: commitMessage, paths: [commitPath] },
    });

    const filesToCommit =
      ctx.session.headSha === null
        ? { ...ctx.files, [commitPath]: nextContent }
        : { [commitPath]: nextContent };
    const author = {
      name: ctx.actor,
      email: `${ctx.actor}@effect-forge.local`,
      timestamp: yield* nowUnixSeconds,
      timezone: "+0000",
    };
    const commitOid = yield* ctx.forge
      .commitFiles(ctx.session.owner, ctx.session.repo, {
        branch: ctx.session.branch,
        message: commitMessage,
        author,
        files: filesToCommit,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new AgentRunnerError({
              message: `Scripted agent commit failed: ${String(err)}`,
              cause: err,
            }),
        ),
      );

    yield* ctx.emit("tool_result", { tool: "commit_files", commitOid });
    yield* ctx.emit("commit_created", {
      sha: commitOid,
      branch: ctx.session.branch,
      message: commitMessage,
      files: [commitPath],
    });

    const statuses = yield* ctx.forge
      .listCommitStatuses(ctx.session.owner, ctx.session.repo, commitOid)
      .pipe(Effect.catch(() => Effect.succeed([] as const)));
    if (statuses.length > 0) {
      yield* ctx.emit("checks_updated", {
        sha: commitOid,
        checks: statuses.map((s) => ({
          context: s.context,
          state: s.state,
          description: s.description,
        })),
      });
    }

    let changeNumber: number | undefined = ctx.session.changeNumber ?? undefined;
    if (ctx.autoOpenChange && changeNumber === undefined) {
      const pr = yield* ctx.forge
        .createPullRequest(ctx.session.owner, ctx.session.repo, {
          title: ctx.session.title,
          body: `Automated change from agent session \`${ctx.session.id}\`.\n\nPrompt: ${ctx.prompt}`,
          headRef: ctx.session.branch,
          baseRef: ctx.session.baseBranch,
          authorUsername: ctx.actor,
        })
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (pr !== undefined) {
        changeNumber = pr.number;
        yield* ctx.emit("change_opened", { number: pr.number, title: pr.title });
      }
    }

    const assistantMessage = `Updated \`${commitPath}\` on branch \`${ctx.session.branch}\` (${commitOid.slice(0, 7)}) for: "${ctx.prompt}".`;
    yield* ctx.emit("assistant_message", { content: assistantMessage });

    return {
      assistantMessage,
      headSha: commitOid,
      ...(changeNumber !== undefined ? { changeNumber } : {}),
    };
  });

export const defaultScriptedAgentRunner: AgentRunnerShape = {
  name: "scripted",
  model: "deterministic-v1",
  runTurn: defaultScriptedHandler,
};

/**
 * Deterministic zero-API-key Coding Agent runner for local demos, Vitest, and
 * Playwright E2E tests.
 */
export const makeScriptedAgentRunnerLayer = (
  script?: ScriptedAgentHandler,
  options?: { readonly name?: string | undefined; readonly model?: string | undefined },
): Layer.Layer<AgentRunner> =>
  Layer.succeed(AgentRunner, {
    name: options?.name ?? "scripted",
    model: options?.model ?? "deterministic-v1",
    runTurn: script ?? defaultScriptedHandler,
  });
