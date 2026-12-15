import {
  AgentRunner,
  AgentRunnerError,
  type AgentRunnerShape,
  type AgentTurnContext,
  type AgentTurnResult,
} from "@effect-forge/agents";
import { nowUnixSeconds } from "@effect-forge/core";
import { Effect, Layer, Schema } from "effect";
import { LanguageModel, Tool, Toolkit } from "effect/ai";
import { ArchilClient } from "./Client.js";
import { type ArchilDisk, ArchilError, type ArchilExecOptions } from "./Schema.js";

// ---------------------------------------------------------------------------
// Effect AI Toolkit (`ArchilAgentToolkit`)
// ---------------------------------------------------------------------------

const ListFilesTool = Tool.make("list_files", {
  description: "List file paths on the persistent Archil workspace disk for this agent session",
  parameters: Schema.Struct({
    prefix: Schema.optional(Schema.String),
  }),
  success: Schema.Array(Schema.String),
});

const ReadFileTool = Tool.make("read_file", {
  description: "Read a UTF-8 text file from the persistent Archil workspace disk",
  parameters: Schema.Struct({
    path: Schema.String,
  }),
  success: Schema.Struct({
    path: Schema.String,
    content: Schema.NullOr(Schema.String),
  }),
});

const WriteFileTool = Tool.make("write_file", {
  description: "Create or overwrite a UTF-8 text file on the persistent Archil workspace disk",
  parameters: Schema.Struct({
    path: Schema.String,
    content: Schema.String,
  }),
  success: Schema.Struct({
    path: Schema.String,
    bytes: Schema.Number,
  }),
});

const ExecTool = Tool.make("exec", {
  description:
    "Execute a shell command on the persistent Archil workspace disk (mounted at /mnt/archil) without Git credentials",
  parameters: Schema.Struct({
    command: Schema.String,
    cwd: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    stdout: Schema.String,
    stderr: Schema.String,
    exitCode: Schema.Number,
  }),
});

