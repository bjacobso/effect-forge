import type { ForgeService } from "@effect-forge/core";
import { FileSystem, Layer, Path } from "effect";
import { Etag, HttpPlatform, HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { FactoryHttpApi } from "./Api.js";
import { FactoryEventsRoutesLive } from "./EventsRoute.js";
import { FactoryApiHandlersLive } from "./Handlers.js";

export * from "./Api.js";
export * from "./EventsRoute.js";
export * from "./Handlers.js";

const RuntimePlatformLive = Layer.mergeAll(
  Etag.layerWeak,
  FileSystem.layerNoop({}),
  Path.layer,
  HttpPlatform.layer.pipe(Layer.provide(Layer.mergeAll(Etag.layerWeak, FileSystem.layerNoop({})))),
);

/**
 * Registers the typed `/api/factory/v1` Effect `HttpApi` endpoints AND the resumable
 * `GET /api/factory/v1/events` SSE stream onto an Effect `HttpRouter`.
 * Self-provides `HttpPlatform`/`Etag`/`FileSystem`/`Path` so callers only need
 * `ForgeService` (plus optional `AuthService`, `ActionsService`, `GitBackend`, `MetadataStore`).
 */
export const FactoryApiRoutesLive = Layer.merge(
  HttpApiBuilder.layer(FactoryHttpApi).pipe(
    Layer.provide(FactoryApiHandlersLive),
    Layer.provide(RuntimePlatformLive),
  ),
  FactoryEventsRoutesLive,
);

/**
 * Convenience helper to turn `FactoryApiRoutesLive` + a `ForgeService` layer
 * into a standard Web `Request => Promise<Response>` handler.
 */
export const makeFactoryApiWebHandler = <E>(layer: Layer.Layer<ForgeService, E>) =>
  HttpRouter.toWebHandler(FactoryApiRoutesLive.pipe(Layer.provide(layer)));
