import {
  AuthService,
  ForgeService,
  resolveDelegatedActor,
  type SequencedFactoryEvent,
} from "@effect-forge/core";
import { Effect, Option, Queue, Stream } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

const textEncoder = new TextEncoder();

export const formatSseEvent = (entry: SequencedFactoryEvent): string =>
  `id: ${entry.seq}\nevent: ${entry.event.type}\ndata: ${JSON.stringify(entry.event)}\n\n`;

const parseLastEventId = (req: HttpServerRequest.HttpServerRequest): number => {
  const url = new URL(req.url, "http://localhost");
  const raw = req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? "0";
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
};

/**
 * Mounts `GET /api/factory/v1/events` SSE stream backed by `ForgeService.listFactoryEventsSince`
 * and `ForgeService.subscribeFactoryEvents`, with `Last-Event-ID` resume support.
 */
export const FactoryEventsRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const forge = yield* ForgeService;
    const maybeAuth = yield* Effect.serviceOption(AuthService);
    const auth = Option.isSome(maybeAuth) ? maybeAuth.value : undefined;

    yield* router.add("GET", "/api/factory/v1/events", (req) =>
      Effect.gen(function* () {
        if (auth) {
          const authHeader = req.headers["authorization"];
          if (!authHeader) {
            return HttpServerResponse.jsonUnsafe(
              { message: "Missing Authorization header" },
              { status: 401 },
            );
          }
          const authResult = yield* auth.authenticateActor(authHeader).pipe(
            Effect.flatMap((caller) =>
              resolveDelegatedActor(
                caller,
                req.headers["x-forge-on-behalf-of"]?.trim() || undefined,
              ),
            ),
            Effect.map(() => ({ ok: true as const })),
            Effect.catch((err) =>
              Effect.succeed({
                ok: false as const,
                status: err._tag === "ForgeForbiddenError" ? 403 : 401,
                message: "message" in err ? err.message : "Unauthorized",
              }),
            ),
          );
          if (!authResult.ok) {
            return HttpServerResponse.jsonUnsafe(
              { message: authResult.message },
              { status: authResult.status },
            );
          }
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
  }),
);
