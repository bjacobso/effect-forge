import { nextId, nowIso } from "@effect-forge/core";
import { Context, Effect, Layer, Ref, type Scope } from "effect";
import {
  type AgentEvent,
  type AgentEventType,
  type AgentSession,
  type AgentSessionStatus,
  AgentStorageError,
} from "./Schema.js";

export interface CreateAgentSessionInput {
  readonly id?: string | undefined;
  readonly repoId: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly status?: AgentSessionStatus | undefined;
  readonly runner: string;
  readonly model?: string | null | undefined;
  readonly changeNumber?: number | null | undefined;
  readonly headSha?: string | null | undefined;
  readonly createdBy: string;
}

export interface UpdateAgentSessionPatch {
  readonly title?: string | undefined;
  readonly status?: AgentSessionStatus | undefined;
  readonly runner?: string | undefined;
  readonly model?: string | null | undefined;
  readonly changeNumber?: number | null | undefined;
  readonly headSha?: string | null | undefined;
}

export type AgentEventHandler = (event: AgentEvent) => Effect.Effect<void>;

export interface AgentStoreShape {
  readonly createSession: (
    input: CreateAgentSessionInput,
  ) => Effect.Effect<AgentSession, AgentStorageError>;
  readonly updateSession: (
    sessionId: string,
    patch: UpdateAgentSessionPatch,
  ) => Effect.Effect<AgentSession | undefined, AgentStorageError>;
  readonly getSession: (
    sessionId: string,
  ) => Effect.Effect<AgentSession | undefined, AgentStorageError>;
  readonly listSessions: (
    repoId: string,
  ) => Effect.Effect<ReadonlyArray<AgentSession>, AgentStorageError>;
  readonly appendEvent: (
    sessionId: string,
    type: AgentEventType,
    payload: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<AgentEvent, AgentStorageError>;
  readonly listEvents: (
    sessionId: string,
    afterSeq?: number | undefined,
  ) => Effect.Effect<ReadonlyArray<AgentEvent>, AgentStorageError>;
  readonly subscribe: (
    sessionId: string,
    handler: AgentEventHandler,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class AgentStore extends Context.Service<AgentStore, AgentStoreShape>()(
  "@effect-forge/agents/AgentStore",
) {}

export const makeInMemoryAgentStore: Effect.Effect<AgentStoreShape> = Effect.gen(function* () {
  const sessionsRef = yield* Ref.make(new Map<string, AgentSession>());
  const eventsRef = yield* Ref.make(new Map<string, Array<AgentEvent>>());
  const seqRef = yield* Ref.make(0);
  const subscribersRef = yield* Ref.make(new Map<string, Set<AgentEventHandler>>());

  return {
    createSession: (input) =>
      Effect.gen(function* () {
        const now = yield* nowIso;
        const id = input.id ?? `agent-${(yield* nextId).slice(0, 12)}`;
        const session: AgentSession = {
          id,
          repoId: input.repoId,
          owner: input.owner,
          repo: input.repo,
          branch: input.branch,
          baseBranch: input.baseBranch,
          title: input.title,
          status: input.status ?? "idle",
          runner: input.runner,
          model: input.model ?? null,
          changeNumber: input.changeNumber ?? null,
          headSha: input.headSha ?? null,
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now,
        };
        yield* Ref.update(sessionsRef, (map) => {
          const next = new Map(map);
          next.set(session.id, session);
          return next;
        });
        return session;
      }),

    updateSession: (sessionId, patch) =>
      Effect.gen(function* () {
        const current = (yield* Ref.get(sessionsRef)).get(sessionId);
        if (!current) {
          return undefined;
        }
        const now = yield* nowIso;
        const updated: AgentSession = {
          ...current,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.runner !== undefined ? { runner: patch.runner } : {}),
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.changeNumber !== undefined ? { changeNumber: patch.changeNumber } : {}),
          ...(patch.headSha !== undefined ? { headSha: patch.headSha } : {}),
          updatedAt: now,
        };
        yield* Ref.update(sessionsRef, (map) => {
          const next = new Map(map);
          next.set(sessionId, updated);
          return next;
        });
        return updated;
      }),

    getSession: (sessionId) => Ref.get(sessionsRef).pipe(Effect.map((map) => map.get(sessionId))),

    listSessions: (repoId) =>
      Ref.get(sessionsRef).pipe(
        Effect.map((map) => {
          const list: Array<AgentSession> = [];
          for (const session of map.values()) {
            if (session.repoId === repoId || `${session.owner}/${session.repo}` === repoId) {
              list.push(session);
            }
          }
          return list;
        }),
      ),

    appendEvent: (sessionId, type, payload) =>
      Effect.gen(function* () {
        const seq = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
        const createdAt = yield* nowIso;
        const event: AgentEvent = {
          seq,
          sessionId,
          type,
          payload: { ...payload },
          createdAt,
        };
        yield* Ref.update(eventsRef, (map) => {
          const next = new Map(map);
          const list = [...(next.get(sessionId) ?? []), event];
          next.set(sessionId, list);
          return next;
        });
        const subs = (yield* Ref.get(subscribersRef)).get(sessionId);
        if (subs) {
          for (const handler of subs) {
            yield* handler(event).pipe(Effect.ignore);
          }
        }
        return event;
      }),

    listEvents: (sessionId, afterSeq = 0) =>
      Ref.get(eventsRef).pipe(
        Effect.map((map) => (map.get(sessionId) ?? []).filter((e) => e.seq > afterSeq)),
      ),

    subscribe: (sessionId, handler) =>
      Effect.gen(function* () {
        yield* Ref.update(subscribersRef, (map) => {
          const next = new Map(map);
          const set = new Set(next.get(sessionId) ?? []);
          set.add(handler);
          next.set(sessionId, set);
          return next;
        });
        yield* Effect.addFinalizer(() =>
          Ref.update(subscribersRef, (map) => {
            const next = new Map(map);
            const set = new Set(next.get(sessionId) ?? []);
            set.delete(handler);
            if (set.size === 0) {
              next.delete(sessionId);
            } else {
              next.set(sessionId, set);
            }
            return next;
          }),
        );
      }),
  };
});

export const InMemoryAgentStoreLive: Layer.Layer<AgentStore> = Layer.effect(
  AgentStore,
  makeInMemoryAgentStore,
);

export { AgentStorageError };
