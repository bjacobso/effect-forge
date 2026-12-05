import {
  type ForgeGitEvent,
  ForgeService,
  type ForgeServiceShape,
  GitEventBus,
  GitEventDispatcher,
  type GitEventDispatcherShape,
} from "@effect-forge/core";
import { Effect, Layer, type Scope } from "effect";
import { ActionsService, type ActionsServiceShape, type WorkflowRun } from "./Engine.js";
import { matchesWorkflowTrigger, parseWorkflowYaml } from "./Parser.js";

export const formatActionStatusContext = (
  workflowName: string,
  jobName: string,
  event: string,
): string => `${workflowName} / ${jobName} (${event})`;

const setWorkflowCommitStatuses = (
  forge: ForgeServiceShape,
  owner: string,
  name: string,
  commitOid: string,
  workflowName: string,
  event: string,
  jobs: ReadonlyArray<{ readonly name: string; readonly status?: string | undefined }>,
  stateOverride: "pending" | "success" | "failure" | "error" | undefined,
  description: (jobName: string) => string,
  targetUrl?: string | undefined,
): Effect.Effect<void> =>
  Effect.forEach(
    jobs,
    (job) => {
      const state =
        stateOverride ??
        (job.status === "success"
          ? "success"
          : job.status === "cancelled"
            ? "error"
            : job.status === "failure"
              ? "failure"
              : "pending");
      return forge
        .setCommitStatus(owner, name, commitOid, {
          context: formatActionStatusContext(workflowName, job.name, event),
          state,
          description: description(job.name),
          ...(targetUrl !== undefined ? { targetUrl } : {}),
        })
        .pipe(Effect.ignore);
    },
    { discard: true },
  );
const MAX_TEXT_FILE_BYTES = 1024 * 1024;
const WORKFLOW_DIR_PREFIXES = [".forge/workflows/", ".forgejo/workflows/"] as const;

const isWorkflowFilePath = (filePath: string): boolean => {
  const lower = filePath.toLowerCase();
  if (!lower.endsWith(".yml") && !lower.endsWith(".yaml")) {
    return false;
  }
  return WORKFLOW_DIR_PREFIXES.some(
    (prefix) => filePath.startsWith(prefix) && !filePath.slice(prefix.length).includes("/"),
  );
};

const isLikelyBinary = (bytes: Uint8Array): boolean => {
  const checkLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
};

const collectRepoTextFiles = (
  forge: ForgeServiceShape,
  owner: string,
  name: string,
  commitOid: string,
): Effect.Effect<Readonly<Record<string, string>>> =>
  Effect.gen(function* () {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const files: Record<string, string> = {};

    const walk = (subpath?: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* forge
          .listTree(owner, name, commitOid, subpath)
          .pipe(Effect.catch(() => Effect.succeed([] as const)));

        for (const entry of entries) {
          const fullPath = subpath ? `${subpath}/${entry.name}` : entry.name;
          if (entry.mode === "40000" || entry.mode === "040000") {
            yield* walk(fullPath);
          } else {
            const bytes = yield* forge
              .readFile(owner, name, commitOid, fullPath)
              .pipe(Effect.catch(() => Effect.succeed(undefined)));
            if (
              bytes !== undefined &&
              bytes.byteLength <= MAX_TEXT_FILE_BYTES &&
              !isLikelyBinary(bytes)
            ) {
              files[fullPath] = decoder.decode(bytes);
            }
          }
        }
      });

    yield* walk();
    return files;
  });

