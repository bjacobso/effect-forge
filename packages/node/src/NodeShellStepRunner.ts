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

const runShellCommand = (
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ShellRunOutput> =>
  new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", reject);
    child.once("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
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

const runShellStep = (
  ctx: StepExecutionContext,
  command: string,
): Effect.Effect<StepExecutionResult, StepExecutionError> =>
  Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: async () => {
        const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ef-shell-step-"));
        try {
          await materializeFiles(workDir, ctx.files);
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...ctx.env,
            FORGE_REPO: `${ctx.owner}/${ctx.repo}`,
            FORGE_SHA: ctx.sha ?? "",
            FORGE_REF: ctx.ref,
          };
          return await runShellCommand(command, workDir, env);
        } finally {
          await fs.rm(workDir, { recursive: true, force: true });
        }
      },
      catch: (cause) =>
        new StepExecutionError({
          message: `Shell step execution failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          exitCode: 1,
        }),
    });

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

/**
 * Creates a real local shell `StepRunner` layer for Node.js:
 * - When `step.run` is present, materializes `ctx.files` into a temporary working
 *   directory, executes `sh -c <step.run>` with `FORGE_REPO`, `FORGE_SHA`, `FORGE_REF`,
 *   captures stdout/stderr and exit code, and cleans up the temp directory.
 * - For `uses:` steps (such as `uses: effect/validate-json`), delegates to `fallback`
 *   (defaulting to `makeEffectStepRunnerLayer()`).
 */
export const makeNodeShellStepRunnerLayer = (fallback?: StepRunnerShape): Layer.Layer<StepRunner> =>
  Layer.effect(
    StepRunner,
    Effect.gen(function* () {
      const delegate = fallback ?? (yield* Effect.provide(StepRunner, makeEffectStepRunnerLayer()));

      return {
        runStep: (ctx) => {
          if (ctx.step.run !== undefined) {
            return runShellStep(ctx, ctx.step.run);
          }
          return delegate.runStep(ctx);
        },
      };
    }),
  );
