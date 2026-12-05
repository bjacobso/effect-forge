import {
  FactoryEventStore,
  ForgeService,
  nextId,
  nowIso,
  nowMillis,
  redactSecrets,
  WebhookDispatcher,
} from "@effect-forge/core";
import {
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Option,
  Queue,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";
import {
  matchesWorkflowTrigger,
  parseWorkflowYaml,
  type WorkflowDefinition,
  type WorkflowJob,
  type WorkflowParseError,
  type WorkflowStep,
} from "./Parser.js";
import { ActionsStore, type ActionsStorageError, makeInMemoryActionsStore } from "./Store.js";

export type RunStatus =
  | "queued"
  | "waiting_for_approval"
  | "running"
  | "success"
  | "failure"
  | "cancelled";
export type WorkflowRunStatus = RunStatus;
export type StepStatus = RunStatus | "skipped";
export type LogStream = "stdout" | "stderr" | "system";

export class ActionsNotFoundError extends Data.TaggedError("ActionsNotFoundError")<{
  readonly entity: string;
  readonly key: string;
}> {}

export class ActionsValidationError extends Data.TaggedError("ActionsValidationError")<{
  readonly message: string;
}> {}

export class StepExecutionError extends Data.TaggedError("StepExecutionError")<{
  readonly message: string;
  readonly exitCode?: number | undefined;
}> {}

export type ActionsError =
  | ActionsNotFoundError
  | ActionsValidationError
  | ActionsStorageError
  | WorkflowParseError
  | StepExecutionError;

export interface StepLog {
  readonly timestamp: string;
  readonly jobId: string;
  readonly stepIndex: number;
  readonly stepName: string;
  readonly stream: LogStream;
  readonly message: string;
}

export interface StepRun {
  readonly index: number;
  readonly name: string;
  readonly command?: string | undefined;
  readonly uses?: string | undefined;
  readonly status: StepStatus;
  readonly exitCode?: number | undefined;
  readonly startedAt?: string | undefined;
  readonly completedAt?: string | undefined;
}

export interface JobRun {
  readonly id?: string | undefined;
  readonly jobId: string;
  readonly name: string;
  readonly runsOn: string;
  readonly status: RunStatus;
  readonly steps: ReadonlyArray<StepRun>;
  readonly startedAt?: string | undefined;
  readonly completedAt?: string | undefined;
}

export interface WorkflowRun {
  readonly id: string;
  readonly executionId: string;
  readonly owner: string;
  readonly repo: string;
  readonly workflowName: string;
  readonly workflowId?: string | undefined;
  readonly workflowPath?: string | undefined;
  readonly event: string;
  readonly ref: string;
  readonly sha?: string | undefined;
  readonly environment?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly approvedAt?: string | undefined;
  readonly status: RunStatus;
  readonly durationNs?: number | undefined;
  readonly jobs: ReadonlyArray<JobRun>;
  readonly createdAt: string;
  readonly startedAt?: string | undefined;
  readonly completedAt?: string | undefined;
}

export interface RegisteredWorkflow {
  readonly owner: string;
  readonly repo: string;
  readonly path: string;
  readonly definition: WorkflowDefinition;
}

export interface StepExecutionContext {
  readonly runId: string;
  readonly owner: string;
  readonly repo: string;
  readonly workflowName: string;
  readonly jobId: string;
  readonly jobRunId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly jobWorkingDir?: string | undefined;
  readonly runsOn: string;
  readonly stepIndex: number;
  readonly step: WorkflowStep;
  readonly ref: string;
  readonly sha?: string | undefined;
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly log: (message: string, stream?: LogStream) => Effect.Effect<void>;
}

export interface StepExecutionResult {
  readonly exitCode: number;
  readonly output?: string | undefined;
}

export interface JobCompleteContext {
  readonly runId: string;
  readonly jobId: string;
  readonly jobRunId: string;
  readonly workspaceId: string;
}

export interface StepRunnerShape {
  readonly runStep: (
    ctx: StepExecutionContext,
  ) => Effect.Effect<StepExecutionResult, StepExecutionError>;
  readonly onJobComplete?: ((ctx: JobCompleteContext) => Effect.Effect<void>) | undefined;
}

export class StepRunner extends Context.Service<StepRunner, StepRunnerShape>()(
  "@effect-forge/actions/StepRunner",
) {}

export const DEFAULT_JOB_CONCURRENCY = 2;
export const DEFAULT_JOB_TIMEOUT_MS = 30 * 60 * 1000;

export interface ActionsConcurrencyConfigShape {
  readonly maxConcurrency: number;
  readonly defaultJobTimeoutMs?: number | undefined;
}

export class ActionsConcurrencyConfig extends Context.Service<
  ActionsConcurrencyConfig,
  ActionsConcurrencyConfigShape
>()("@effect-forge/actions/ActionsConcurrencyConfig") {}

export const makeActionsConcurrencyLayer = (
  maxConcurrency: number,
  defaultJobTimeoutMs: number = DEFAULT_JOB_TIMEOUT_MS,
): Layer.Layer<ActionsConcurrencyConfig> =>
  Layer.succeed(ActionsConcurrencyConfig, {
    maxConcurrency: Math.max(1, Math.floor(maxConcurrency)),
    defaultJobTimeoutMs,
  });

const expandEnvVars = (text: string, env: Readonly<Record<string, string>>): string =>
  text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, braced, bare) => {
    const key = (braced ?? bare) as string;
    return env[key] ?? "";
  });

export const interpolateSecrets = (
  text: string,
  secrets: Readonly<Record<string, string>>,
): string =>
  text.replace(/\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_m, key: string) => {
    return secrets[key] ?? "";
  });