const discoverAndRunWorkflowsImpl = (
  actions: ActionsServiceShape,
  forge: ForgeServiceShape,
  owner: string,
  name: string,
  event: string,
  ref: string,
  commitOid: string,
): Effect.Effect<ReadonlyArray<WorkflowRun>> =>
  Effect.gen(function* () {
    const files = yield* collectRepoTextFiles(forge, owner, name, commitOid);
    const workflowPaths = Object.keys(files).filter(isWorkflowFilePath).sort();
    const runs: Array<WorkflowRun> = [];

    for (const workflowPath of workflowPaths) {
      const yaml = files[workflowPath];
      if (yaml === undefined) {
        continue;
      }

      const defaultName =
        workflowPath
          .split("/")
          .pop()
          ?.replace(/\.ya?ml$/i, "") ?? workflowPath;

      const parsed = yield* parseWorkflowYaml(yaml, { defaultName }).pipe(
        Effect.map((definition) => ({ ok: true as const, definition })),
        Effect.catch((err) => Effect.succeed({ ok: false as const, error: err })),
      );

      if (!parsed.ok) {
        yield* forge
          .setCommitStatus(owner, name, commitOid, {
            context: `actions/${defaultName}`,
            state: "error",
            description: `Workflow parse error: ${parsed.error.message}`,
          })
          .pipe(Effect.ignore);
        continue;
      }

      const { definition } = parsed;
      if (!matchesWorkflowTrigger(definition, event)) {
        continue;
      }

      const jobEntries = Object.values(definition.jobs).map((j) => ({
        name: j.name ?? j.id,
      }));
      const targetEnvironment = Object.values(definition.jobs).find(
        (j) => j.environment !== undefined,
      )?.environment;

      let requireApproval = false;
      if (targetEnvironment !== undefined) {
        const envs = yield* forge
          .listEnvironments(owner, name)
          .pipe(Effect.catch(() => Effect.succeed([] as const)));
        const matchedEnv = envs.find((e) => e.name === targetEnvironment);
        if (matchedEnv?.requireApproval) {
          requireApproval = true;
        }
      }

      const secrets = yield* forge
        .resolveSecrets(owner, name, targetEnvironment ?? null)
        .pipe(Effect.catch(() => Effect.succeed({} as Readonly<Record<string, string>>)));

      yield* setWorkflowCommitStatuses(
        forge,
        owner,
        name,
        commitOid,
        definition.name,
        event,
        jobEntries,
        "pending",
        (jobName) =>
          requireApproval
            ? `Waiting for approval (${targetEnvironment ?? jobName})`
            : `Running ${definition.name} / ${jobName} (${event})`,
      );

      const updateFinalStatus = (completedRun: WorkflowRun): Effect.Effect<void> =>
        setWorkflowCommitStatuses(
          forge,
          owner,
          name,
          commitOid,
          definition.name,
          event,
          completedRun.jobs.length > 0 ? completedRun.jobs : jobEntries,
          undefined,
          (jobName) =>
            completedRun.status === "success"
              ? `${definition.name} / ${jobName} passed`
              : completedRun.status === "cancelled"
                ? `${definition.name} / ${jobName} cancelled`
                : `${definition.name} / ${jobName} failed`,
          `/${owner}/${name}/actions/runs/${completedRun.id}`,
        );

      const runResult = yield* actions
        .dispatch({
          owner,
          repo: name,
          workflow: workflowPath,
          yaml,
          event,
          ref,
          sha: commitOid,
          files,
          secrets,
          ...(targetEnvironment !== undefined ? { environment: targetEnvironment } : {}),
          requireApproval,
          onComplete: updateFinalStatus,
        })
        .pipe(
          Effect.map((run) => ({ ok: true as const, run })),
          Effect.catch((err) => Effect.succeed({ ok: false as const, error: err })),
        );

      if (!runResult.ok) {
        yield* setWorkflowCommitStatuses(
          forge,
          owner,
          name,
          commitOid,
          definition.name,
          event,
          jobEntries,
          "error",
          () => `Workflow dispatch failed: ${runResult.error._tag}`,
        );
        continue;
      }

      const { run } = runResult;
      if (run.status === "waiting_for_approval") {
        yield* setWorkflowCommitStatuses(
          forge,
          owner,
          name,
          commitOid,
          definition.name,
          event,
          run.jobs.length > 0 ? run.jobs : jobEntries,
          "pending",
          (jobName) => `Waiting for approval (${targetEnvironment ?? jobName})`,
          `/${owner}/${name}/actions/runs/${run.id}`,
        );
      } else {
        yield* updateFinalStatus(run);
      }

      runs.push(run);
    }

    return runs;
  });

