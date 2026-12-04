import { Context, Data, Effect, Layer } from "effect";
import type { StepLog, WorkflowRun } from "./Engine.js";

export class ActionsStorageError extends Data.TaggedError("ActionsStorageError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface ActionsStoreShape {
  readonly saveRun: (run: WorkflowRun) => Effect.Effect<void, ActionsStorageError>;
  readonly getRun: (runId: string) => Effect.Effect<WorkflowRun | undefined, ActionsStorageError>;
  readonly listRuns: (
    repoId: string,
  ) => Effect.Effect<ReadonlyArray<WorkflowRun>, ActionsStorageError>;
  readonly appendLogs: (
    runId: string,
    logs: ReadonlyArray<StepLog>,
  ) => Effect.Effect<void, ActionsStorageError>;
  readonly getLogs: (runId: string) => Effect.Effect<ReadonlyArray<StepLog>, ActionsStorageError>;
}

export class ActionsStore extends Context.Service<ActionsStore, ActionsStoreShape>()(
  "@effect-forge/actions/ActionsStore",
) {}

export const makeInMemoryActionsStore = (): ActionsStoreShape => {
  const runs = new Map<string, WorkflowRun>();
  const logs = new Map<string, Array<StepLog>>();

  return {
    saveRun: (run) =>
      Effect.sync(() => {
        runs.set(run.id, run);
      }),

    getRun: (runId) => Effect.sync(() => runs.get(runId)),

    listRuns: (repoId) =>
      Effect.sync(() => {
        const result: Array<WorkflowRun> = [];
        for (const run of runs.values()) {
          if (`${run.owner}/${run.repo}` === repoId) {
            result.push(run);
          }
        }
        return result;
      }),

    appendLogs: (runId, entries) =>
      Effect.sync(() => {
        if (entries.length === 0) {
          return;
        }
        const existing = logs.get(runId);
        if (existing) {
          existing.push(...entries);
        } else {
          logs.set(runId, [...entries]);
        }
      }),

    getLogs: (runId) => Effect.sync(() => [...(logs.get(runId) ?? [])]),
  };
};

export const InMemoryActionsStoreLive: Layer.Layer<ActionsStore> = Layer.sync(
  ActionsStore,
  makeInMemoryActionsStore,
);
