import type { ForgeStorageError } from "@effect-forge/core";
import { Effect, Option } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  ACTIVITY_JSON_CONTENT_TYPE,
  type ActivityPayload,
  buildOutboxCollection,
  buildPersonActor,
  buildRepositoryActor,
  buildWebFingerResponse,
  FederationStore,
  JRD_CONTENT_TYPE,
  makeInMemoryFederationStore,
  type StoredActivity,
  type SupportedActivityType,
} from "./ActivityPub.js";

const SUPPORTED_ACTIVITIES: ReadonlySet<string> = new Set<SupportedActivityType>([
  "Follow",
  "Like",
  "Create",
  "Offer",
]);

const requestOrigin = (req: HttpServerRequest.HttpServerRequest): string => {
  const host = req.headers["host"] ?? "localhost";
  const proto = req.headers["x-forwarded-proto"] ?? "http";
  try {
    return new URL(req.url, `${proto}://${host}`).origin;
  } catch {
    return `${proto}://${host}`;
  }
};

const queryParam = (req: HttpServerRequest.HttpServerRequest, key: string): string | undefined => {
  const url = new URL(req.url, "http://localhost");
  return url.searchParams.get(key) ?? undefined;
};

const readJsonBody = <T>(req: HttpServerRequest.HttpServerRequest): Effect.Effect<T | undefined> =>
  req.json.pipe(
    Effect.map((v) => (typeof v === "object" && v !== null ? (v as T) : undefined)),
    Effect.catch(() => Effect.succeed(undefined)),
  );

const storageErrorResponse = (err: ForgeStorageError): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe({ error: err._tag, message: err.message }, { status: 500 });

const extractObjectId = (obj: unknown): string | undefined => {
  if (typeof obj === "string") return obj;
  if (typeof obj === "object" && obj !== null && "id" in obj) {
    const id = (obj as { readonly id?: unknown }).id;
    return typeof id === "string" ? id : undefined;
  }
  return undefined;
};

