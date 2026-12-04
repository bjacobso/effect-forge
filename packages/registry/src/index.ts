import { BlobStore } from "@effect-forge/core";
import { Effect, Option } from "effect";
import { HttpRouter } from "effect/http";
import {
  makeInMemoryPackageIndexStore,
  PackageIndexStore,
  registerNpmRoutes,
} from "./NpmRegistry.js";
import { registerOciRoutes } from "./OciRegistry.js";

export * from "./NpmRegistry.js";
export * from "./OciRegistry.js";

/**
 * Registers npm package registry routes and OCI Distribution v2 container registry routes
 * onto an Effect `HttpRouter`. Backed by `BlobStore` and an optional `PackageIndexStore`
 * (falling back to an in-memory index store when not provided).
 */
export const RegistryRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const blobs = yield* BlobStore;
    const maybeIndex = yield* Effect.serviceOption(PackageIndexStore);
    const indexStore = Option.isSome(maybeIndex)
      ? maybeIndex.value
      : makeInMemoryPackageIndexStore();

    yield* registerNpmRoutes(router, blobs, indexStore);
    yield* registerOciRoutes(router, blobs);
  }),
);