const CommitChangesTool = Tool.make("commit_changes", {
  description:
    "Diff modified or added files on the Archil workspace disk and commit them to the session branch in Effect Forge",
  parameters: Schema.Struct({
    message: Schema.String,
    paths: Schema.optional(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    commitOid: Schema.String,
    files: Schema.Array(Schema.String),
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

export const ArchilAgentToolkit = Toolkit.make(
  ListFilesTool,
  ReadFileTool,
  WriteFileTool,
  ExecTool,
  CommitChangesTool,
  ListChecksTool,
  OpenChangeTool,
);

// ---------------------------------------------------------------------------
// Options & Runner Shape
// ---------------------------------------------------------------------------

export interface ArchilAgentRunnerOptions {
  /** Runner display/registry name (default: `"archil"`). */
  readonly name?: string | undefined;
  /** Model label reported on sessions (default: `"archil-language-model"`). */
  readonly modelName?: string | undefined;
  /** Optional custom system prompt prepended to each agent turn. */
  readonly systemPrompt?: string | undefined;
  /**
   * Optional pre-existing Archil base disk ID to CoW-fork from on turn 1.
   * When omitted, one base disk per `owner/repo` is ensured automatically.
   */
  readonly baseDiskId?: string | undefined;
  /** Prefix used when naming auto-created repo base disks (default: `"forge-agent-base"`). */
  readonly baseDiskPrefix?: string | undefined;
  /** Prefix used when naming CoW-forked session disks (default: `"forge-agent-session"`). */
  readonly sessionDiskPrefix?: string | undefined;
  /** Optional Archil region used when creating per-repo base disks. */
  readonly region?: string | undefined;
  /** Optional checkpoint name passed to `ArchilClient.fork()`. */
  readonly fromCheckpoint?: string | undefined;
  /** Optional branch name passed to `ArchilClient.fork()`. */
  readonly fromBranch?: string | undefined;
  /** Default execution options passed to `ArchilClient.exec()` (env is managed safely per turn). */
  readonly execOptions?: Omit<ArchilExecOptions, "env" | "cwd"> | undefined;
}

export interface ArchilAgentRunnerShape extends AgentRunnerShape {
  /** Return the persistent Archil disk currently backing `sessionId`, if created. */
  readonly getSessionDisk: (sessionId: string) => Effect.Effect<ArchilDisk | undefined>;
  /**
   * Instantly CoW-fork the persistent workspace disk for `sessionId` into a new
   * independent disk named `newName`.
   */
  readonly forkSessionDisk: (
    sessionId: string,
    newName: string,
  ) => Effect.Effect<ArchilDisk, ArchilError>;
  /** Delete and forget the persistent Archil disk for `sessionId` (idempotent). */
  readonly deleteSessionDisk: (sessionId: string) => Effect.Effect<void, ArchilError>;
}

// ---------------------------------------------------------------------------
// Internal helpers (100% Cloudflare Workers + Node safe)
// ---------------------------------------------------------------------------

interface SessionWorkspace {
  readonly disk: ArchilDisk;
  readonly baseDiskId: string;
  readonly baselineFiles: Map<string, string>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const MAX_COMMIT_TEXT_FILE_BYTES = 512 * 1024;

const isLikelyBinary = (bytes: Uint8Array): boolean => {
  const len = Math.min(bytes.byteLength, 4096);
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const sanitizeDiskName = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63) || "disk";

const normalizeRelativePath = (relPath: string): string | null => {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments: Array<string> = [];
  for (const segment of normalized.split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }
    if (segment === "..") {
      return null;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : null;
};

const failTool = (tool: string, cause: unknown): Effect.Effect<never> =>
  Effect.die(
    new AgentRunnerError({
      message: `${tool} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    }),
  );

// ---------------------------------------------------------------------------
// Persistent Archil Coding Agent Runner
// ---------------------------------------------------------------------------

/**
 * Construct an Archil-backed persistent Coding Agent runner (`ArchilAgentRunnerShape`).
 *
 * - Maintains one persistent copy-on-write (CoW) forked Archil disk per `session.id`
 *   across multiple turns (forking from a repo base disk on turn 1 and reusing the
 *   exact same disk on turn 2+).
 * - Exposes `ArchilAgentToolkit` (`list_files`, `read_file`, `write_file`, `exec`,
 *   `commit_changes`, `list_checks`, `open_change`) to the Effect AI `LanguageModel`.
 * - Never exposes Git credentials to `exec`: commits flow through `ctx.forge.commitFiles`.
 * - Supports instant CoW workspace branching via `forkSessionDisk(sessionId, newName)`.
 *
 * 100% Cloudflare Workers + Node compatible (zero Node-only imports).
 */
export const makeArchilAgentRunner = (
  options?: ArchilAgentRunnerOptions,
): Effect.Effect<ArchilAgentRunnerShape, never, ArchilClient | LanguageModel.LanguageModel> =>
  Effect.gen(function* () {
    const archil = yield* ArchilClient;
    const model = yield* LanguageModel.LanguageModel;

    const baseDiskPrefix = options?.baseDiskPrefix ?? "forge-agent-base";
    const sessionDiskPrefix = options?.sessionDiskPrefix ?? "forge-agent-session";

    const baseDisks = new Map<string, ArchilDisk>();
    const sessionWorkspaces = new Map<string, SessionWorkspace>();

    const ensureBaseDisk = (
      owner: string,
      repo: string,
      initialFiles: Readonly<Record<string, string>>,
    ): Effect.Effect<
      { readonly disk: ArchilDisk; readonly freshlyHydrated: boolean },
      ArchilError
    > =>
      Effect.gen(function* () {
        if (options?.baseDiskId !== undefined) {
          const existing = yield* archil.getDisk(options.baseDiskId);
          return { disk: existing, freshlyHydrated: false };
        }

        const repoKey = `${owner}/${repo}`;
        const cached = baseDisks.get(repoKey);
        if (cached !== undefined) {
          return { disk: cached, freshlyHydrated: false };
        }

        const diskName = sanitizeDiskName(`${baseDiskPrefix}-${owner}-${repo}`);
        const found = yield* archil.listDisks({ name: diskName, limit: 1 });
        if (found[0] !== undefined) {
          baseDisks.set(repoKey, found[0]);
          return { disk: found[0], freshlyHydrated: false };
        }

        const created = yield* archil.createDisk({
          name: diskName,
          ...(options?.region !== undefined ? { region: options.region } : {}),
        });
        for (const [rawPath, content] of Object.entries(initialFiles)) {
          const safePath = normalizeRelativePath(rawPath);
          if (safePath !== null) {
            yield* archil.writeFile(created.id, safePath, content);
          }
        }
        baseDisks.set(repoKey, created);
        return { disk: created, freshlyHydrated: true };
      });

    const ensureSessionWorkspace = (
      ctx: AgentTurnContext,
    ): Effect.Effect<SessionWorkspace, AgentRunnerError> =>
      Effect.gen(function* () {
        const existing = sessionWorkspaces.get(ctx.session.id);
        if (existing !== undefined) {
          return existing;
        }

        const { disk: baseDisk, freshlyHydrated } = yield* ensureBaseDisk(
          ctx.session.owner,
          ctx.session.repo,
          ctx.files,
        ).pipe(
          Effect.mapError(
            (err) =>
              new AgentRunnerError({
                message: `Failed to ensure Archil base disk: ${err.message}`,
                cause: err,
              }),
          ),
        );

        const sessionDiskName = sanitizeDiskName(`${sessionDiskPrefix}-${ctx.session.id}`);
        const forkedDisk = yield* archil
          .fork(baseDisk.id, {
            name: sessionDiskName,
            ...(options?.fromCheckpoint !== undefined
              ? { fromCheckpoint: options.fromCheckpoint }
              : {}),
            ...(options?.fromBranch !== undefined ? { fromBranch: options.fromBranch } : {}),
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new AgentRunnerError({
                  message: `Failed to fork Archil session disk: ${err.message}`,
                  cause: err,
                }),
            ),
          );

        const baselineFiles = new Map<string, string>();

        if (!freshlyHydrated) {
          // Capture any pre-existing files on the base disk in baselineFiles first,
          // then sync ctx.files onto the forked session disk without mutating the base disk.
          const existingEntries = yield* archil.listFiles(forkedDisk.id).pipe(
            Effect.mapError(
              (err) =>
                new AgentRunnerError({
                  message: `Failed to list forked Archil session disk: ${err.message}`,
                  cause: err,
                }),
            ),
          );
          for (const entry of existingEntries) {
            if (entry.size <= MAX_COMMIT_TEXT_FILE_BYTES) {
              const bytes = yield* archil
                .readFile(forkedDisk.id, entry.path)
                .pipe(Effect.catch(() => Effect.succeed(null)));
              if (bytes !== null && !isLikelyBinary(bytes)) {
                baselineFiles.set(entry.path, textDecoder.decode(bytes));
              }
            }
          }

          for (const [rawPath, content] of Object.entries(ctx.files)) {
            const safePath = normalizeRelativePath(rawPath);
            if (safePath !== null) {
              if (baselineFiles.get(safePath) !== content) {
                yield* archil.writeFile(forkedDisk.id, safePath, content).pipe(
                  Effect.mapError(
                    (err) =>
                      new AgentRunnerError({
                        message: `Failed to hydrate "${safePath}" on Archil session disk: ${err.message}`,
                        cause: err,
                      }),
                  ),
                );
              }
              baselineFiles.set(safePath, content);
            }
          }
        } else {
          for (const [rawPath, content] of Object.entries(ctx.files)) {
            const safePath = normalizeRelativePath(rawPath);
            if (safePath !== null) {
              baselineFiles.set(safePath, content);
            }
          }
        }

        const workspace: SessionWorkspace = {
          disk: forkedDisk,
          baseDiskId: baseDisk.id,
          baselineFiles,
        };
        sessionWorkspaces.set(ctx.session.id, workspace);
        return workspace;
      });

    const runTurn = (ctx: AgentTurnContext): Effect.Effect<AgentTurnResult, AgentRunnerError> =>
      Effect.gen(function* () {
        const workspace = yield* ensureSessionWorkspace(ctx);
        const diskId = workspace.disk.id;
        let latestSha: string | undefined = ctx.session.headSha ?? undefined;
        let latestChangeNumber: number | undefined = ctx.session.changeNumber ?? undefined;

        const safeExecEnv: Record<string, string> = {
          FORGE_REPO: `${ctx.session.owner}/${ctx.session.repo}`,
          FORGE_BRANCH: ctx.session.branch,
          FORGE_BASE_BRANCH: ctx.session.baseBranch,
          FORGE_SESSION_ID: ctx.session.id,
        };

        const handlersLayer = ArchilAgentToolkit.toLayer({
          list_files: ({ prefix }) =>
            Effect.gen(function* () {
              yield* ctx.emit("tool_call", {
                tool: "list_files",
                args: { prefix },
                diskId,
              });
              const entries = yield* archil
                .listFiles(diskId, prefix)
                .pipe(Effect.catch((err) => failTool("list_files", err)));
              const files = entries.map((e) => e.path).sort();
              yield* ctx.emit("tool_result", {
                tool: "list_files",
                diskId,
                count: files.length,
                files,
              });
              return files;
            }),

          read_file: ({ path }) =>
            Effect.gen(function* () {
              yield* ctx.emit("tool_call", { tool: "read_file", args: { path }, diskId });
              const safePath = normalizeRelativePath(path);
              if (safePath === null) {
                return yield* failTool("read_file", new Error(`Invalid file path: ${path}`));
              }
              const content = yield* archil
                .readTextFile(diskId, safePath)
                .pipe(Effect.catch((err) => failTool("read_file", err)));
              yield* ctx.emit("tool_result", {
                tool: "read_file",
                diskId,
                path: safePath,
                found: content !== null,
                bytes: content?.length ?? 0,
              });
              return { path: safePath, content };
            }),

          write_file: ({ path, content }) =>
            Effect.gen(function* () {
              const safePath = normalizeRelativePath(path);
              if (safePath === null) {
                return yield* failTool("write_file", new Error(`Invalid file path: ${path}`));
              }
              const bytes = textEncoder.encode(content).byteLength;
              yield* ctx.emit("tool_call", {
                tool: "write_file",
                args: { path: safePath, bytes },
                diskId,
              });
              yield* archil
                .writeFile(diskId, safePath, content)
                .pipe(Effect.catch((err) => failTool("write_file", err)));
              yield* ctx.emit("tool_result", {
                tool: "write_file",
                diskId,
                path: safePath,
                bytes,
              });
              return { path: safePath, bytes };
            }),

          exec: ({ command, cwd }) =>
            Effect.gen(function* () {
              yield* ctx.emit("tool_call", {
                tool: "exec",
                args: { command, ...(cwd !== undefined ? { cwd } : {}) },
                diskId,
              });
              const result = yield* archil
                .exec(diskId, command, {
                  ...options?.execOptions,
                  ...(cwd !== undefined ? { cwd } : {}),
                  env: safeExecEnv,
                })
                .pipe(Effect.catch((err) => failTool("exec", err)));
              yield* ctx.emit("tool_result", {
                tool: "exec",
                diskId,
                exitCode: result.exitCode,
                stdout: result.stdout,
                stderr: result.stderr,
              });
              return {
                stdout: result.stdout,
                stderr: result.stderr,
                exitCode: result.exitCode,
              };
            }),

          commit_changes: ({ message, paths }) =>
            Effect.gen(function* () {
              yield* ctx.emit("tool_call", {
                tool: "commit_changes",
                args: { message, ...(paths !== undefined ? { paths } : {}) },
                diskId,
              });

              const entries = yield* archil
                .listFiles(diskId)
                .pipe(Effect.catch((err) => failTool("commit_changes", err)));

              let filterSet: Set<string> | undefined;
              if (paths !== undefined) {
                filterSet = new Set<string>();
                for (const raw of paths) {
                  const normalized = normalizeRelativePath(raw);
                  if (normalized !== null) {
                    filterSet.add(normalized);
                  }
                }
              }

              const changedFiles: Record<string, string> = {};
              for (const entry of entries) {
                if (filterSet !== undefined && !filterSet.has(entry.path)) {
                  continue;
                }
                if (entry.size > MAX_COMMIT_TEXT_FILE_BYTES) {
                  continue;
                }
                const bytes = yield* archil
                  .readFile(diskId, entry.path)
                  .pipe(Effect.catch((err) => failTool("commit_changes", err)));
                if (bytes === null || isLikelyBinary(bytes)) {
                  continue;
                }
                const decoded = textDecoder.decode(bytes);
                if (workspace.baselineFiles.get(entry.path) !== decoded) {
                  changedFiles[entry.path] = decoded;
                }
              }

              const changedPaths = Object.keys(changedFiles).sort();
              if (changedPaths.length === 0) {
                yield* ctx.emit("tool_result", {
                  tool: "commit_changes",
                  diskId,
                  commitOid: latestSha ?? "",
                  files: [],
                  skipped: true,
                });
                return { commitOid: latestSha ?? "", files: [] };
              }

              const filesToCommit: Record<string, string> =
                latestSha === undefined
                  ? { ...Object.fromEntries(workspace.baselineFiles.entries()), ...changedFiles }
                  : changedFiles;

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
                .pipe(Effect.catch((err) => failTool("commit_changes", err)));

              for (const [filePath, fileContent] of Object.entries(changedFiles)) {
                workspace.baselineFiles.set(filePath, fileContent);
              }
              latestSha = commitOid;

              yield* ctx.emit("commit_created", {
                sha: commitOid,
                branch: ctx.session.branch,
                message,
                files: changedPaths,
                diskId,
              });
              yield* ctx.emit("tool_result", {
                tool: "commit_changes",
                diskId,
                commitOid,
                files: changedPaths,
              });
              return { commitOid, files: changedPaths };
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
                  body: body ?? `Opened by Archil agent session ${ctx.session.id}`,
                  headRef: ctx.session.branch,
                  baseRef: ctx.session.baseBranch,
                  authorUsername: ctx.actor,
                })
                .pipe(Effect.catch((err) => failTool("open_change", err)));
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
          `You are an autonomous coding agent working on ${ctx.session.owner}/${ctx.session.repo} (branch ${ctx.session.branch}, base ${ctx.session.baseBranch}) inside a persistent Archil POSIX workspace disk (${diskId}). Use list_files, read_file, write_file, and exec to inspect, edit, and test files; call commit_changes to commit modified disk files back to the repository; and use list_checks or open_change as needed. If the user asks a general question or does not request repository changes, answer directly without modifying files or opening a Change.`;

        const response = yield* model
          .generateText({
            prompt: `${systemPrefix}\n\nUser request:\n${ctx.prompt}`,
            toolkit: ArchilAgentToolkit,
            concurrency: 1,
          })
          .pipe(
            Effect.provide(handlersLayer),
            Effect.mapError(
              (err) =>
                new AgentRunnerError({
                  message: `Archil agent LanguageModel turn failed: ${String(err)}`,
                  cause: err,
                }),
            ),
            Effect.catchDefect((defect) =>
              defect instanceof AgentRunnerError ? Effect.fail(defect) : Effect.die(defect),
            ),
          );

        const assistantMessage =
          response.text.trim() || "Completed agent turn using persistent Archil workspace.";
        yield* ctx.emit("assistant_message", { content: assistantMessage, diskId });

        return {
          assistantMessage,
          ...(latestSha !== undefined ? { headSha: latestSha } : {}),
          ...(latestChangeNumber !== undefined ? { changeNumber: latestChangeNumber } : {}),
        };
      });

    return {
      name: options?.name ?? "archil",
      model: options?.modelName ?? "archil-language-model",
      runTurn,
      getSessionDisk: (sessionId) => Effect.sync(() => sessionWorkspaces.get(sessionId)?.disk),
      forkSessionDisk: (sessionId, newName) =>
        Effect.gen(function* () {
          const workspace = sessionWorkspaces.get(sessionId);
          if (workspace === undefined) {
            return yield* Effect.fail(
              new ArchilError({
                operation: "forkSessionDisk",
                status: 404,
                code: "SessionDiskNotFound",
                message: `No Archil workspace disk found for agent session "${sessionId}"`,
              }),
            );
          }
          return yield* archil.fork(workspace.disk.id, { name: newName });
        }),
      deleteSessionDisk: (sessionId) =>
        Effect.gen(function* () {
          const workspace = sessionWorkspaces.get(sessionId);
          if (workspace === undefined) {
            return;
          }
          sessionWorkspaces.delete(sessionId);
          yield* archil.deleteDisk(workspace.disk.id);
        }),
    } satisfies ArchilAgentRunnerShape;
  });

/**
 * Layer providing `AgentRunner` backed by a persistent CoW-forked Archil disk
 * per agent session and an Effect AI `LanguageModel`.
 */
export const makeArchilAgentRunnerLayer = (
  options?: ArchilAgentRunnerOptions,
): Layer.Layer<AgentRunner, never, ArchilClient | LanguageModel.LanguageModel> =>
  Layer.effect(AgentRunner, makeArchilAgentRunner(options));
