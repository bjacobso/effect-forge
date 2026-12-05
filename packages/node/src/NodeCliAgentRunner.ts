import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  AgentRunner,
  AgentRunnerError,
  type AgentTurnContext,
  type AgentTurnResult,
} from "@effect-forge/agents";
import { nowUnixSeconds } from "@effect-forge/core";
import { Effect, Layer } from "effect";

export interface NodeCliAgentRunnerOptions {
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly name?: string | undefined;
  readonly model?: string | undefined;
}

interface CliRunOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runCliCommand = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<CliRunOutput, AgentRunnerError> =>
  Effect.callback<CliRunOutput, AgentRunnerError>((resume) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let settled = false;

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", (cause) => {
      if (settled) return;
      settled = true;
      resume(
        Effect.fail(
          new AgentRunnerError({
            message: `CLI agent execution failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
        ),
      );
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      resume(
        Effect.succeed({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        }),
      );
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
      }
    });
  });

const materializeWorktree = async (
  workDir: string,
  files: Readonly<Record<string, string>>,
): Promise<void> => {
  const resolvedRoot = path.resolve(workDir);
  for (const [relPath, content] of Object.entries(files)) {
    const clean = relPath.replace(/^\/+/, "");
    const target = path.resolve(resolvedRoot, clean);
    if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
};

const collectWorktreeFiles = async (
  rootDir: string,
  currentDir = rootDir,
): Promise<Record<string, string>> => {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  const files: Record<string, string> = {};

  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, await collectWorktreeFiles(rootDir, fullPath));
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, fullPath).split(path.sep).join("/");
      files[rel] = await fs.readFile(fullPath, "utf8");
    }
  }

  return files;
};

const computeChangedFiles = (
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): Record<string, string> => {
  const changed: Record<string, string> = {};
  for (const [filePath, content] of Object.entries(after)) {
    if (before[filePath] !== content) {
      changed[filePath] = content;
    }
  }
  return changed;
};

/**
 * Creates a Node.js CLI-backed `AgentRunner` layer (`makeNodeCliAgentRunnerLayer`).
 * Checks out the session branch's files into a scoped temporary worktree, executes the
 * external CLI (e.g. Claude Code, Codex, or a custom script) with `FORGE_PROMPT`,
 * `FORGE_REPO`, and `FORGE_BRANCH`, detects modified/added files, and commits them
 * back to `session.branch` via `ForgeService.commitFiles`.
 */
export const makeNodeCliAgentRunnerLayer = (
  options: NodeCliAgentRunnerOptions,
): Layer.Layer<AgentRunner> =>
  Layer.succeed(AgentRunner, {
    name: options.name ?? `node-cli:${path.basename(options.command)}`,
    model: options.model,
    runTurn: (ctx: AgentTurnContext): Effect.Effect<AgentTurnResult, AgentRunnerError> =>
      Effect.acquireUseRelease(
        Effect.tryPromise({
          try: async () => {
            const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ef-agent-worktree-"));
            await materializeWorktree(workDir, ctx.files);
            return workDir;
          },
          catch: (cause) =>
            new AgentRunnerError({
              message: `Failed to prepare CLI agent worktree: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        }),
        (workDir) =>
          Effect.gen(function* () {
            const args = options.args ?? [];
            yield* ctx.emit("tool_call", {
              tool: "cli_exec",
              command: options.command,
              args,
            });

            const env: NodeJS.ProcessEnv = {
              ...process.env,
              ...options.env,
              FORGE_PROMPT: ctx.prompt,
              FORGE_REPO: `${ctx.session.owner}/${ctx.session.repo}`,
              FORGE_BRANCH: ctx.session.branch,
              FORGE_BASE_BRANCH: ctx.session.baseBranch,
              FORGE_SESSION_ID: ctx.session.id,
            };

            const runOutput = yield* runCliCommand(options.command, args, workDir, env);

            yield* ctx.emit("tool_result", {
              tool: "cli_exec",
              exitCode: runOutput.exitCode,
              stdout: runOutput.stdout.trim(),
              stderr: runOutput.stderr.trim(),
            });

            if (runOutput.exitCode !== 0) {
              return yield* new AgentRunnerError({
                message: `CLI agent exited with code ${runOutput.exitCode}: ${runOutput.stderr.trim() || runOutput.stdout.trim()}`,
              });
            }

            const afterFiles = yield* Effect.tryPromise({
              try: () => collectWorktreeFiles(workDir),
              catch: (cause) =>
                new AgentRunnerError({
                  message: `Failed to scan CLI agent worktree: ${cause instanceof Error ? cause.message : String(cause)}`,
                  cause,
                }),
            });

            const changed = computeChangedFiles(ctx.files, afterFiles);
            const changedPaths = Object.keys(changed);
            let headSha = ctx.session.headSha ?? undefined;
            let changeNumber = ctx.session.changeNumber ?? undefined;

            if (changedPaths.length > 0) {
              const timestamp = yield* nowUnixSeconds;
              const message = `Agent update: ${ctx.prompt.slice(0, 72)}`;
              const filesToCommit = ctx.session.headSha === null ? afterFiles : changed;
              const commitOid = yield* ctx.forge
                .commitFiles(ctx.session.owner, ctx.session.repo, {
                  branch: ctx.session.branch,
                  files: filesToCommit,
                  message,
                  author: {
                    name: ctx.actor,
                    email: `${ctx.actor}@effect-forge.local`,
                    timestamp,
                    timezone: "+0000",
                  },
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AgentRunnerError({
                        message: `Failed to commit CLI agent changes: ${String(cause)}`,
                        cause,
                      }),
                  ),
                );
              headSha = commitOid;
              yield* ctx.emit("commit_created", {
                sha: commitOid,
                branch: ctx.session.branch,
                message,
                files: changedPaths,
              });
            }

            if (ctx.autoOpenChange && changeNumber === undefined && headSha) {
              const pr = yield* ctx.forge
                .createPullRequest(ctx.session.owner, ctx.session.repo, {
                  title: ctx.session.title,
                  body: ctx.prompt,
                  authorUsername: ctx.actor,
                  headRef: ctx.session.branch,
                  baseRef: ctx.session.baseBranch,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AgentRunnerError({
                        message: `Failed to open change from CLI agent: ${String(cause)}`,
                        cause,
                      }),
                  ),
                );
              changeNumber = pr.number;
              yield* ctx.emit("change_opened", {
                number: pr.number,
                title: pr.title,
                branch: ctx.session.branch,
              });
            }

            const assistantMessage =
              runOutput.stdout.trim() ||
              (changedPaths.length > 0
                ? `Updated ${changedPaths.length} file(s): ${changedPaths.join(", ")}`
                : "CLI agent completed with no file changes.");

            yield* ctx.emit("assistant_message", { content: assistantMessage });

            return {
              assistantMessage,
              headSha,
              changeNumber,
            };
          }),
        (workDir) => Effect.promise(() => fs.rm(workDir, { recursive: true, force: true })),
      ),
  });
