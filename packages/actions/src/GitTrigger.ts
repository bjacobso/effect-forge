import {
  type ForgeGitEvent,
  ForgeService,
  type ForgeServiceShape,
  GitEventDispatcher,
  type GitEventDispatcherShape,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { ActionsService, type ActionsServiceShape, type WorkflowRun } from "./Engine.js";
import { matchesWorkflowTrigger, parseWorkflowYaml } from "./Parser.js";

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

      const statusContext = `actions/${definition.name}`;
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

      yield* forge
        .setCommitStatus(owner, name, commitOid, {
          context: statusContext,
          state: "pending",
          description: requireApproval
            ? `Waiting for approval (${targetEnvironment ?? definition.name})`
            : `Running ${definition.name} (${event})`,
        })
        .pipe(Effect.ignore);

      const updateFinalStatus = (completedRun: WorkflowRun): Effect.Effect<void> => {
        const finalState =
          completedRun.status === "success"
            ? "success"
            : completedRun.status === "cancelled"
              ? "error"
              : "failure";
        return forge
          .setCommitStatus(owner, name, commitOid, {
            context: statusContext,
            state: finalState,
            description:
              finalState === "success"
                ? `${definition.name} passed`
                : completedRun.status === "cancelled"
                  ? `${definition.name} cancelled`
                  : `${definition.name} failed`,
            targetUrl: `/${owner}/${name}/actions/runs/${completedRun.id}`,
          })
          .pipe(Effect.ignore);
      };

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
        yield* forge
          .setCommitStatus(owner, name, commitOid, {
            context: statusContext,
            state: "error",
            description: `Workflow dispatch failed: ${runResult.error._tag}`,
          })
          .pipe(Effect.ignore);
        continue;
      }

      const { run } = runResult;
      if (run.status === "waiting_for_approval") {
        yield* forge
          .setCommitStatus(owner, name, commitOid, {
            context: statusContext,
            state: "pending",
            description: `Waiting for approval (${targetEnvironment ?? definition.name})`,
            targetUrl: `/${owner}/${name}/actions/runs/${run.id}`,
          })
          .pipe(Effect.ignore);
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
        return discoverAndRunWorkflowsImpl(
          actions,
          forge,
          event.owner,
          event.name,
          "push",
          event.ref,
          event.commitOid,
        ).pipe(Effect.asVoid);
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
