import { Context, Data, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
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

export type RunStatus = "queued" | "running" | "success" | "failure";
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
  readonly workflowPath?: string | undefined;
  readonly event: string;
  readonly ref: string;
  readonly sha?: string | undefined;
  readonly status: RunStatus;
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

export interface StepRunnerShape {
  readonly runStep: (
    ctx: StepExecutionContext,
  ) => Effect.Effect<StepExecutionResult, StepExecutionError>;
}

export class StepRunner extends Context.Service<StepRunner, StepRunnerShape>()(
  "@effect-forge/actions/StepRunner",
) {}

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
          const msg =
            (rawMsg.startsWith('"') && rawMsg.endsWith('"')) ||
            (rawMsg.startsWith("'") && rawMsg.endsWith("'"))
              ? rawMsg.slice(1, -1)
              : rawMsg;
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
  status: Schema.Literals(["success", "failure"]),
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
  readonly async?: boolean | undefined;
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
  readonly listRuns: (
    owner: string,
    repo: string,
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
  readonly workflowPath?: string | undefined;
  readonly event: string;
  readonly ref: string;
  readonly sha?: string | undefined;
  status: RunStatus;
  readonly jobs: Array<MutableJobRun>;
  readonly createdAt: string;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
}

interface RunExecutionMeta {
  readonly definition: WorkflowDefinition;
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
}

const repoKey = (owner: string, repo: string): string => `${owner}/${repo}`;

const snapshotRun = (run: MutableWorkflowRun): WorkflowRun => ({
  id: run.id,
  executionId: run.executionId,
  owner: run.owner,
  repo: run.repo,
  workflowName: run.workflowName,
  ...(run.workflowPath !== undefined ? { workflowPath: run.workflowPath } : {}),
  event: run.event,
  ref: run.ref,
  ...(run.sha !== undefined ? { sha: run.sha } : {}),
  status: run.status,
  createdAt: run.createdAt,
  ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
  ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
  jobs: run.jobs.map((job) => ({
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

    const workflowsByRepo = new Map<string, Array<RegisteredWorkflow>>();
    const runsById = new Map<string, MutableWorkflowRun>();
    const runMetaById = new Map<string, RunExecutionMeta>();
    const logSubscribers = new Map<string, Set<(entry: StepLog | null) => void>>();

    const persistRun = (run: MutableWorkflowRun): Effect.Effect<void> =>
      store.saveRun(snapshotRun(run)).pipe(Effect.ignore);

    const appendLog = (runId: string, entry: StepLog): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* store.appendLogs(runId, [entry]).pipe(Effect.ignore);
        const subs = logSubscribers.get(runId);
        if (subs) {
          for (const sub of subs) {
            sub(entry);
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

        run.executionId = executionId;
        run.status = "running";
        run.startedAt = new Date().toISOString();
        yield* persistRun(run);

        const orderedJobs = orderJobsTopologically(meta.definition.jobs);
        const jobStatusMap = new Map<string, RunStatus>();
        let workflowFailed = false;

        for (const jobDef of orderedJobs) {
          const jobRun = run.jobs.find((j) => j.jobId === jobDef.id);
          if (!jobRun) {
            continue;
          }

          const dependencyFailed = (jobDef.needs ?? []).some(
            (dep) => jobStatusMap.get(dep) !== "success",
          );
          if (dependencyFailed) {
            jobRun.status = "failure";
            jobRun.completedAt = new Date().toISOString();
            for (const stepRun of jobRun.steps) {
              stepRun.status = "skipped";
            }
            yield* appendLog(payload.runId, {
              timestamp: new Date().toISOString(),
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

          jobRun.status = "running";
          jobRun.startedAt = new Date().toISOString();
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

            const mergedEnv: Record<string, string> = {
              ...meta.definition.env,
              ...jobDef.env,
              ...stepDef.env,
            };
            if (meta.inputs) {
              for (const [k, v] of Object.entries(meta.inputs)) {
                mergedEnv[`INPUT_${k.toUpperCase()}`] = v;
              }
            }

            const stepActivity = Activity.make({
              name: `${payload.runId}:${jobDef.id}:step-${stepIndex}`,
              success: StepActivityResultSchema,
              execute: Effect.gen(function* () {
                stepRun.status = "running";
                stepRun.startedAt = new Date().toISOString();

                const log = (message: string, stream: LogStream = "stdout"): Effect.Effect<void> =>
                  appendLog(payload.runId, {
                    timestamp: new Date().toISOString(),
                    jobId: jobDef.id,
                    stepIndex,
                    stepName: stepRun.name,
                    stream,
                    message,
                  });

                const ctx: StepExecutionContext = {
                  runId: payload.runId,
                  owner: payload.owner,
                  repo: payload.repo,
                  workflowName: payload.workflowName,
                  jobId: jobDef.id,
                  runsOn: jobDef.runsOn,
                  stepIndex,
                  step: stepDef,
                  ref: payload.ref,
                  ...(run.sha !== undefined ? { sha: run.sha } : {}),
                  ...(meta.files !== undefined ? { files: meta.files } : {}),
                  env: mergedEnv,
                  log,
                };

                const outcome = yield* stepRunner.runStep(ctx).pipe(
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
                stepRun.status = outcome.failed ? "failure" : "success";
                stepRun.completedAt = new Date().toISOString();
                return outcome;
              }),
            });

            const activityResult = yield* stepActivity;
            if (activityResult.failed && !stepDef.continueOnError) {
              jobFailed = true;
            }
          }

          jobRun.status = jobFailed ? "failure" : "success";
          jobRun.completedAt = new Date().toISOString();
          jobStatusMap.set(jobDef.id, jobRun.status);
          if (jobFailed) {
            workflowFailed = true;
          }
          yield* persistRun(run);
        }

        const finalStatus = workflowFailed ? ("failure" as const) : ("success" as const);
        run.status = finalStatus;
        run.completedAt = new Date().toISOString();
        yield* persistRun(run);
        closeLogSubscribers(payload.runId);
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
      readonly async?: boolean | undefined;
    }): Effect.Effect<WorkflowRun, ActionsStorageError> =>
      Effect.gen(function* () {
        const runId = `run-${globalThis.crypto.randomUUID().slice(0, 12)}`;
        const orderedJobs = orderJobsTopologically(params.definition.jobs);

        const payload = {
          runId,
          owner: params.owner,
          repo: params.repo,
          workflowName: params.definition.name,
          event: params.event,
          ref: params.ref,
        };
        const executionId = yield* ActionsRunWorkflow.executionId(payload);

        const mutableRun: MutableWorkflowRun = {
          id: runId,
          executionId,
          owner: params.owner,
          repo: params.repo,
          workflowName: params.definition.name,
          ...(params.workflowPath !== undefined ? { workflowPath: params.workflowPath } : {}),
          event: params.event,
          ref: params.ref,
          ...(params.sha !== undefined ? { sha: params.sha } : {}),
          status: "queued",
          createdAt: new Date().toISOString(),
          jobs: orderedJobs.map((job) => ({
            jobId: job.id,
            name: job.name ?? job.id,
            runsOn: job.runsOn,
            status: "queued",
            steps: job.steps.map((step, index) => ({
              index,
              name: step.name ?? step.uses ?? step.run ?? `Step ${index + 1}`,
              ...(step.run !== undefined ? { command: step.run } : {}),
              ...(step.uses !== undefined ? { uses: step.uses } : {}),
              status: "queued",
            })),
          })),
        };

        runsById.set(runId, mutableRun);
        runMetaById.set(runId, {
          definition: params.definition,
          ...(params.files !== undefined ? { files: params.files } : {}),
          ...(params.inputs !== undefined ? { inputs: params.inputs } : {}),
        });
        yield* store.saveRun(snapshotRun(mutableRun));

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
              ...(input.async !== undefined ? { async: input.async } : {}),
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
            ...(input.async !== undefined ? { async: input.async } : {}),
          });
        }),

      listRuns: (owner, repo) => store.listRuns(repoKey(owner, repo)),

      getRun: (owner, repo, runId) => getOwnedRun(owner, repo, runId),

      getRunLogs: (owner, repo, runId) =>
        getOwnedRun(owner, repo, runId).pipe(Effect.flatMap(() => store.getLogs(runId))),

      streamRunLogs: (owner, repo, runId) =>
        Stream.callback<StepLog, ActionsNotFoundError | ActionsStorageError>((queue) =>
          Effect.gen(function* () {
            const run = yield* getOwnedRun(owner, repo, runId);
            const existing = yield* store.getLogs(runId);
            for (const entry of existing) {
              Queue.offerUnsafe(queue, entry);
            }

            if (run.status === "success" || run.status === "failure") {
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
