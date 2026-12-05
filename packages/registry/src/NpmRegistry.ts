import { type BlobStoreShape, type ForgeStorageError, nowIso } from "@effect-forge/core";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

export interface NpmAttachment {
  readonly content_type?: string | undefined;
  readonly data?: string | undefined;
  readonly length?: number | undefined;
}

export interface NpmDist {
  readonly tarball: string;
  readonly shasum: string;
  readonly integrity: string;
}

export interface NpmVersionDocument {
  readonly name: string;
  readonly version: string;
  readonly description?: string | undefined;
  readonly dist?: NpmDist | undefined;
  readonly [key: string]: unknown;
}

export interface NpmPackument {
  readonly _id: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly "dist-tags": Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, NpmVersionDocument>>;
  readonly time: Readonly<Record<string, string>>;
}

export interface NpmPublishPayload {
  readonly _id?: string | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly "dist-tags"?: Readonly<Record<string, string>> | undefined;
  readonly versions?: Readonly<Record<string, NpmVersionDocument>> | undefined;
  readonly _attachments?: Readonly<Record<string, NpmAttachment>> | undefined;
}

export interface PackageIndexStoreShape {
  readonly getPackument: (
    owner: string,
    pkgName: string,
  ) => Effect.Effect<NpmPackument | undefined, ForgeStorageError>;
  readonly putPackument: (
    owner: string,
    pkgName: string,
    packument: NpmPackument,
  ) => Effect.Effect<void, ForgeStorageError>;
  readonly listPackages: (owner: string) => Effect.Effect<ReadonlyArray<string>, ForgeStorageError>;
}

export class PackageIndexStore extends Context.Service<PackageIndexStore, PackageIndexStoreShape>()(
  "@effect-forge/registry/PackageIndexStore",
) {}

export const makeInMemoryPackageIndexStore = (): PackageIndexStoreShape => {
  const store = new Map<string, NpmPackument>();
  const keyFor = (owner: string, pkgName: string) => `${owner}/${pkgName}`;

  return {
    getPackument: (owner, pkgName) => Effect.sync(() => store.get(keyFor(owner, pkgName))),
    putPackument: (owner, pkgName, packument) =>
      Effect.sync(() => {
        store.set(keyFor(owner, pkgName), packument);
      }),
    listPackages: (owner) =>
      Effect.sync(() => {
        const prefix = `${owner}/`;
        const names: Array<string> = [];
        for (const key of store.keys()) {
          if (key.startsWith(prefix)) {
            names.push(key.slice(prefix.length));
          }
        }
        return names.sort();
      }),
  };
};

export const InMemoryPackageIndexStoreLive = Layer.sync(
  PackageIndexStore,
  makeInMemoryPackageIndexStore,
);

const decodeBase64 = (input: string): Uint8Array => {
  const binary = globalThis.atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return globalThis.btoa(binary);
};

const toHex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
};

const computeHashes = (
  bytes: Uint8Array,
): Effect.Effect<{ readonly shasum: string; readonly integrity: string }> =>
  Effect.promise(async () => {
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);
    const [sha1Buf, sha256Buf] = await Promise.all([
      globalThis.crypto.subtle.digest("SHA-1", owned),
      globalThis.crypto.subtle.digest("SHA-256", owned),
    ]);
    return {
      shasum: toHex(new Uint8Array(sha1Buf)),
      integrity: `sha256-${encodeBase64(new Uint8Array(sha256Buf))}`,
    };
  });

const requestOrigin = (req: HttpServerRequest.HttpServerRequest): string => {
  const host = req.headers["host"] ?? "localhost";
  const proto = req.headers["x-forwarded-proto"] ?? "http";
  try {
    return new URL(req.url, `${proto}://${host}`).origin;
  } catch {
    return `${proto}://${host}`;
  }
};

const readJsonBody = <T>(req: HttpServerRequest.HttpServerRequest): Effect.Effect<T | undefined> =>
  req.json.pipe(
    Effect.map((v) => (typeof v === "object" && v !== null ? (v as T) : undefined)),
    Effect.catch(() => Effect.succeed(undefined)),
  );

const npmBlobKey = (owner: string, pkgName: string, filename: string): string =>
  `npm/${owner}/${pkgName}/${filename}`;

const storageErrorResponse = (err: ForgeStorageError): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe({ error: err._tag, message: err.message }, { status: 500 });