export const inMemoryStepRunner: StepRunnerShape = {
  runStep: (ctx) =>
    Effect.gen(function* () {
      if (ctx.step.uses !== undefined) {
        yield* ctx.log(`Using action ${ctx.step.uses}`, "system");
        return { exitCode: 0, output: `Used ${ctx.step.uses}` };
      }

      const script = ctx.step.run ?? "";
      const lines = script
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));

      const outputs: Array<string> = [];
      for (const line of lines) {
        if (line.startsWith("echo ")) {
          const rawMsg = line.slice(5).trim();
          const unquoted =
            (rawMsg.startsWith('"') && rawMsg.endsWith('"')) ||
            (rawMsg.startsWith("'") && rawMsg.endsWith("'"))
              ? rawMsg.slice(1, -1)
              : rawMsg;
          const msg = rawMsg.startsWith("'") ? unquoted : expandEnvVars(unquoted, ctx.env);
          yield* ctx.log(msg, "stdout");
          outputs.push(msg);
          continue;
        }
        if (line === "false") {
          yield* ctx.log("Command failed: false", "stderr");
          return { exitCode: 1, output: outputs.join("\n") };
        }
        if (line.startsWith("fail ")) {
          const msg = line.slice(5).trim();
          yield* ctx.log(msg, "stderr");
          return yield* Effect.fail(new StepExecutionError({ message: msg, exitCode: 1 }));
        }
        const exitMatch = /^exit\s+(\d+)$/.exec(line);
        if (exitMatch) {
          const code = Number(exitMatch[1]);
          if (code !== 0) {
            yield* ctx.log(`Process exited with code ${code}`, "stderr");
          }
          return { exitCode: code, output: outputs.join("\n") };
        }
        yield* ctx.log(`$ ${line}`, "stdout");
        outputs.push(line);
      }

      return { exitCode: 0, output: outputs.join("\n") };
    }),
};

/**
 * Default in-memory `StepRunner` for testing and local execution.
 *
 * Interprets basic shell lines (`echo`, `exit <code>`, `fail <msg>`) and
 * logs `uses:` actions without spawning external processes.
 */
export const InMemoryStepRunnerLive: Layer.Layer<StepRunner> = Layer.succeed(
  StepRunner,
  inMemoryStepRunner,
);

export const ActionsRunWorkflowPayloadSchema = Schema.Struct({
  runId: Schema.String,
  owner: Schema.String,
  repo: Schema.String,
  workflowName: Schema.String,
  event: Schema.String,
  ref: Schema.String,
});

export const ActionsRunWorkflowResultSchema = Schema.Struct({
  runId: Schema.String,
  status: Schema.Literals(["success", "failure", "cancelled"]),
});

/**
 * Durable Effect Workflow representing a single CI/CD workflow run.
 */
export const ActionsRunWorkflow = Workflow.make("ForgeActionsRun", {
  payload: ActionsRunWorkflowPayloadSchema,
  success: ActionsRunWorkflowResultSchema,
  idempotencyKey: (payload) => payload.runId,
});

const StepActivityResultSchema = Schema.Struct({
  exitCode: Schema.Number,
  failed: Schema.Boolean,
  errorMessage: Schema.NullOr(Schema.String),
});

export interface RegisterWorkflowInput {
  readonly owner: string;
  readonly repo: string;
  readonly path: string;
  readonly yaml: string;
}

export interface TriggerEventInput {
  readonly owner: string;
  readonly repo: string;
  readonly event: string;
  readonly ref?: string | undefined;
  readonly sha?: string | undefined;
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  readonly requireApproval?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly async?: boolean | undefined;
}

export interface DispatchWorkflowInput {
  readonly owner: string;
  readonly repo: string;
  readonly workflow?: string | undefined;
  readonly yaml?: string | undefined;
  readonly event?: string | undefined;
  readonly ref?: string | undefined;
  readonly sha?: string | undefined;
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  readonly environment?: string | undefined;
  readonly requireApproval?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly async?: boolean | undefined;
  readonly onComplete?: ((run: WorkflowRun) => Effect.Effect<void>) | undefined;
}

export interface ActionsServiceShape {
  readonly registerWorkflow: (
    input: RegisterWorkflowInput,
  ) => Effect.Effect<RegisteredWorkflow, WorkflowParseError>;
  readonly listWorkflows: (
    owner: string,
    repo: string,
  ) => Effect.Effect<ReadonlyArray<RegisteredWorkflow>>;
  readonly triggerEvent: (
    input: TriggerEventInput,
  ) => Effect.Effect<ReadonlyArray<WorkflowRun>, ActionsStorageError>;
  readonly dispatch: (
    input: DispatchWorkflowInput,
  ) => Effect.Effect<
    WorkflowRun,
    ActionsNotFoundError | ActionsValidationError | ActionsStorageError | WorkflowParseError
  >;
  readonly approveRun: (
    runId: string,
    approver: string,
  ) => Effect.Effect<
    WorkflowRun,
    ActionsNotFoundError | ActionsValidationError | ActionsStorageError
  >;
  readonly cancelRun: (
    runId: string,
  ) => Effect.Effect<WorkflowRun, ActionsNotFoundError | ActionsStorageError>;
  readonly listRuns: (
    owner: string,
    repo: string,
  ) => Effect.Effect<ReadonlyArray<WorkflowRun>, ActionsStorageError>;
  readonly listRunsByHeadSha: (
    owner: string,
    repo: string,
    headSha: string,
  ) => Effect.Effect<ReadonlyArray<WorkflowRun>, ActionsStorageError>;
  readonly getRun: (
    owner: string,
    repo: string,
    runId: string,
  ) => Effect.Effect<WorkflowRun, ActionsNotFoundError | ActionsStorageError>;
  readonly getRunLogs: (
    owner: string,
    repo: string,
    runId: string,
  ) => Effect.Effect<ReadonlyArray<StepLog>, ActionsNotFoundError | ActionsStorageError>;
  readonly getJobLogs: (
    jobId: string,
  ) => Effect.Effect<ReadonlyArray<StepLog>, ActionsNotFoundError | ActionsStorageError>;
  readonly streamRunLogs: (
    owner: string,
    repo: string,
    runId: string,
  ) => Stream.Stream<StepLog, ActionsNotFoundError | ActionsStorageError>;
}

