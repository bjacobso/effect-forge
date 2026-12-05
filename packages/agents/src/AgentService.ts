import { ActionsService } from "@effect-forge/actions";
import {
  FactoryEventStore,
  type ForgeError,
  ForgeService,
  type ForgeServiceShape,
  nextId,
} from "@effect-forge/core";
import { Context, Effect, Layer, Option, Queue, Stream } from "effect";
import { type AgentRunnerDescriptor, AgentRunnerRegistry } from "./Registry.js";
import { AgentRunner, type AgentRunnerShape, defaultScriptedAgentRunner } from "./Runners.js";
import {
  type AgentError,
  type AgentEvent,
  AgentNotFoundError,
  type AgentSession,
  type AgentSessionStatus,
  AgentStorageError,
  AgentValidationError,
} from "./Schema.js";
import { AgentStore, makeInMemoryAgentStore } from "./Store.js";

const MAX_TEXT_FILE_BYTES = 512 * 1024;

const isLikelyBinary = (bytes: Uint8Array): boolean => {
  const len = Math.min(bytes.byteLength, 4096);
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const collectBranchFiles = (
  forge: ForgeServiceShape,
  owner: string,
  repo: string,
  ref: string,
): Effect.Effect<Readonly<Record<string, string>>> =>
  Effect.gen(function* () {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const files: Record<string, string> = {};

    const walk = (subpath?: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* forge
          .listTree(owner, repo, ref, subpath)
          .pipe(Effect.catch(() => Effect.succeed([] as const)));
        for (const entry of entries) {
          const fullPath = subpath ? `${subpath}/${entry.name}` : entry.name;
          if (entry.mode === "40000" || entry.mode === "040000") {
            yield* walk(fullPath);
          } else {
            const bytes = yield* forge
              .readFile(owner, repo, ref, fullPath)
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

const slugify = (input: string): string => {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return cleaned || "task";
};

export interface StartAgentSessionInput {
  readonly owner: string;
  readonly repo: string;
  readonly prompt: string;
  readonly branch?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly title?: string | undefined;
  readonly runner?: string | undefined;
  readonly model?: string | undefined;
  readonly autoOpenChange?: boolean | undefined;
  readonly actor: string;
}

export interface AgentSessionTurnOutput {
  readonly session: AgentSession;
  readonly events: ReadonlyArray<AgentEvent>;
}

export interface AgentServiceShape {
  readonly listRunners: () => Effect.Effect<ReadonlyArray<AgentRunnerDescriptor>>;
  readonly startSession: (
    input: StartAgentSessionInput,
  ) => Effect.Effect<AgentSessionTurnOutput, AgentError | ForgeError>;
  readonly sendMessage: (
    sessionId: string,
    prompt: string,
    actor: string,
  ) => Effect.Effect<AgentSessionTurnOutput, AgentError | ForgeError>;
  readonly cancelSession: (sessionId: string) => Effect.Effect<AgentSession, AgentError>;
  readonly getSession: (
    sessionId: string,
  ) => Effect.Effect<AgentSession, AgentNotFoundError | AgentStorageError>;
  readonly listSessions: (
    owner: string,
    repo: string,
  ) => Effect.Effect<ReadonlyArray<AgentSession>, AgentStorageError | ForgeError>;
  readonly getEvents: (
    sessionId: string,
    afterSeq?: number | undefined,
  ) => Effect.Effect<ReadonlyArray<AgentEvent>, AgentNotFoundError | AgentStorageError>;
  readonly streamEvents: (
    sessionId: string,
    afterSeq?: number | undefined,
  ) => Stream.Stream<AgentEvent, AgentNotFoundError | AgentStorageError>;
}

export class AgentService extends Context.Service<AgentService, AgentServiceShape>()(
  "@effect-forge/agents/AgentService",
) {}

/**
 * `AgentService` live layer. Requires `ForgeService` and optionally consumes
 * `AgentStore`, `AgentRunner`, `ActionsService`, and `FactoryEventStore` via
 * `Effect.serviceOption` (falling back to `makeInMemoryAgentStore` and
 * `defaultScriptedAgentRunner`).
 */
export const AgentServiceLive: Layer.Layer<AgentService, never, ForgeService> = Layer.effect(
  AgentService,
  Effect.gen(function* () {
    const forge = yield* ForgeService;
    const maybeStore = yield* Effect.serviceOption(AgentStore);
    const store = Option.isSome(maybeStore) ? maybeStore.value : yield* makeInMemoryAgentStore;
    const maybeRegistry = yield* Effect.serviceOption(AgentRunnerRegistry);
    const maybeRunner = yield* Effect.serviceOption(AgentRunner);
    const fallbackRunner = Option.isSome(maybeRunner)
      ? maybeRunner.value
      : defaultScriptedAgentRunner;
    const maybeActions = yield* Effect.serviceOption(ActionsService);
    const maybeEventStore = yield* Effect.serviceOption(FactoryEventStore);

    const resolveRunner = (
      requestedId?: string | undefined,
    ): Effect.Effect<
      { readonly id: string; readonly runner: AgentRunnerShape },
      AgentValidationError
    > => {
      if (Option.isSome(maybeRegistry)) {
        const reg = maybeRegistry.value;
        if (requestedId !== undefined && requestedId.trim() !== "") {
          const found = reg.getRunner(requestedId.trim());
          if (!found) {
            return Effect.fail(
              new AgentValidationError({ message: `Unknown agent runner: ${requestedId}` }),
            );
          }
          return Effect.succeed({ id: requestedId.trim(), runner: found });
        }
        const defaultFound = reg.getRunner(reg.defaultRunnerId) ?? fallbackRunner;
        return Effect.succeed({ id: reg.defaultRunnerId, runner: defaultFound });
      }
      if (
        requestedId !== undefined &&
        requestedId.trim() !== "" &&
        requestedId.trim() !== fallbackRunner.name
      ) {
        return Effect.fail(
          new AgentValidationError({ message: `Unknown agent runner: ${requestedId}` }),
        );
      }
      return Effect.succeed({ id: fallbackRunner.name, runner: fallbackRunner });
    };

    const emitFactoryAgentUpdated = (
      session: AgentSession,
      status: AgentSessionStatus,
    ): Effect.Effect<void> => {
      if (Option.isNone(maybeEventStore)) {
        return Effect.void;
      }
      return maybeEventStore.value
        .append({
          type: "agent.updated",
          repo: `${session.owner}/${session.repo}`,
          sessionId: session.id,
          branch: session.branch,
          status,
        })
        .pipe(Effect.ignore);
    };

    const resolveHeadSha = (
      owner: string,
      repo: string,
      branch: string,
    ): Effect.Effect<string | null> =>
      forge.listBranches(owner, repo).pipe(
        Effect.map((branches) => {
          const fullRef = branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
          const matched = branches.find((b) => b.name === fullRef || b.name === branch);
          return matched?.oid ?? null;
        }),
        Effect.catch(() => Effect.succeed(null)),
      );

    const executeTurn = (params: {
      readonly session: AgentSession;
      readonly runner: AgentRunnerShape;
      readonly prompt: string;
      readonly actor: string;
      readonly autoOpenChange?: boolean | undefined;
    }): Effect.Effect<AgentSessionTurnOutput, AgentError> =>
      Effect.gen(function* () {
        const runningSession =
          (yield* store.updateSession(params.session.id, { status: "running" })) ?? params.session;
        yield* store.appendEvent(runningSession.id, "status_changed", { status: "running" });
        yield* emitFactoryAgentUpdated(runningSession, "running");

        yield* store.appendEvent(runningSession.id, "user_message", {
          actor: params.actor,
          content: params.prompt,
        });

        const history = yield* store.listEvents(runningSession.id);
        const branchRef = runningSession.headSha
          ? runningSession.branch
          : runningSession.baseBranch;
        const files = yield* collectBranchFiles(
          forge,
          runningSession.owner,
          runningSession.repo,
          branchRef,
        );

        const turnOutcome = yield* params.runner
          .runTurn({
            session: runningSession,
            prompt: params.prompt,
            history,
            emit: (type, payload) =>
              store.appendEvent(runningSession.id, type, payload).pipe(Effect.orDie),
            forge,
            ...(Option.isSome(maybeActions) ? { actions: maybeActions.value } : {}),
            files,
            ...(params.autoOpenChange !== undefined
              ? { autoOpenChange: params.autoOpenChange }
              : {}),
            actor: params.actor,
          })
          .pipe(
            Effect.map((res) => ({ ok: true as const, res })),
            Effect.catch((err) => Effect.succeed({ ok: false as const, err })),
          );

        if (!turnOutcome.ok) {
          yield* store.appendEvent(runningSession.id, "error", {
            message: turnOutcome.err.message,
          });
          const failed =
            (yield* store.updateSession(runningSession.id, { status: "failed" })) ?? runningSession;
          yield* store.appendEvent(runningSession.id, "status_changed", { status: "failed" });
          yield* emitFactoryAgentUpdated(failed, "failed");
          const events = yield* store.listEvents(runningSession.id);
          return { session: failed, events };
        }

        const latestBeforeFinalize = yield* store.getSession(runningSession.id);
        if (latestBeforeFinalize?.status === "cancelled") {
          const events = yield* store.listEvents(runningSession.id);
          return { session: latestBeforeFinalize, events };
        }

        const resolvedSha =
          turnOutcome.res.headSha ??
          (yield* resolveHeadSha(runningSession.owner, runningSession.repo, runningSession.branch));

        const completed =
          (yield* store.updateSession(runningSession.id, {
            status: "completed",
            headSha: resolvedSha,
            ...(turnOutcome.res.changeNumber !== undefined
              ? { changeNumber: turnOutcome.res.changeNumber }
              : {}),
          })) ?? runningSession;

        yield* store.appendEvent(runningSession.id, "status_changed", { status: "completed" });
        yield* emitFactoryAgentUpdated(completed, "completed");
        const events = yield* store.listEvents(runningSession.id);
        return { session: completed, events };
      });

    return {
      listRunners: () =>
        Effect.sync(() => {
          if (Option.isSome(maybeRegistry)) {
            return maybeRegistry.value.listRunners();
          }
          return [
            {
              id: fallbackRunner.name,
              name: fallbackRunner.name,
              model: fallbackRunner.model ?? null,
            },
          ];
        }),

      startSession: (input) =>
        Effect.gen(function* () {
          const prompt = input.prompt.trim();
          if (prompt === "") {
            return yield* Effect.fail(
              new AgentValidationError({ message: "Prompt cannot be empty" }),
            );
          }

          const { id: resolvedRunnerId, runner: selectedRunner } = yield* resolveRunner(
            input.runner,
          );
          const repo = yield* forge.getRepo(input.owner, input.repo);
          const baseBranch = input.baseBranch?.trim() || repo.defaultBranch || "main";
          const shortId = (yield* nextId).slice(0, 8);
          const branch =
            input.branch?.trim() || `agent/${slugify(input.title ?? prompt)}-${shortId}`;
          const title = input.title?.trim() || prompt.slice(0, 80);
          const initialSha = yield* resolveHeadSha(input.owner, input.repo, branch);

          const session = yield* store.createSession({
            repoId: repo.id,
            owner: input.owner,
            repo: input.repo,
            branch,
            baseBranch,
            title,
            status: "idle",
            runner: resolvedRunnerId,
            model: input.model?.trim() || selectedRunner.model || null,
            headSha: initialSha,
            createdBy: input.actor,
          });

          return yield* executeTurn({
            session,
            runner: selectedRunner,
            prompt,
            actor: input.actor,
            ...(input.autoOpenChange !== undefined ? { autoOpenChange: input.autoOpenChange } : {}),
          });
        }),

      sendMessage: (sessionId, rawPrompt, actor) =>
        Effect.gen(function* () {
          const prompt = rawPrompt.trim();
          if (prompt === "") {
            return yield* Effect.fail(
              new AgentValidationError({ message: "Message prompt cannot be empty" }),
            );
          }
          const session = yield* store.getSession(sessionId);
          if (!session) {
            return yield* Effect.fail(
              new AgentNotFoundError({ entity: "AgentSession", key: sessionId }),
            );
          }
          if (session.status === "cancelled") {
            return yield* Effect.fail(
              new AgentValidationError({
                message: `AgentSession "${sessionId}" is cancelled and cannot accept new messages`,
              }),
            );
          }
          const resolved = yield* resolveRunner(session.runner).pipe(
            Effect.catch(() => Effect.succeed({ id: fallbackRunner.name, runner: fallbackRunner })),
          );
          return yield* executeTurn({ session, runner: resolved.runner, prompt, actor });
        }),

      cancelSession: (sessionId) =>
        Effect.gen(function* () {
          const existing = yield* store.getSession(sessionId);
          if (!existing) {
            return yield* Effect.fail(
              new AgentNotFoundError({ entity: "AgentSession", key: sessionId }),
            );
          }
          if (existing.status === "cancelled") {
            return existing;
          }
          const updated =
            (yield* store.updateSession(sessionId, { status: "cancelled" })) ?? existing;
          yield* store.appendEvent(sessionId, "status_changed", { status: "cancelled" });
          yield* emitFactoryAgentUpdated(updated, "cancelled");
          return updated;
        }),

      getSession: (sessionId) =>
        Effect.gen(function* () {
          const session = yield* store.getSession(sessionId);
          if (!session) {
            return yield* Effect.fail(
              new AgentNotFoundError({ entity: "AgentSession", key: sessionId }),
            );
          }
          return session;
        }),

      listSessions: (owner, repo) =>
        Effect.gen(function* () {
          const repoMeta = yield* forge.getRepo(owner, repo);
          return yield* store.listSessions(repoMeta.id);
        }),

      getEvents: (sessionId, afterSeq = 0) =>
        Effect.gen(function* () {
          const session = yield* store.getSession(sessionId);
          if (!session) {
            return yield* Effect.fail(
              new AgentNotFoundError({ entity: "AgentSession", key: sessionId }),
            );
          }
          return yield* store.listEvents(sessionId, afterSeq);
        }),

      streamEvents: (sessionId, afterSeq = 0) =>
        Stream.callback<AgentEvent, AgentNotFoundError | AgentStorageError>((queue) =>
          Effect.gen(function* () {
            const session = yield* store.getSession(sessionId);
            if (!session) {
              return yield* Effect.fail(
                new AgentNotFoundError({ entity: "AgentSession", key: sessionId }),
              );
            }
            const existing = yield* store.listEvents(sessionId, afterSeq);
            for (const ev of existing) {
              Queue.offerUnsafe(queue, ev);
            }
            if (
              session.status === "completed" ||
              session.status === "failed" ||
              session.status === "cancelled"
            ) {
              Queue.endUnsafe(queue);
              return;
            }
            yield* store.subscribe(sessionId, (ev) =>
              Effect.sync(() => {
                Queue.offerUnsafe(queue, ev);
                if (
                  ev.type === "status_changed" &&
                  (ev.payload["status"] === "completed" ||
                    ev.payload["status"] === "failed" ||
                    ev.payload["status"] === "cancelled")
                ) {
                  Queue.endUnsafe(queue);
                }
              }),
            );
          }),
        ),
    };
  }),
);