export const registerNpmRoutes = (
  router: HttpRouter.HttpRouter,
  blobs: BlobStoreShape,
  indexStore: PackageIndexStoreShape,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    // Publish package (PUT /api/packages/:owner/npm/:pkg)
    yield* router.add("PUT", "/api/packages/:owner/npm/:pkg", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const owner = decodeURIComponent(params.owner ?? "");
        const pkgName = decodeURIComponent(params.pkg ?? "");
        if (!owner || !pkgName) {
          return HttpServerResponse.jsonUnsafe(
            { error: "bad_request", message: "Missing owner or package name" },
            { status: 400 },
          );
        }

        const payload = yield* readJsonBody<NpmPublishPayload>(req);
        if (!payload || !payload.versions || Object.keys(payload.versions).length === 0) {
          return HttpServerResponse.jsonUnsafe(
            { error: "bad_request", message: "Publish payload must include versions" },
            { status: 400 },
          );
        }

        const existing = yield* indexStore.getPackument(owner, pkgName);
        const now = yield* nowIso;
        const origin = requestOrigin(req);

        // Reject duplicate version publish
        for (const versionKey of Object.keys(payload.versions)) {
          if (existing?.versions[versionKey] !== undefined) {
            return HttpServerResponse.jsonUnsafe(
              { error: "conflict", message: `Version ${versionKey} already exists` },
              { status: 409 },
            );
          }
        }

        // Store attachments in BlobStore and compute integrity hashes
        const attachmentHashes = new Map<
          string,
          { readonly shasum: string; readonly integrity: string }
        >();
        const attachments = payload._attachments ?? {};
        for (const [filename, attachment] of Object.entries(attachments)) {
          if (typeof attachment.data !== "string") continue;
          const bytes = decodeBase64(attachment.data);
          const hashes = yield* computeHashes(bytes);
          const contentType = attachment.content_type ?? "application/gzip";
          yield* blobs.put(npmBlobKey(owner, pkgName, filename), bytes, contentType);
          attachmentHashes.set(filename, hashes);
        }

        const mergedVersions: Record<string, NpmVersionDocument> = {
          ...existing?.versions,
        };
        const mergedTime: Record<string, string> = {
          created: existing?.time["created"] ?? now,
          ...existing?.time,
          modified: now,
        };

        const attachmentNames = Array.from(attachmentHashes.keys());
        for (const [versionKey, versionDoc] of Object.entries(payload.versions)) {
          const defaultFilename = `${pkgName.replace(/^@[^/]+\//, "")}-${versionKey}.tgz`;
          const matchedFilename = attachmentHashes.has(defaultFilename)
            ? defaultFilename
            : (attachmentNames.find((f) => f.includes(versionKey)) ??
              attachmentNames[0] ??
              defaultFilename);
          const hashes = attachmentHashes.get(matchedFilename);
          const tarballUrl = `${origin}/api/packages/${encodeURIComponent(owner)}/npm/${encodeURIComponent(pkgName)}/-/${encodeURIComponent(matchedFilename)}`;

          mergedVersions[versionKey] = {
            ...versionDoc,
            name: versionDoc.name || payload.name || pkgName,
            version: versionDoc.version || versionKey,
            dist: {
              tarball: tarballUrl,
              shasum: hashes?.shasum ?? versionDoc.dist?.shasum ?? "",
              integrity: hashes?.integrity ?? versionDoc.dist?.integrity ?? "",
            },
          };
          mergedTime[versionKey] = now;
        }

        const mergedDistTags: Record<string, string> = {
          ...existing?.["dist-tags"],
          ...payload["dist-tags"],
        };

        const description = payload.description ?? existing?.description;
        const nextPackument: NpmPackument = {
          _id: payload._id ?? payload.name ?? pkgName,
          name: payload.name ?? existing?.name ?? pkgName,
          ...(description !== undefined ? { description } : {}),
          "dist-tags": mergedDistTags,
          versions: mergedVersions,
          time: mergedTime,
        };

        yield* indexStore.putPackument(owner, pkgName, nextPackument);
        return HttpServerResponse.jsonUnsafe(
          {
            ok: true,
            id: nextPackument.name,
            rev: `${Object.keys(mergedVersions).length}-${now}`,
          },
          { status: 201 },
        );
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Fetch packument (GET /api/packages/:owner/npm/:pkg)
    yield* router.add("GET", "/api/packages/:owner/npm/:pkg", () =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const owner = decodeURIComponent(params.owner ?? "");
        const pkgName = decodeURIComponent(params.pkg ?? "");
        const packument = yield* indexStore.getPackument(owner, pkgName);
        if (!packument) {
          return HttpServerResponse.jsonUnsafe(
            { error: "not_found", message: `Package ${owner}/${pkgName} not found` },
            { status: 404 },
          );
        }
        return HttpServerResponse.jsonUnsafe(packument, { status: 200 });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Download tarball (GET /api/packages/:owner/npm/:pkg/-/:filename)
    yield* router.add("GET", "/api/packages/:owner/npm/:pkg/-/:filename", () =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const owner = decodeURIComponent(params.owner ?? "");
        const pkgName = decodeURIComponent(params.pkg ?? "");
        const filename = decodeURIComponent(params.filename ?? "");
        const blob = yield* blobs.get(npmBlobKey(owner, pkgName, filename));
        if (!blob) {
          return HttpServerResponse.jsonUnsafe(
            { error: "not_found", message: `Tarball ${filename} not found` },
            { status: 404 },
          );
        }
        return HttpServerResponse.uint8Array(blob.data, {
          status: 200,
          contentType: blob.contentType,
          headers: {
            "content-length": String(blob.data.byteLength),
          },
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );
  });
