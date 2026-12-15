import {
  makeEffectStepRunnerLayer,
  type StepExecutionContext,
  StepExecutionError,
  type StepExecutionResult,
  StepRunner,
  type StepRunnerShape,
} from "@effect-forge/actions";
import { Deferred, Effect, Layer, Option } from "effect";
import { ArchilClient, type ArchilClientShape } from "./Client.js";
import type { ArchilError, ArchilExecOptions } from "./Schema.js";

export type ArchilFilePayload = string | Uint8Array;

export interface ArchilStepRunnerOptions {
  /**
   * Optional pre-existing Archil base disk ID to fork from for every job.
   * When omitted, the runner ensures one base disk per `owner/repo`.
   */
  readonly baseDiskId?: string | undefined;
  /** Prefix used when naming auto-created per-repo base disks (default: `"forge-base"`). */
  readonly baseDiskPrefix?: string | undefined;
  /** Prefix used when naming forked per-job disks (default: `"forge-job"`). */
  readonly jobDiskPrefix?: string | undefined;
  /** Optional Archil region used when creating per-repo base disks. */
  readonly region?: string | undefined;
  /** Optional checkpoint name passed to `ArchilClient.fork()`. */
  readonly fromCheckpoint?: string | undefined;
  /** Optional branch name passed to `ArchilClient.fork()`. */
  readonly fromBranch?: string | undefined;
  /** Default execution options passed to `ArchilClient.exec()` (merged with step env). */
  readonly execOptions?: Omit<ArchilExecOptions, "env"> | undefined;
  /**
   * Optional resolver to supply repository files (including binary `Uint8Array` payloads)
   * when materializing a checkout onto the forked job disk. Defaults to `ctx.files`.
   */
  readonly resolveFiles?:
    | ((
        ctx: StepExecutionContext,
      ) => Effect.Effect<
        Readonly<Record<string, ArchilFilePayload>> | undefined,
        StepExecutionError
      >)
    | undefined;
  /**
   * Fallback `StepRunner` for non-checkout `uses:` steps (e.g. `effect/validate-json`).
   * Defaults to `makeEffectStepRunnerLayer()`.
   */
  readonly fallback?: StepRunnerShape | undefined;
}

interface JobDiskWorkspace {
  readonly diskId: string;
  readonly baseDiskId: string;
  checkedOut: boolean;
}

const isCheckoutAction = (uses: string | undefined): boolean =>
  uses !== undefined && (uses === "actions/checkout" || uses.startsWith("actions/checkout@"));

const workspaceKey = (runId: string, jobId: string, workspaceId?: string): string =>
  workspaceId ?? `${runId}-${jobId}`;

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

const toStepError = (context: string, cause: ArchilError): StepExecutionError =>
  new StepExecutionError({
    message: `${context}: ${cause.message}`,
    exitCode: 1,
  });

/**
 * Materialize repository files (UTF-8 strings or binary `Uint8Array` payloads)
 * onto an Archil disk, rejecting path traversal segments.
 */
export const materializeFilesToArchilDisk = (
  client: ArchilClientShape,
  diskId: string,
  files: Readonly<Record<string, ArchilFilePayload>> | undefined,
): Effect.Effect<number, StepExecutionError> =>
  Effect.gen(function* () {
    if (!files) {
      return 0;
    }
    let count = 0;
    for (const [relPath, content] of Object.entries(files)) {
      const cleanPath = normalizeRelativePath(relPath);
      if (cleanPath === null) {
        continue;
      }
      yield* client
        .writeFile(diskId, cleanPath, content)
        .pipe(Effect.mapError((err) => toStepError(`Failed to write "${cleanPath}" to disk`, err)));
      count += 1;
    }
    return count;
  });

/**
 * Creates an Archil-backed CI `StepRunner` layer for `@effect-forge/actions`:
 * - Ensures a base Archil disk per repository (or uses `options.baseDiskId`).
 * - Forks an isolated copy-on-write (CoW) job disk per job workspace (`workspaceId` / `runId + jobId`).
 * - Handles `uses: actions/checkout` (and `actions/checkout@*`) by materializing repo files
 *   (both text and binary `Uint8Array` payloads) onto the forked job disk.
 * - Executes `step.run` commands via `ArchilClient.exec()` with `FORGE_REPO`, `FORGE_SHA`,
 *   `FORGE_REF`, and step environment variables, capturing stdout/stderr logs and exit codes.
 * - Delegates non-checkout `uses:` steps (e.g. `effect/validate-json`) to `options.fallback`
 *   (defaulting to `makeEffectStepRunnerLayer()`).
 * - Cleans up (deletes) the forked job disk automatically in `onJobComplete`.
 *
 * 100% Cloudflare Workers + Node compatible (uses zero Node-only imports).
 */