export class ActionsService extends Context.Service<ActionsService, ActionsServiceShape>()(
  "@effect-forge/actions/ActionsService",
) {}

interface MutableStepRun {
  readonly index: number;
  readonly name: string;
  readonly command?: string | undefined;
  readonly uses?: string | undefined;
  status: StepStatus;
  exitCode?: number | undefined;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
}

interface MutableJobRun {
  readonly id: string;
  readonly jobId: string;
  readonly name: string;
  readonly runsOn: string;
  status: RunStatus;
  readonly steps: Array<MutableStepRun>;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
}

interface MutableWorkflowRun {
  readonly id: string;
  executionId: string;
  readonly owner: string;
  readonly repo: string;
  readonly workflowName: string;
  readonly workflowId?: string | undefined;
  readonly workflowPath?: string | undefined;
  readonly event: string;
  readonly ref: string;
  readonly sha?: string | undefined;
  readonly environment?: string | undefined;
  approvedBy?: string | undefined;
  approvedAt?: string | undefined;
  status: RunStatus;
  durationNs?: number | undefined;
  readonly jobs: Array<MutableJobRun>;
  readonly createdAt: string;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
}

interface RunExecutionMeta {
  readonly definition: WorkflowDefinition;
  readonly payload: {
    readonly runId: string;
    readonly owner: string;
    readonly repo: string;
    readonly workflowName: string;
    readonly event: string;
    readonly ref: string;
  };
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly secrets: Readonly<Record<string, string>>;
  readonly secretValues: ReadonlyArray<string>;
  readonly timeoutMs?: number | undefined;
  readonly onComplete?: ((run: WorkflowRun) => Effect.Effect<void>) | undefined;
}

const repoKey = (owner: string, repo: string): string => `${owner}/${repo}`;

const snapshotRun = (run: MutableWorkflowRun): WorkflowRun => ({
  id: run.id,
  executionId: run.executionId,
  owner: run.owner,
  repo: run.repo,
  workflowName: run.workflowName,
  ...(run.workflowId !== undefined ? { workflowId: run.workflowId } : {}),
  ...(run.workflowPath !== undefined ? { workflowPath: run.workflowPath } : {}),
  event: run.event,
  ref: run.ref,
  ...(run.sha !== undefined ? { sha: run.sha } : {}),
  ...(run.environment !== undefined ? { environment: run.environment } : {}),
  ...(run.approvedBy !== undefined ? { approvedBy: run.approvedBy } : {}),
  ...(run.approvedAt !== undefined ? { approvedAt: run.approvedAt } : {}),
  status: run.status,
  ...(run.durationNs !== undefined ? { durationNs: run.durationNs } : {}),
  createdAt: run.createdAt,
  ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
  ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
  jobs: run.jobs.map((job) => ({
    id: job.id,
    jobId: job.jobId,
    name: job.name,
    runsOn: job.runsOn,
    status: job.status,
    ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
    ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
    steps: job.steps.map((step) => ({
      index: step.index,
      name: step.name,
      ...(step.command !== undefined ? { command: step.command } : {}),
      ...(step.uses !== undefined ? { uses: step.uses } : {}),
      status: step.status,
      ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
      ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
      ...(step.completedAt !== undefined ? { completedAt: step.completedAt } : {}),
    })),
  })),
});

const orderJobsTopologically = (
  jobsRecord: Readonly<Record<string, WorkflowJob>>,
): ReadonlyArray<WorkflowJob> => {
  const ordered: Array<WorkflowJob> = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (jobId: string): void => {
    if (visited.has(jobId) || visiting.has(jobId)) {
      return;
    }
    const job = jobsRecord[jobId];
    if (!job) {
      return;
    }
    visiting.add(jobId);
    for (const dep of job.needs ?? []) {
      visit(dep);
    }
    visiting.delete(jobId);
    visited.add(jobId);
    ordered.push(job);
  };

  for (const jobId of Object.keys(jobsRecord)) {
    visit(jobId);
  }
  return ordered;
};

/**
 * `ActionsService` implementation backed by an Effect `WorkflowEngine` and a
 * pluggable `StepRunner`.
 */
export const ActionsServiceWithEngineLive: Layer.Layer<
  ActionsService,
  never,
  StepRunner | WorkflowEngine.WorkflowEngine