const extractUsernameFromActorUrl = (actorUrl: string): string | undefined => {
  const match = /\/federation\/actors\/([^/?#]+)/.exec(actorUrl);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
};

/**
 * Registers ForgeFed / ActivityPub federation routes onto an Effect `HttpRouter`:
 * - `GET /.well-known/webfinger?resource=acct:...`
 * - `GET /federation/actors/:username`
 * - `GET /federation/repos/:owner/:repo`
 * - `POST /federation/inbox` (`Follow`, `Like`, `Create`, `Offer`)
 * - `GET /federation/actors/:username/outbox`
 */
export const FederationRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const maybeStore = yield* Effect.serviceOption(FederationStore);
    const store = Option.isSome(maybeStore) ? maybeStore.value : makeInMemoryFederationStore();

    // WebFinger discovery (GET /.well-known/webfinger?resource=acct:user@host)
    yield* router.add("GET", "/.well-known/webfinger", (req) => {
      const resource = queryParam(req, "resource");
      if (!resource || !resource.startsWith("acct:")) {
        return Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: "bad_request", message: "Missing or invalid acct: resource parameter" },
            { status: 400 },
          ),
        );
      }

      const account = resource.slice("acct:".length);
      const atIdx = account.indexOf("@");
      if (atIdx <= 0 || atIdx === account.length - 1) {
        return Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: "bad_request", message: "WebFinger resource must be acct:username@domain" },
            { status: 400 },
          ),
        );
      }

      const username = account.slice(0, atIdx);
      const host = account.slice(atIdx + 1);
      const origin = requestOrigin(req);
      const doc = buildWebFingerResponse(username, host, origin);

      return Effect.succeed(
        HttpServerResponse.jsonUnsafe(doc, {
          status: 200,
          contentType: JRD_CONTENT_TYPE,
        }),
      );
    });

    // Person Actor document (GET /federation/actors/:username)
    yield* router.add("GET", "/federation/actors/:username", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const username = decodeURIComponent(params.username ?? "");
        const origin = requestOrigin(req);
        const publicKeyPem = yield* store.getActorPublicKey(username);
        const actor = buildPersonActor(username, origin, { publicKeyPem });
        return HttpServerResponse.jsonUnsafe(actor, {
          status: 200,
          contentType: ACTIVITY_JSON_CONTENT_TYPE,
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Repository Actor document (GET /federation/repos/:owner/:repo)
    yield* router.add("GET", "/federation/repos/:owner/:repo", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const owner = decodeURIComponent(params.owner ?? "");
        const repo = decodeURIComponent(params.repo ?? "");
        const origin = requestOrigin(req);
        const doc = buildRepositoryActor(owner, repo, origin);
        return HttpServerResponse.jsonUnsafe(doc, {
          status: 200,
          contentType: ACTIVITY_JSON_CONTENT_TYPE,
        });
      }),
    );

    // Shared Inbox (POST /federation/inbox)
    yield* router.add("POST", "/federation/inbox", (req) =>
      Effect.gen(function* () {
        const payload = yield* readJsonBody<ActivityPayload>(req);
        if (!payload || typeof payload.type !== "string" || typeof payload.actor !== "string") {
          return HttpServerResponse.jsonUnsafe(
            { error: "bad_request", message: "Activity must include string type and actor" },
            { status: 400 },
          );
        }

        if (!SUPPORTED_ACTIVITIES.has(payload.type)) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "unsupported_activity",
              message: `Unsupported activity type: ${payload.type}`,
            },
            { status: 400 },
          );
        }

        const activityType = payload.type as SupportedActivityType;
        const activityId = payload.id ?? `urn:uuid:${globalThis.crypto.randomUUID()}`;
        const receivedAt = new Date().toISOString();

        const stored: StoredActivity = {
          id: activityId,
          type: activityType,
          actor: payload.actor,
          object: payload.object,
          ...(payload.target !== undefined ? { target: payload.target } : {}),
          receivedAt,
          raw: payload,
        };

        switch (activityType) {
          case "Follow": {
            const target = extractObjectId(payload.object);
            if (!target) {
              return HttpServerResponse.jsonUnsafe(
                { error: "bad_request", message: "Follow activity requires an object target" },
                { status: 400 },
              );
            }
            yield* store.addFollower(target, payload.actor);
            break;
          }
          case "Like": {
            const repoTarget = extractObjectId(payload.object);
            if (!repoTarget) {
              return HttpServerResponse.jsonUnsafe(
                { error: "bad_request", message: "Like activity requires an object target" },
                { status: 400 },
              );
            }
            yield* store.addStar(repoTarget, payload.actor);
            break;
          }
          case "Create": {
            if (payload.object === undefined || payload.object === null) {
              return HttpServerResponse.jsonUnsafe(
                {
                  error: "bad_request",
                  message: "Create activity requires an object (Note/Ticket)",
                },
                { status: 400 },
              );
            }
            const username = extractUsernameFromActorUrl(payload.actor);
            if (username) {
              yield* store.addOutboxActivity(username, payload);
            }
            break;
          }
          case "Offer": {
            if (payload.object === undefined || payload.object === null) {
              return HttpServerResponse.jsonUnsafe(
                {
                  error: "bad_request",
                  message: "Offer activity requires a PullRequest/Patch object",
                },
                { status: 400 },
              );
            }
            const username = extractUsernameFromActorUrl(payload.actor);
            if (username) {
              yield* store.addOutboxActivity(username, payload);
            }
            break;
          }
        }

        yield* store.recordInboxActivity(stored);

        return HttpServerResponse.jsonUnsafe(
          {
            status: "accepted",
            id: activityId,
            type: activityType,
          },
          { status: 202, contentType: ACTIVITY_JSON_CONTENT_TYPE },
        );
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Actor Outbox (GET /federation/actors/:username/outbox)
    yield* router.add("GET", "/federation/actors/:username/outbox", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const username = decodeURIComponent(params.username ?? "");
        const origin = requestOrigin(req);
        const items = yield* store.listOutboxActivities(username);
        const collection = buildOutboxCollection(username, origin, items);
        return HttpServerResponse.jsonUnsafe(collection, {
          status: 200,
          contentType: ACTIVITY_JSON_CONTENT_TYPE,
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );
  }),
);