export const makeArchilStepRunnerLayer = (
  options?: ArchilStepRunnerOptions,
): Layer.Layer<StepRunner, never, ArchilClient> =>
  Layer.effect(
    StepRunner,
    Effect.gen(function* () {
      const archil = yield* ArchilClient;
      const delegate =
        options?.fallback ?? (yield* Effect.provide(StepRunner, makeEffectStepRunnerLayer()));

      const baseDiskPrefix = options?.baseDiskPrefix ?? "forge-base";
      const jobDiskPrefix = options?.jobDiskPrefix ?? "forge-job";

      const baseDiskDeferreds = new Map<string, Deferred.Deferred<string, StepExecutionError>>();
      const workspaceDeferreds = new Map<
        string,
        Deferred.Deferred<JobDiskWorkspace, StepExecutionError>
      >();

      const ensureBaseDisk = (
        owner: string,
        repo: string,
      ): Effect.Effect<string, StepExecutionError> => {
        if (options?.baseDiskId !== undefined) {
          return Effect.succeed(options.baseDiskId);
        }

        const repoKey = `${owner}/${repo}`;
        const existing = baseDiskDeferreds.get(repoKey);
        if (existing !== undefined) {
          return Deferred.await(existing);
        }

        return Effect.gen(function* () {
          const deferred = yield* Deferred.make<string, StepExecutionError>();
          baseDiskDeferreds.set(repoKey, deferred);

          const baseName = sanitizeDiskName(`${baseDiskPrefix}-${owner}-${repo}`);
          const resolveBase = Effect.gen(function* () {
            const listed = yield* archil
              .listDisks({ name: baseName })
              .pipe(
                Effect.mapError((err) =>
                  toStepError(`Failed to look up base disk "${baseName}"`, err),
                ),
              );
            const matched = listed.find((disk) => disk.name === baseName);
            if (matched !== undefined) {
              return matched.id;
            }
            const created = yield* archil
              .createDisk({
                name: baseName,
                ...(options?.region !== undefined ? { region: options.region } : {}),
              })
              .pipe(
                Effect.mapError((err) =>
                  toStepError(`Failed to create base disk "${baseName}"`, err),
                ),
              );
            return created.id;
          });

          const exit = yield* Effect.exit(resolveBase);
          if (exit._tag === "Failure") {
            baseDiskDeferreds.delete(repoKey);
            yield* Deferred.done(deferred, exit);
            return yield* exit;
          }
          yield* Deferred.done(deferred, exit);
          return exit.value;
        });
      };

      const getOrCreateWorkspace = (
        ctx: StepExecutionContext,
      ): Effect.Effect<JobDiskWorkspace, StepExecutionError> => {
        const key = workspaceKey(ctx.runId, ctx.jobId, ctx.workspaceId);
        const existing = workspaceDeferreds.get(key);
        if (existing !== undefined) {
          return Deferred.await(existing);
        }

        return Effect.gen(function* () {
          const deferred = yield* Deferred.make<JobDiskWorkspace, StepExecutionError>();
          workspaceDeferreds.set(key, deferred);

          const createWs = Effect.gen(function* () {
            const baseDiskId = yield* ensureBaseDisk(ctx.owner, ctx.repo);
            const forkName = sanitizeDiskName(`${jobDiskPrefix}-${key}`);
            const forked = yield* archil
              .fork(baseDiskId, {
                name: forkName,
                ...(options?.fromCheckpoint !== undefined
                  ? { fromCheckpoint: options.fromCheckpoint }
                  : {}),
                ...(options?.fromBranch !== undefined ? { fromBranch: options.fromBranch } : {}),
              })
              .pipe(
                Effect.mapError((err) =>
                  toStepError(`Failed to fork job disk "${forkName}" from "${baseDiskId}"`, err),
                ),
              );
            const ws: JobDiskWorkspace = {
              diskId: forked.id,
              baseDiskId,
              checkedOut: false,
            };
            return ws;
          });

          const exit = yield* Effect.exit(createWs);
          if (exit._tag === "Failure") {
            workspaceDeferreds.delete(key);
            yield* Deferred.done(deferred, exit);
            return yield* exit;
          }
          yield* Deferred.done(deferred, exit);
          return exit.value;
        });
      };

      const resolveCheckoutFiles = (
        ctx: StepExecutionContext,
      ): Effect.Effect<
        Readonly<Record<string, ArchilFilePayload>> | undefined,
        StepExecutionError
      > => {
        if (options?.resolveFiles !== undefined) {
          return options.resolveFiles(ctx);
        }
        return Effect.succeed(ctx.files as Readonly<Record<string, ArchilFilePayload>> | undefined);
      };

      const checkoutIntoWorkspace = (
        ctx: StepExecutionContext,
        ws: JobDiskWorkspace,
      ): Effect.Effect<StepExecutionResult, StepExecutionError> =>
        Effect.gen(function* () {
          const files = yield* resolveCheckoutFiles(ctx);
          const fileCount = yield* materializeFilesToArchilDisk(archil, ws.diskId, files);
          ws.checkedOut = true;
          const msg = `Checked out ${fileCount} file(s) onto Archil disk ${ws.diskId} for ${ctx.owner}/${ctx.repo}@${ctx.ref}`;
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
            const files = yield* resolveCheckoutFiles(ctx);
            yield* materializeFilesToArchilDisk(archil, ws.diskId, files);
            ws.checkedOut = true;
          }

          const env: Record<string, string> = {
            ...ctx.env,
            FORGE_REPO: `${ctx.owner}/${ctx.repo}`,
            FORGE_SHA: ctx.sha ?? "",
            FORGE_REF: ctx.ref,
          };

          const execOptions: ArchilExecOptions = {
            ...options?.execOptions,
            env,
            ...(ctx.jobWorkingDir !== undefined ? { cwd: ctx.jobWorkingDir } : {}),
          };

          const result = yield* archil
            .exec(ws.diskId, command, execOptions)
            .pipe(Effect.mapError((err) => toStepError("Archil exec failed", err)));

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
            const deferred = workspaceDeferreds.get(key);
            if (deferred === undefined) {
              return;
            }
            workspaceDeferreds.delete(key);
            const maybeWs = yield* Deferred.poll(deferred);
            if (Option.isNone(maybeWs)) {
              return;
            }
            const exit = yield* Effect.exit(maybeWs.value);
            if (exit._tag === "Success") {
              yield* archil.deleteDisk(exit.value.diskId).pipe(Effect.ignore);
            }
          }),
      };
    }),
  );
