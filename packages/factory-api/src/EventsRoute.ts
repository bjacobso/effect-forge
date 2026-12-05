import { type AgentEvent, AgentService } from "@effect-forge/agents";
import {
  type Actor,
  AuthService,
  type AuthServiceShape,
  ForgeService,
  resolveDelegatedActor,
  type SequencedFactoryEvent,
} from "@effect-forge/core";
import { Effect, Option, Queue, Stream } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

const textEncoder = new TextEncoder();

export const formatSseEvent = (entry: SequencedFactoryEvent): string =>
  `id: ${entry.seq}\nevent: ${entry.event.type}\ndata: ${JSON.stringify(entry.event)}\n\n`;

export const formatAgentSseEvent = (entry: AgentEvent): string =>
  `id: ${entry.seq}\nevent: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`;

const parseLastEventId = (req: HttpServerRequest.HttpServerRequest): number => {
  const url = new URL(req.url, "http://localhost");
  const raw = req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? "0";
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
};

const authenticateSseRequest = (
  req: HttpServerRequest.HttpServerRequest,
  auth: AuthServiceShape | undefined,
): Effect.Effect<
  | { readonly ok: true; readonly actor: Actor }
  | { readonly ok: false; readonly status: number; readonly message: string }
> => {
  const onBehalfOf = req.headers["x-forge-on-behalf-of"]?.trim() || undefined;
  if (!auth) {
    return Effect.succeed({
      ok: true as const,
      actor: {
        login: onBehalfOf ?? "system",
        isAdmin: onBehalfOf === undefined,
        isService: onBehalfOf === undefined,
      },
    });
  }
  const authHeader = req.headers["authorization"];
  if (!authHeader) {
    return Effect.succeed({
      ok: false as const,
      status: 401,
      message: "Missing Authorization header",
    });
  }
  return auth.authenticateActor(authHeader).pipe(
    Effect.flatMap((caller) => resolveDelegatedActor(caller, onBehalfOf)),
    Effect.map((actor) => ({ ok: true as const, actor })),
    Effect.catch((err) =>
      Effect.succeed({
        ok: false as const,
        status: err._tag === "ForgeForbiddenError" ? 403 : 401,
        message: "message" in err ? err.message : "Unauthorized",
      }),
    ),
  );
};

/**
 * Mounts resumable SSE streams:
 * - `GET /api/factory/v1/events` (factory-wide events with `Last-Event-ID` resume)
 * - `GET /api/factory/v1/repos/:owner/:repo/agents/:id/stream` (per-session agent events with `Last-Event-ID` resume)
 */
export const FactoryEventsRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const forge = yield* ForgeService;
    const maybeAuth = yield* Effect.serviceOption(AuthService);
    const auth = Option.isSome(maybeAuth) ? maybeAuth.value : undefined;
    const maybeAgents = yield* Effect.serviceOption(AgentService);
    const agents = Option.isSome(maybeAgents) ? maybeAgents.value : undefined;

    yield* router.add("GET", "/api/factory/v1/events", (req) =>
      Effect.gen(function* () {
        const authResult = yield* authenticateSseRequest(req, auth);
        if (!authResult.ok) {
          return HttpServerResponse.jsonUnsafe(
            { message: authResult.message },
            { status: authResult.status },
          );
        }

        const lastSeq = parseLastEventId(req);
        const url = new URL(req.url, "http://localhost");
        const follow = url.searchParams.get("follow") === "true";

        const backlog = yield* forge
          .listFactoryEventsSince(lastSeq)
          .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<SequencedFactoryEvent>)));

        if (!follow) {
          const body = backlog.map(formatSseEvent).join("");
          return HttpServerResponse.text(body, {
            status: 200,
            contentType: "text/event-stream; charset=utf-8",
            headers: {
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }

        let highestSeq = backlog[backlog.length - 1]?.seq ?? lastSeq;
        const stream = Stream.callback<Uint8Array>((queue) =>
          Effect.gen(function* () {
            for (const item of backlog) {
              yield* Queue.offer(queue, textEncoder.encode(formatSseEvent(item)));
            }
            yield* forge.subscribeFactoryEvents((entry) =>
              Effect.gen(function* () {
                if (entry.seq > highestSeq) {
                  highestSeq = entry.seq;
                  yield* Queue.offer(queue, textEncoder.encode(formatSseEvent(entry)));
                }
              }),
            );
          }),
        );

        return HttpServerResponse.stream(stream, {
          status: 200,
          contentType: "text/event-stream; charset=utf-8",
          headers: {
            "cache-control": "no-cache",
            connection: "keep-alive",
          },
        });
      }),
    );

    yield* router.add("GET", "/api/factory/v1/repos/:owner/:repo/agents/:id/stream", (req) =>
      Effect.gen(function* () {
        const authResult = yield* authenticateSseRequest(req, auth);
        if (!authResult.ok) {
          return HttpServerResponse.jsonUnsafe(
            { message: authResult.message },
            { status: authResult.status },
          );
        }

        const params = yield* HttpRouter.params;
        const owner = params.owner ?? "";
        const repo = params.repo ?? "";
        const id = params.id ?? "";

        if (!authResult.actor.isAdmin) {
          const allowed = yield* forge
            .checkRepoAccess(owner, repo, authResult.actor.login, "read")
            .pipe(Effect.catch(() => Effect.succeed(false)));
          if (!allowed) {
            return HttpServerResponse.jsonUnsafe(
              { message: `User '${authResult.actor.login}' lacks read access to ${owner}/${repo}` },
              { status: 403 },
            );
          }
        }

        if (!agents) {
          return HttpServerResponse.jsonUnsafe(
            { message: "AgentService is not configured" },
            { status: 404 },
          );
        }

        const sessionResult = yield* agents.getSession(id).pipe(
          Effect.map((session) => ({ ok: true as const, session })),
          Effect.catch((err) =>
            Effect.succeed({
              ok: false as const,
              status: err._tag === "AgentNotFoundError" ? 404 : 500,
              message:
                err._tag === "AgentNotFoundError"
                  ? `${err.entity} not found: ${err.key}`
                  : err.message,
            }),
          ),
        );
        if (!sessionResult.ok) {
          return HttpServerResponse.jsonUnsafe(
            { message: sessionResult.message },
            { status: sessionResult.status },
          );
        }
        if (sessionResult.session.owner !== owner || sessionResult.session.repo !== repo) {
          return HttpServerResponse.jsonUnsafe(
            { message: `Agent session ${id} not found in ${owner}/${repo}` },
            { status: 404 },
          );
        }

        const lastSeq = parseLastEventId(req);
        const url = new URL(req.url, "http://localhost");
        const follow = url.searchParams.get("follow") === "true";

        if (!follow) {
          const events = yield* agents
            .getEvents(id, lastSeq)
            .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<AgentEvent>)));
          const body = events.map(formatAgentSseEvent).join("");
          return HttpServerResponse.text(body, {
            status: 200,
            contentType: "text/event-stream; charset=utf-8",
            headers: {
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }

        const stream = agents.streamEvents(id, lastSeq).pipe(
          Stream.map((entry) => textEncoder.encode(formatAgentSseEvent(entry))),
          Stream.catch(() => Stream.empty),
        );

        return HttpServerResponse.stream(stream, {
          status: 200,
          contentType: "text/event-stream; charset=utf-8",
          headers: {
            "cache-control": "no-cache",
            connection: "keep-alive",
          },
        });
      }),
    );
  }),
);