/**
 * Discovers `.forge/workflows/*.yml` and `.forgejo/workflows/*.yml` at `commitOid`,
 * loads all repository text files into `ctx.files`, executes matching workflows via
 * `ActionsService`, and updates commit statuses (`pending` -> `success` | `failure`)
 * via `ForgeService`.
 */
export const discoverAndRunWorkflows = (
  owner: string,
  name: string,
  event: string,
  ref: string,
  commitOid: string,
): Effect.Effect<ReadonlyArray<WorkflowRun>, never, ActionsService | ForgeService> =>
  Effect.gen(function* () {
    const actions = yield* ActionsService;
    const forge = yield* ForgeService;
    return yield* discoverAndRunWorkflowsImpl(actions, forge, owner, name, event, ref, commitOid);
  });

/**
 * Builds a `GitEventDispatcherShape` directly from `ActionsServiceShape` and
 * `ForgeServiceShape`. Useful together with `makeMutableGitEventDispatcher()`
 * when breaking the `ForgeService <-> GitEventDispatcher` layer cycle.
 */
export const makeActionsGitEventDispatcher = (
  actions: ActionsServiceShape,
  forge: ForgeServiceShape,
): GitEventDispatcherShape => ({
  emit: (event: ForgeGitEvent) => {
    switch (event._tag) {
      case "Push":
        return Effect.gen(function* () {
          yield* discoverAndRunWorkflowsImpl(
            actions,
            forge,
            event.owner,
            event.name,
            "push",
            event.ref,
            event.commitOid,
          );
          // Pushes to an open PR head branch also trigger `on: pull_request` (pull_request_sync semantics)
          const openPrs = yield* forge
            .listPullRequests(event.owner, event.name, "open")
            .pipe(Effect.catch(() => Effect.succeed([] as const)));
          const pushedBranch = event.ref.replace(/^refs\/heads\//, "");
          const hasOpenPr = openPrs.some(
            (pr) => pr.headRef === pushedBranch || pr.headRef === event.ref,
          );
          if (hasOpenPr) {
            yield* discoverAndRunWorkflowsImpl(
              actions,
              forge,
              event.owner,
              event.name,
              "pull_request",
              event.ref,
              event.commitOid,
            );
          }
        });
      case "PullRequest":
        return discoverAndRunWorkflowsImpl(
          actions,
          forge,
          event.owner,
          event.name,
          "pull_request",
          event.headRef,
          event.commitOid,
        ).pipe(Effect.asVoid);
    }
  },
});

/**
 * `GitEventDispatcher` layer that automatically discovers and runs workflows on
 * `Push` and `PullRequest` events and updates commit statuses.
 */
export const ActionsGitEventDispatcherLive: Layer.Layer<
  GitEventDispatcher,
  never,
  ActionsService | ForgeService
> = Layer.effect(
  GitEventDispatcher,
  Effect.gen(function* () {
    const actions = yield* ActionsService;
    const forge = yield* ForgeService;
    return makeActionsGitEventDispatcher(actions, forge);
  }),
);

/**
 * Subscribes `ActionsService` + `ForgeService` to `GitEventBus` within the
 * current `Scope`. Automatically unsubscribes when the `Scope` closes.
 */
export const subscribeActionsToGitEventBus: Effect.Effect<
  void,
  never,
  GitEventBus | ActionsService | ForgeService | Scope.Scope
> = Effect.gen(function* () {
  const bus = yield* GitEventBus;
  const actions = yield* ActionsService;
  const forge = yield* ForgeService;
  const dispatcher = makeActionsGitEventDispatcher(actions, forge);
  yield* bus.subscribe((event) => dispatcher.emit(event));
});

/**
 * Scoped layer that wires `ActionsService` onto `GitEventBus` without requiring
 * mutable dispatcher references.
 */
export const ActionsGitEventBusSubscriptionLive: Layer.Layer<
  never,
  never,
  GitEventBus | ActionsService | ForgeService
> = Layer.effectDiscard(subscribeActionsToGitEventBus);