> = Layer.effect(
  ActionsService,
  Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const stepRunner = yield* StepRunner;
    const maybeStore = yield* Effect.serviceOption(ActionsStore);
    const store = Option.isSome(maybeStore) ? maybeStore.value : makeInMemoryActionsStore();
    const maybeForge = yield* Effect.serviceOption(ForgeService);
    const maybeWebhookDispatcher = yield* Effect.serviceOption(WebhookDispatcher);
    const maybeFactoryEventStore = yield* Effect.serviceOption(FactoryEventStore);
    const maybeConcurrency = yield* Effect.serviceOption(ActionsConcurrencyConfig);
    const maxConcurrency = Option.isSome(maybeConcurrency)
      ? Math.max(1, maybeConcurrency.value.maxConcurrency)
      : DEFAULT_JOB_CONCURRENCY;
    const defaultJobTimeoutMs = Option.isSome(maybeConcurrency)
      ? (maybeConcurrency.value.defaultJobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS)
      : DEFAULT_JOB_TIMEOUT_MS;
    const jobSemaphore = yield* Semaphore.make(maxConcurrency);

    const workflowsByRepo = new Map<string, Array<RegisteredWorkflow>>();
    const runsById = new Map<string, MutableWorkflowRun>();
    const runMetaById = new Map<string, RunExecutionMeta>();
    const jobIndexById = new Map<string, { readonly runId: string; readonly jobId: string }>();
    const cancelledRunIds = new Set<string>();
    const logSubscribers = new Map<string, Set<(entry: StepLog | null) => void>>();

    const emitRunWebhook = (run: WorkflowRun): Effect.Effect<void> => {
      if (Option.isNone(maybeWebhookDispatcher)) {
        return Effect.void;
      }
      if (run.status !== "success" && run.status !== "failure") {
        return Effect.void;
      }
      const dispatcher = maybeWebhookDispatcher.value;
      const eventName = run.status === "success" ? "action_run_success" : "action_run_failure";
      return Effect.gen(function* () {
        let resolvedRepoId = repoKey(run.owner, run.repo);
        if (Option.isSome(maybeForge)) {
          const maybeRepo = yield* maybeForge.value
            .getRepo(run.owner, run.repo)
            .pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (maybeRepo !== undefined) {
            resolvedRepoId = maybeRepo.id;
          }
        }
        const eventPayload = JSON.stringify({
          ref: run.ref,
          head_sha: run.sha ?? "",
          repository: {
            name: run.repo,
            full_name: `${run.owner}/${run.repo}`,
          },
        });
        yield* dispatcher.dispatch({
          event: eventName,
          repoId: resolvedRepoId,
          payload: {
            action: run.status,
            repository: {
              name: run.repo,
              full_name: `${run.owner}/${run.repo}`,
              owner: { login: run.owner },
            },
            run: {
              id: run.id,
              workflow_id: run.workflowId ?? run.workflowPath ?? run.workflowName,
              name: run.workflowName,
              event: run.event,
              status: run.status,
              head_sha: run.sha ?? "",
              duration: run.durationNs ?? 0,
              repository: {
                name: run.repo,
                full_name: `${run.owner}/${run.repo}`,
              },
              event_payload: eventPayload,
            },
          },
        });
      }).pipe(Effect.ignore);
    };

    const persistRun = (run: MutableWorkflowRun): Effect.Effect<void> =>
      store.saveRun(snapshotRun(run)).pipe(Effect.ignore);

    const appendLog = (runId: string, entry: StepLog): Effect.Effect<void> =>
      Effect.gen(function* () {
        const meta = runMetaById.get(runId);
        const secretValues = meta?.secretValues ?? [];
        const sanitizedEntry: StepLog =
          secretValues.length > 0
            ? { ...entry, message: redactSecrets(entry.message, secretValues) }
            : entry;
        yield* store.appendLogs(runId, [sanitizedEntry]).pipe(Effect.ignore);
        const subs = logSubscribers.get(runId);
        if (subs) {
          for (const sub of subs) {
            sub(sanitizedEntry);
          }
        }
      });

    const closeLogSubscribers = (runId: string): void => {
      const subs = logSubscribers.get(runId);
      if (subs) {
        for (const sub of subs) {
          sub(null);
        }
        logSubscribers.delete(runId);
      }
    };

    yield* engine.register(ActionsRunWorkflow, (payload, executionId) =>
      Effect.gen(function* () {
        const run = runsById.get(payload.runId);
        const meta = runMetaById.get(payload.runId);
        if (!run || !meta) {
          return { runId: payload.runId, status: "failure" as const };
        }

        if (cancelledRunIds.has(payload.runId)) {
          run.status = "cancelled";
          run.completedAt = yield* nowIso;
          yield* persistRun(run);
          closeLogSubscribers(payload.runId);
          return { runId: payload.runId, status: "cancelled" as const };
        }

        run.executionId = executionId;
        run.status = "running";
        const runStartMs = yield* nowMillis;
        run.startedAt = yield* nowIso;
        yield* persistRun(run);

        const orderedJobs = orderJobsTopologically(meta.definition.jobs);
        const jobStatusMap = new Map<string, RunStatus>();
        let workflowFailed = false;
        let workflowCancelled = false;

        for (const jobDef of orderedJobs) {
          const jobRun = run.jobs.find((j) => j.jobId === jobDef.id);
          if (!jobRun) {
            continue;
          }

          if (cancelledRunIds.has(payload.runId)) {
            workflowCancelled = true;
            jobRun.status = "cancelled";
            jobRun.completedAt = yield* nowIso;
            for (const stepRun of jobRun.steps) {
              if (stepRun.status === "queued" || stepRun.status === "running") {
                stepRun.status = "skipped";
              }
            }
            yield* persistRun(run);
            continue;
          }

          const dependencyFailed = (jobDef.needs ?? []).some(
            (dep) => jobStatusMap.get(dep) !== "success",
          );
          if (dependencyFailed) {
            jobRun.status = "failure";
            jobRun.completedAt = yield* nowIso;
            for (const stepRun of jobRun.steps) {
              stepRun.status = "skipped";
            }
            yield* appendLog(payload.runId, {
              timestamp: yield* nowIso,
              jobId: jobDef.id,
              stepIndex: -1,
              stepName: jobRun.name,
              stream: "system",
              message: `Skipped job "${jobDef.id}" because a required dependency failed`,
            });
            jobStatusMap.set(jobDef.id, "failure");
            workflowFailed = true;
            yield* persistRun(run);
            continue;
          }

          const workspaceId = `${payload.runId}-${jobDef.id}`;
          const executeJob = Effect.gen(function* () {
            jobRun.status = "running";
            jobRun.startedAt = yield* nowIso;
            yield* persistRun(run);
            let jobFailed = false;

            for (let stepIndex = 0; stepIndex < jobDef.steps.length; stepIndex++) {
              const stepDef = jobDef.steps[stepIndex];
              const stepRun = jobRun.steps[stepIndex];
              if (!stepDef || !stepRun) {
                continue;
              }

              if (jobFailed) {
                stepRun.status = "skipped";
                continue;
              }

              if (cancelledRunIds.has(payload.runId)) {
                workflowCancelled = true;
                stepRun.status = "skipped";
                continue;
              }

              const rawMergedEnv: Record<string, string> = {
                ...meta.secrets,
                ...meta.definition.env,
                ...jobDef.env,
                ...stepDef.env,
              };
              if (meta.inputs) {
                for (const [k, v] of Object.entries(meta.inputs)) {
                  rawMergedEnv[`INPUT_${k.toUpperCase()}`] = v;
                }
              }
              const mergedEnv: Record<string, string> = {};
              for (const [k, v] of Object.entries(rawMergedEnv)) {
                mergedEnv[k] = interpolateSecrets(v, meta.secrets);
              }

              const resolvedStep: WorkflowStep = {
                ...stepDef,
                ...(stepDef.run !== undefined
                  ? { run: interpolateSecrets(stepDef.run, meta.secrets) }
                  : {}),
                ...(stepDef.with !== undefined
                  ? {
                      with: Object.fromEntries(
                        Object.entries(stepDef.with).map(([k, v]) => [
                          k,
                          interpolateSecrets(v, meta.secrets),
                        ]),
                      ),
                    }
                  : {}),
              };

              const effectiveTimeoutMs =
                meta.timeoutMs ??
                (stepDef.timeoutMinutes !== undefined
                  ? stepDef.timeoutMinutes * 60_000
                  : jobDef.timeoutMinutes !== undefined
                    ? jobDef.timeoutMinutes * 60_000
                    : defaultJobTimeoutMs);

              const stepActivity = Activity.make({
                name: `${payload.runId}:${jobDef.id}:step-${stepIndex}`,
                success: StepActivityResultSchema,
                execute: Effect.gen(function* () {
                  stepRun.status = "running";
                  stepRun.startedAt = yield* nowIso;

                  const log = (
                    message: string,
                    stream: LogStream = "stdout",
                  ): Effect.Effect<void> =>
                    Effect.flatMap(nowIso, (timestamp) =>
                      appendLog(payload.runId, {
                        timestamp,
                        jobId: jobDef.id,
                        stepIndex,
                        stepName: stepRun.name,
                        stream,
                        message,
                      }),
                    );

                  const ctx: StepExecutionContext = {
                    runId: payload.runId,
                    owner: payload.owner,
                    repo: payload.repo,
                    workflowName: payload.workflowName,
                    jobId: jobDef.id,
                    jobRunId: jobRun.id,
                    workspaceId,
                    runsOn: jobDef.runsOn,
                    stepIndex,
                    step: resolvedStep,
                    ref: payload.ref,
                    ...(run.sha !== undefined ? { sha: run.sha } : {}),
                    ...(meta.files !== undefined ? { files: meta.files } : {}),
                    env: mergedEnv,
                    log,
                  };

                  const stepExec =
                    effectiveTimeoutMs !== undefined
                      ? stepRunner.runStep(ctx).pipe(
                          Effect.timeoutOption(Duration.millis(effectiveTimeoutMs)),
                          Effect.flatMap((maybeRes) =>
                            Option.isSome(maybeRes)
                              ? Effect.succeed(maybeRes.value)
                              : Effect.fail(
                                  new StepExecutionError({
                                    message: `Step "${stepRun.name}" timed out after ${effectiveTimeoutMs}ms`,
                                    exitCode: 124,
                                  }),
                                ),
                          ),
                        )
                      : stepRunner.runStep(ctx);

                  const outcome = yield* stepExec.pipe(
                    Effect.map((res) => ({
                      exitCode: res.exitCode,
                      failed: res.exitCode !== 0,
                      errorMessage: res.exitCode !== 0 ? `Exited with code ${res.exitCode}` : null,
                    })),
                    Effect.catch((err: StepExecutionError) =>
                      Effect.gen(function* () {
                        yield* log(err.message, "stderr");
                        return {
                          exitCode: err.exitCode ?? 1,
                          failed: true,
                          errorMessage: err.message,
                        };
                      }),
                    ),
                  );

                  stepRun.exitCode = outcome.exitCode;
                  stepRun.status = cancelledRunIds.has(payload.runId)
                    ? "cancelled"
                    : outcome.failed
                      ? "failure"
                      : "success";
                  stepRun.completedAt = yield* nowIso;
                  return outcome;
                }),
              });

              const activityResult = yield* stepActivity;
              if (cancelledRunIds.has(payload.runId)) {
                workflowCancelled = true;
              } else if (activityResult.failed && !stepDef.continueOnError) {
                jobFailed = true;
              }
            }

            jobRun.status = workflowCancelled ? "cancelled" : jobFailed ? "failure" : "success";
            jobRun.completedAt = yield* nowIso;
            jobStatusMap.set(jobDef.id, jobRun.status);
            if (jobFailed) {
              workflowFailed = true;
            }
            yield* persistRun(run);
          }).pipe(
            Effect.ensuring(
              stepRunner.onJobComplete
                ? stepRunner
                    .onJobComplete({
                      runId: payload.runId,
                      jobId: jobDef.id,
                      jobRunId: jobRun.id,
                      workspaceId,
                    })
                    .pipe(Effect.ignore)
                : Effect.void,
            ),
          );

          yield* jobSemaphore.withPermits(1)(executeJob);
        }

        const finalStatus = workflowCancelled
          ? ("cancelled" as const)
          : workflowFailed
            ? ("failure" as const)
            : ("success" as const);
        const runEndMs = yield* nowMillis;
        run.status = finalStatus;
        run.durationNs = Math.max(0, runEndMs - runStartMs) * 1_000_000;
        run.completedAt = yield* nowIso;
        yield* persistRun(run);
        closeLogSubscribers(payload.runId);
        const finalSnapshot = snapshotRun(run);
        if (meta.onComplete) {
          yield* meta.onComplete(finalSnapshot).pipe(Effect.ignore);
        }
        if (Option.isSome(maybeFactoryEventStore) && finalSnapshot.sha !== undefined) {
          yield* maybeFactoryEventStore.value
            .append({
              type: "checks.updated",
              repo: `${finalSnapshot.owner}/${finalSnapshot.repo}`,
              sha: finalSnapshot.sha,
              conclusion: finalStatus,
            })
            .pipe(Effect.ignore);
        }
        yield* emitRunWebhook(finalSnapshot);
        return { runId: payload.runId, status: finalStatus };
      }),
    );

    const startWorkflowRun = (params: {
      readonly owner: string;
      readonly repo: string;
      readonly definition: WorkflowDefinition;
      readonly workflowPath?: string | undefined;
      readonly event: string;
      readonly ref: string;
      readonly sha?: string | undefined;
      readonly files?: Readonly<Record<string, string>> | undefined;
      readonly inputs?: Readonly<Record<string, string>> | undefined;
      readonly secrets?: Readonly<Record<string, string>> | undefined;
      readonly environment?: string | undefined;
      readonly requireApproval?: boolean | undefined;
      readonly timeoutMs?: number | undefined;
      readonly async?: boolean | undefined;
      readonly onComplete?: ((run: WorkflowRun) => Effect.Effect<void>) | undefined;
    }): Effect.Effect<WorkflowRun, ActionsStorageError> =>
      Effect.gen(function* () {
        const rawId = yield* nextId;
        const runId = `run-${rawId.slice(0, 12)}`;
        const orderedJobs = orderJobsTopologically(params.definition.jobs);

        const targetEnvironment =
          params.environment ?? orderedJobs.find((j) => j.environment !== undefined)?.environment;

        let resolvedSecrets: Record<string, string> = {};
        let envRequiresApproval = false;

        if (Option.isSome(maybeForge)) {
          const forge = maybeForge.value;
          const forgeSecrets = yield* forge
            .resolveSecrets(params.owner, params.repo, targetEnvironment ?? null)
            .pipe(Effect.catch(() => Effect.succeed({} as Readonly<Record<string, string>>)));
          resolvedSecrets = { ...forgeSecrets };

          if (targetEnvironment !== undefined && params.requireApproval === undefined) {
            const envs = yield* forge
              .listEnvironments(params.owner, params.repo)
              .pipe(Effect.catch(() => Effect.succeed([] as const)));
            const matchedEnv = envs.find((e) => e.name === targetEnvironment);
            if (matchedEnv?.requireApproval) {
              envRequiresApproval = true;
            }
          }
        }

        if (params.secrets) {
          resolvedSecrets = { ...resolvedSecrets, ...params.secrets };
        }
        const secretValues = Object.values(resolvedSecrets).filter((v) => v.length > 0);
        const needsApproval = params.requireApproval === true || envRequiresApproval;

        const payload = {
          runId,
          owner: params.owner,
          repo: params.repo,
          workflowName: params.definition.name,
          event: params.event,
          ref: params.ref,
        };
        const executionId = yield* ActionsRunWorkflow.executionId(payload);

        const workflowId =
          params.workflowPath !== undefined
            ? (params.workflowPath.split("/").pop() ?? params.workflowPath)
            : `${params.definition.name}.yml`;

        const mutableJobs: Array<MutableJobRun> = [];
        for (const job of orderedJobs) {
          const rawJobId = yield* nextId;
          const jobRunId = `job-${rawJobId.slice(0, 12)}`;
          jobIndexById.set(jobRunId, { runId, jobId: job.id });
          mutableJobs.push({
            id: jobRunId,
            jobId: job.id,
            name: job.name ?? job.id,
            runsOn: job.runsOn,
            status: needsApproval ? "waiting_for_approval" : "queued",
            steps: job.steps.map((step, index) => ({
              index,
              name: step.name ?? step.uses ?? step.run ?? `Step ${index + 1}`,
              ...(step.run !== undefined ? { command: step.run } : {}),
              ...(step.uses !== undefined ? { uses: step.uses } : {}),
              status: needsApproval ? "waiting_for_approval" : "queued",
            })),
          });
        }

        const mutableRun: MutableWorkflowRun = {
          id: runId,
          executionId,
          owner: params.owner,
          repo: params.repo,
          workflowName: params.definition.name,
          workflowId,
          ...(params.workflowPath !== undefined ? { workflowPath: params.workflowPath } : {}),
          event: params.event,
          ref: params.ref,
          ...(params.sha !== undefined ? { sha: params.sha } : {}),
          ...(targetEnvironment !== undefined ? { environment: targetEnvironment } : {}),
          status: needsApproval ? "waiting_for_approval" : "queued",
          createdAt: yield* nowIso,
          jobs: mutableJobs,
        };

        runsById.set(runId, mutableRun);
        runMetaById.set(runId, {
          definition: params.definition,
          payload,
          ...(params.files !== undefined ? { files: params.files } : {}),
          ...(params.inputs !== undefined ? { inputs: params.inputs } : {}),
          secrets: resolvedSecrets,
          secretValues,
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
          ...(params.onComplete !== undefined ? { onComplete: params.onComplete } : {}),
        });
        yield* store.saveRun(snapshotRun(mutableRun));

        if (needsApproval) {
          yield* appendLog(runId, {
            timestamp: yield* nowIso,
            jobId: orderedJobs[0]?.id ?? "workflow",
            stepIndex: -1,
            stepName: "approval-gate",
            stream: "system",
            message: targetEnvironment
              ? `Waiting for approval before deploying to environment "${targetEnvironment}"`
              : "Waiting for approval before executing workflow",
          });
          return snapshotRun(mutableRun);
        }

        if (params.async) {
          yield* ActionsRunWorkflow.execute(payload, { discard: true }).pipe(
            Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
          );
        } else {
          yield* ActionsRunWorkflow.execute(payload).pipe(
            Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
          );
        }

        return snapshotRun(mutableRun);
      });

    const getOwnedRun = (
      owner: string,
      repo: string,
      runId: string,
    ): Effect.Effect<WorkflowRun, ActionsNotFoundError | ActionsStorageError> =>
      Effect.gen(function* () {
        const stored = yield* store.getRun(runId);
        if (!stored || stored.owner !== owner || stored.repo !== repo) {
          return yield* Effect.fail(
            new ActionsNotFoundError({ entity: "WorkflowRun", key: runId }),
          );
        }
        return stored;
      });

    return {
      registerWorkflow: (input) =>
        Effect.gen(function* () {
          const defaultName =
            input.path
              .split("/")
              .pop()
              ?.replace(/\.ya?ml$/i, "") ?? input.path;
          const definition = yield* parseWorkflowYaml(input.yaml, { defaultName });
          const registered: RegisteredWorkflow = {
            owner: input.owner,
            repo: input.repo,
            path: input.path,
            definition,
          };
          const key = repoKey(input.owner, input.repo);
          const list = workflowsByRepo.get(key) ?? [];
          const existingIdx = list.findIndex((w) => w.path === input.path);
          if (existingIdx >= 0) {
            list[existingIdx] = registered;
          } else {
            list.push(registered);
          }
          workflowsByRepo.set(key, list);
          return registered;
        }),

      listWorkflows: (owner, repo) =>
        Effect.sync(() => [...(workflowsByRepo.get(repoKey(owner, repo)) ?? [])]),

      triggerEvent: (input) =>
        Effect.gen(function* () {
          const registered = workflowsByRepo.get(repoKey(input.owner, input.repo)) ?? [];
          const matching = registered.filter((w) =>
            matchesWorkflowTrigger(w.definition, input.event),
          );
          const runs: Array<WorkflowRun> = [];
          for (const wf of matching) {
            const run = yield* startWorkflowRun({
              owner: input.owner,
              repo: input.repo,
              definition: wf.definition,
              workflowPath: wf.path,
              event: input.event,
              ref: input.ref ?? "refs/heads/main",
              ...(input.sha !== undefined ? { sha: input.sha } : {}),
              ...(input.files !== undefined ? { files: input.files } : {}),
              ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
              ...(input.requireApproval !== undefined
                ? { requireApproval: input.requireApproval }
                : {}),
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
              ...(input.async !== undefined ? { async: input.async } : {}),
            });
            runs.push(run);
          }
          return runs;
        }),

      dispatch: (input) =>
        Effect.gen(function* () {
          const event = input.event ?? "workflow_dispatch";
          const ref = input.ref ?? "refs/heads/main";

          if (input.yaml !== undefined) {
            const definition = yield* parseWorkflowYaml(
              input.yaml,
              input.workflow !== undefined ? { defaultName: input.workflow } : undefined,
            );
            return yield* startWorkflowRun({
              owner: input.owner,
              repo: input.repo,
              definition,
              ...(input.workflow !== undefined ? { workflowPath: input.workflow } : {}),
              event,
              ref,
              ...(input.sha !== undefined ? { sha: input.sha } : {}),
              ...(input.files !== undefined ? { files: input.files } : {}),
              ...(input.inputs !== undefined ? { inputs: input.inputs } : {}),
              ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
              ...(input.environment !== undefined ? { environment: input.environment } : {}),
              ...(input.requireApproval !== undefined
                ? { requireApproval: input.requireApproval }
                : {}),
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
              ...(input.async !== undefined ? { async: input.async } : {}),
              ...(input.onComplete !== undefined ? { onComplete: input.onComplete } : {}),
            });
          }

          const registered = workflowsByRepo.get(repoKey(input.owner, input.repo)) ?? [];
          if (registered.length === 0) {
            return yield* Effect.fail(
              new ActionsNotFoundError({
                entity: "Workflow",
                key: input.workflow ?? `${input.owner}/${input.repo}`,
              }),
            );
          }

          const target =
            input.workflow !== undefined
              ? registered.find(
                  (w) => w.path === input.workflow || w.definition.name === input.workflow,
                )
              : (registered.find((w) => matchesWorkflowTrigger(w.definition, event)) ??
                registered[0]);

          if (!target) {
            return yield* Effect.fail(
              new ActionsNotFoundError({
                entity: "Workflow",
                key: input.workflow ?? event,
              }),
            );
          }

          return yield* startWorkflowRun({
            owner: input.owner,
            repo: input.repo,
            definition: target.definition,
            workflowPath: target.path,
            event,
            ref,
            ...(input.sha !== undefined ? { sha: input.sha } : {}),
            ...(input.files !== undefined ? { files: input.files } : {}),
            ...(input.inputs !== undefined ? { inputs: input.inputs } : {}),
            ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
            ...(input.environment !== undefined ? { environment: input.environment } : {}),
            ...(input.requireApproval !== undefined
              ? { requireApproval: input.requireApproval }
              : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            ...(input.async !== undefined ? { async: input.async } : {}),
            ...(input.onComplete !== undefined ? { onComplete: input.onComplete } : {}),
          });
        }),

      approveRun: (runId, approver) =>
        Effect.gen(function* () {
          const run = runsById.get(runId);
          const meta = runMetaById.get(runId);
          if (!run || !meta) {
            const stored = yield* store.getRun(runId);
            if (!stored) {
              return yield* Effect.fail(
                new ActionsNotFoundError({ entity: "WorkflowRun", key: runId }),
              );
            }
            return yield* Effect.fail(
              new ActionsValidationError({
                message: `WorkflowRun "${runId}" is in status "${stored.status}" and cannot be resumed`,
              }),
            );
          }

          if (run.status !== "waiting_for_approval") {
            return yield* Effect.fail(
              new ActionsValidationError({
                message: `WorkflowRun "${runId}" is "${run.status}", not "waiting_for_approval"`,
              }),
            );
          }

          run.approvedBy = approver;
          run.approvedAt = yield* nowIso;
          run.status = "queued";
          for (const job of run.jobs) {
            job.status = "queued";
            for (const step of job.steps) {
              step.status = "queued";
            }
          }
          yield* store.saveRun(snapshotRun(run));
          yield* appendLog(runId, {
            timestamp: yield* nowIso,
            jobId: run.jobs[0]?.jobId ?? "workflow",
            stepIndex: -1,
            stepName: "approval-gate",
            stream: "system",
            message: `Approved by ${approver}`,
          });

          yield* ActionsRunWorkflow.execute(meta.payload).pipe(
            Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
          );

          const finished = snapshotRun(run);
          if (Option.isSome(maybeForge) && finished.sha !== undefined && !meta.onComplete) {
            yield* maybeForge.value
              .setCommitStatus(finished.owner, finished.repo, finished.sha, {
                context: `actions/${finished.workflowName}`,
                state: finished.status === "success" ? "success" : "failure",
                description:
                  finished.status === "success"
                    ? `${finished.workflowName} passed`
                    : `${finished.workflowName} failed`,
                targetUrl: `/${finished.owner}/${finished.repo}/actions/runs/${finished.id}`,
              })
              .pipe(Effect.ignore);
          }
          return finished;
        }),

      cancelRun: (runId) =>
        Effect.gen(function* () {
          const run = runsById.get(runId);
          if (!run) {
            const stored = yield* store.getRun(runId);
            if (!stored) {
              return yield* Effect.fail(
                new ActionsNotFoundError({ entity: "WorkflowRun", key: runId }),
              );
            }
            if (
              stored.status === "success" ||
              stored.status === "failure" ||
              stored.status === "cancelled"
            ) {
              return stored;
            }
            const cancelled: WorkflowRun = {
              ...stored,
              status: "cancelled",
              completedAt: yield* nowIso,
            };
            yield* store.saveRun(cancelled);
            return cancelled;
          }

          if (run.status === "success" || run.status === "failure" || run.status === "cancelled") {
            return snapshotRun(run);
          }

          cancelledRunIds.add(runId);
          const wasRunning = run.status === "running";
          run.status = "cancelled";
          run.completedAt = yield* nowIso;
          for (const job of run.jobs) {
            if (job.status !== "success" && job.status !== "failure") {
              job.status = "cancelled";
              job.completedAt = run.completedAt;
            }
            for (const step of job.steps) {
              if (step.status !== "success" && step.status !== "failure") {
                step.status = "skipped";
              }
            }
          }
          yield* store.saveRun(snapshotRun(run));
          yield* appendLog(runId, {
            timestamp: yield* nowIso,
            jobId: run.jobs[0]?.jobId ?? "workflow",
            stepIndex: -1,
            stepName: "workflow",
            stream: "system",
            message: "Workflow run cancelled",
          });
          closeLogSubscribers(runId);

          if (wasRunning) {
            yield* ActionsRunWorkflow.interrupt(run.executionId).pipe(
              Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
              Effect.ignore,
            );
          }

          return snapshotRun(run);
        }),

      listRuns: (owner, repo) => store.listRuns(repoKey(owner, repo)),

      listRunsByHeadSha: (owner, repo, headSha) =>
        store
          .listRuns(repoKey(owner, repo))
          .pipe(Effect.map((runs) => runs.filter((r) => r.sha === headSha))),

      getRun: (owner, repo, runId) => getOwnedRun(owner, repo, runId),

      getRunLogs: (owner, repo, runId) =>
        getOwnedRun(owner, repo, runId).pipe(Effect.flatMap(() => store.getLogs(runId))),

      getJobLogs: (jobId) =>
        Effect.gen(function* () {
          const indexed = jobIndexById.get(jobId);
          if (indexed) {
            const allLogs = yield* store.getLogs(indexed.runId);
            return allLogs.filter((l) => l.jobId === indexed.jobId);
          }
          // Fallback scan across in-memory runs if jobId matches a jobKey directly
          for (const run of runsById.values()) {
            const matched = run.jobs.find((j) => j.id === jobId || j.jobId === jobId);
            if (matched) {
              const allLogs = yield* store.getLogs(run.id);
              return allLogs.filter((l) => l.jobId === matched.jobId);
            }
          }
          return yield* Effect.fail(new ActionsNotFoundError({ entity: "JobRun", key: jobId }));
        }),

      streamRunLogs: (owner, repo, runId) =>
        Stream.callback<StepLog, ActionsNotFoundError | ActionsStorageError>((queue) =>
          Effect.gen(function* () {
            const run = yield* getOwnedRun(owner, repo, runId);
            const existing = yield* store.getLogs(runId);
            for (const entry of existing) {
              Queue.offerUnsafe(queue, entry);
            }

            if (
              run.status === "success" ||
              run.status === "failure" ||
              run.status === "cancelled"
            ) {
              Queue.endUnsafe(queue);
              return;
            }

            const listener = (entry: StepLog | null): void => {
              if (entry === null) {
                Queue.endUnsafe(queue);
              } else {
                Queue.offerUnsafe(queue, entry);
              }
            };

            let subs = logSubscribers.get(runId);
            if (!subs) {
              subs = new Set();
              logSubscribers.set(runId, subs);
            }
            subs.add(listener);

            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                logSubscribers.get(runId)?.delete(listener);
              }),
            );
          }),
        ),
    };
  }),
);

/**
 * Default `ActionsService` layer backed by `WorkflowEngine.layerMemory`.
 * Requires a `StepRunner` (such as `InMemoryStepRunnerLive`).
 */
export const ActionsServiceLive: Layer.Layer<ActionsService, never, StepRunner> =
  ActionsServiceWithEngineLive.pipe(Layer.provide(WorkflowEngine.layerMemory));
