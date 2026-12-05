import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  makeEffectStepRunnerLayer,
  type StepExecutionContext,
  StepExecutionError,
  type StepExecutionResult,
  StepRunner,
  type StepRunnerShape,
} from "@effect-forge/actions";
import { Effect, Layer } from "effect";

interface ShellRunOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface JobWorkspace {
  readonly dir: string;
  readonly owned: boolean;
  checkedOut: boolean;
}

const runShellCommand = (
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<ShellRunOutput, StepExecutionError> =>
  Effect.callback<ShellRunOutput, StepExecutionError>((resume) => {
    const child = spawn("sh", ["-c", command], {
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
          new StepExecutionError({
            message: `Shell step execution failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            exitCode: 1,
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

const materializeFiles = async (
  workDir: string,
  files: Readonly<Record<string, string>> | undefined,
): Promise<void> => {
  if (!files) return;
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

const isCheckoutAction = (uses: string | undefined): boolean =>
  uses !== undefined && (uses === "actions/checkout" || uses.startsWith("actions/checkout@"));

/**
 * Creates a real local shell `StepRunner` layer for Node.js:
 * - Allocates ONE shared working directory per job (`workspaceId` / `runId + jobId`),
 *   cleaned up automatically via `onJobComplete` when the job finishes.
 * - Handles `uses: actions/checkout@v4` by materializing `ctx.files` into the job's
 *   shared workspace and initializing `.git` metadata so subsequent `run:` steps share
 *   both checked-out source files and build artifacts.
 * - Executes `step.run` via `sh -c <step.run>` (supporting `runs-on: host` and
 *   `ubuntu-latest`) with `FORGE_REPO`, `FORGE_SHA`, `FORGE_REF`, and fiber-interruptible
 *   `SIGTERM` cleanup.
 * - Delegates other `uses:` steps (such as `uses: effect/validate-json`) to `fallback`
 *   (defaulting to `makeEffectStepRunnerLayer()`).
 */
export const makeNodeShellStepRunnerLayer = (fallback?: StepRunnerShape): Layer.Layer<StepRunner> =>
  Layer.effect(
    StepRunner,
    Effect.gen(function* () {
      const delegate = fallback ?? (yield* Effect.provide(StepRunner, makeEffectStepRunnerLayer()));
      const workspaces = new Map<string, JobWorkspace>();

      const workspaceKey = (runId: string, jobId: string, workspaceId?: string): string =>
        workspaceId ?? `${runId}-${jobId}`;

      const getOrCreateWorkspace = (
        ctx: StepExecutionContext,
      ): Effect.Effect<JobWorkspace, StepExecutionError> => {
        const key = workspaceKey(ctx.runId, ctx.jobId, ctx.workspaceId);
        const existing = workspaces.get(key);
        if (existing) {
          return Effect.succeed(existing);
        }
        return Effect.tryPromise({
          try: async () => {
            if (ctx.jobWorkingDir) {
              await fs.mkdir(ctx.jobWorkingDir, { recursive: true });
              const ws: JobWorkspace = {
                dir: ctx.jobWorkingDir,
                owned: false,
                checkedOut: false,
              };
              workspaces.set(key, ws);
              return ws;
            }
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ef-job-"));
            const ws: JobWorkspace = { dir, owned: true, checkedOut: false };
            workspaces.set(key, ws);
            return ws;
          },
          catch: (cause) =>
            new StepExecutionError({
              message: `Failed to create job workspace: ${cause instanceof Error ? cause.message : String(cause)}`,
              exitCode: 1,
            }),
        });
      };

      const checkoutIntoWorkspace = (
        ctx: StepExecutionContext,
        ws: JobWorkspace,
      ): Effect.Effect<StepExecutionResult, StepExecutionError> =>
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () => materializeFiles(ws.dir, ctx.files),
            catch: (cause) =>
              new StepExecutionError({
                message: `Failed to materialize checkout files: ${cause instanceof Error ? cause.message : String(cause)}`,
                exitCode: 1,
              }),
          });

          // Initialize lightweight git metadata in the job workspace if not already present
          yield* runShellCommand(
            'test -d .git || (git init -q && git config user.name "effect-forge" && git config user.email "ci@effect-forge.local")',
            ws.dir,
            process.env,
          ).pipe(Effect.ignore);

          ws.checkedOut = true;
          const fileCount = Object.keys(ctx.files ?? {}).length;
          const msg = `Checked out ${fileCount} file(s) for ${ctx.owner}/${ctx.repo}@${ctx.ref}`;
          yield* ctx.log(msg, "stdout");
          return { exitCode: 0, output: msg };
        });

      const runShellStep = (
        ctx: StepExecutionContext,
        command: string,
      ): Effect.Effect<StepExecutionResult, StepExecutionError> =>
        Effect.gen(function* () {
          const ws = yield* getOrCreateWorkspace(ctx);
          if (!ws.checkedOut) {
            yield* Effect.tryPromise({
              try: () => materializeFiles(ws.dir, ctx.files),
              catch: (cause) =>
                new StepExecutionError({
                  message: `Failed to prepare shell step workspace: ${cause instanceof Error ? cause.message : String(cause)}`,
                  exitCode: 1,
                }),
            });
            ws.checkedOut = true;
          }

          const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...ctx.env,
            FORGE_REPO: `${ctx.owner}/${ctx.repo}`,
            FORGE_SHA: ctx.sha ?? "",
            FORGE_REF: ctx.ref,
          };

          const result = yield* runShellCommand(command, ws.dir, env);

          for (const line of result.stdout.split(/\r?\n/)) {
            if (line.length > 0) {
              yield* ctx.log(line, "stdout");
            }
          }
          for (const line of result.stderr.split(/\r?\n/)) {
            if (line.length > 0) {
              yield* ctx.log(line, "stderr");
            }
          }

          const combinedOutput = [result.stdout.trim(), result.stderr.trim()]
            .filter((part) => part.length > 0)
            .join("\n");

          return {
            exitCode: result.exitCode,
            output: combinedOutput,
          };
        });

      return {
        runStep: (ctx) => {
          if (isCheckoutAction(ctx.step.uses)) {
            return Effect.flatMap(getOrCreateWorkspace(ctx), (ws) =>
              checkoutIntoWorkspace(ctx, ws),
            );
          }
          if (ctx.step.run !== undefined) {
            return runShellStep(ctx, ctx.step.run);
          }
          return delegate.runStep(ctx);
        },
        onJobComplete: (info) =>
          Effect.gen(function* () {
            const key = workspaceKey(info.runId, info.jobId, info.workspaceId);
            const ws = workspaces.get(key);
            if (!ws) return;
            workspaces.delete(key);
            if (ws.owned) {
              yield* Effect.promise(() => fs.rm(ws.dir, { recursive: true, force: true }));
            }
          }),
      };
    }),
  );
