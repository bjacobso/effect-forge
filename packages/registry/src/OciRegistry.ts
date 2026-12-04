import type { BlobStoreShape, ForgeStorageError } from "@effect-forge/core";
import { Effect } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

const OCI_VERSION_HEADER = { "docker-distribution-api-version": "registry/2.0" } as const;
const DEFAULT_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";

const toHex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
};

export const computeOciDigest = (bytes: Uint8Array): Effect.Effect<string> =>
  Effect.promise(async () => {
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);
    const hash = await globalThis.crypto.subtle.digest("SHA-256", owned);
    return `sha256:${toHex(new Uint8Array(hash))}`;
  });

const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
};

const readBytesBody = (req: HttpServerRequest.HttpServerRequest): Effect.Effect<Uint8Array> =>
  req.arrayBuffer.pipe(
    Effect.map((buf) => new Uint8Array(buf)),
    Effect.catch(() => Effect.succeed(new Uint8Array(0))),
  );

const queryParam = (req: HttpServerRequest.HttpServerRequest, key: string): string | undefined => {
  const url = new URL(req.url, "http://localhost");
  return url.searchParams.get(key) ?? undefined;
};

const ociError = (
  status: number,
  code: string,
  message: string,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    { errors: [{ code, message }] },
    { status, headers: OCI_VERSION_HEADER },
  );

const storageErrorResponse = (err: ForgeStorageError): HttpServerResponse.HttpServerResponse =>
  ociError(500, "UNKNOWN", err.message);

const uploadBlobKey = (name: string, uuid: string): string => `oci/uploads/${name}/${uuid}`;
const finalBlobKey = (name: string, digest: string): string => `oci/blobs/${name}/${digest}`;
const manifestBlobKey = (name: string, reference: string): string =>
  `oci/manifests/${name}/${reference}`;

export const registerOciRoutes = (
  router: HttpRouter.HttpRouter,
  blobs: BlobStoreShape,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    // OCI Distribution API v2 version check
    yield* router.add(
      "GET",
      "/v2/",
      HttpServerResponse.jsonUnsafe({}, { status: 200, headers: OCI_VERSION_HEADER }),
    );

    // Initiate blob upload (or monolithic upload if ?digest= is supplied)
    yield* router.add("POST", "/v2/:name/blobs/uploads/", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const name = decodeURIComponent(params.name ?? "");
        const digest = queryParam(req, "digest");

        if (digest) {
          const body = yield* readBytesBody(req);
          const computed = yield* computeOciDigest(body);
          if (digest.startsWith("sha256:") && computed !== digest) {
            return ociError(
              400,
              "DIGEST_INVALID",
              `Provided digest ${digest} does not match content digest ${computed}`,
            );
          }
          yield* blobs.put(finalBlobKey(name, digest), body, "application/octet-stream");
          return HttpServerResponse.empty({
            status: 201,
            headers: {
              ...OCI_VERSION_HEADER,
              location: `/v2/${encodeURIComponent(name)}/blobs/${encodeURIComponent(digest)}`,
              "docker-content-digest": digest,
            },
          });
        }

        const uuid = globalThis.crypto.randomUUID();
        yield* blobs.put(uploadBlobKey(name, uuid), new Uint8Array(0), "application/octet-stream");
        return HttpServerResponse.empty({
          status: 202,
          headers: {
            ...OCI_VERSION_HEADER,
            location: `/v2/${encodeURIComponent(name)}/blobs/uploads/${uuid}`,
            "docker-upload-uuid": uuid,
            range: "0-0",
          },
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Chunked blob upload append (PATCH /v2/:name/blobs/uploads/:uuid)
    yield* router.add("PATCH", "/v2/:name/blobs/uploads/:uuid", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const name = decodeURIComponent(params.name ?? "");
        const uuid = decodeURIComponent(params.uuid ?? "");
        const existing = yield* blobs.get(uploadBlobKey(name, uuid));
        if (!existing) {
          return ociError(404, "BLOB_UPLOAD_UNKNOWN", `Upload ${uuid} not found`);
        }

        const chunk = yield* readBytesBody(req);
        const combined = concatBytes(existing.data, chunk);
        yield* blobs.put(uploadBlobKey(name, uuid), combined, "application/octet-stream");
        const endOffset = combined.byteLength > 0 ? combined.byteLength - 1 : 0;

        return HttpServerResponse.empty({
          status: 202,
          headers: {
            ...OCI_VERSION_HEADER,
            location: `/v2/${encodeURIComponent(name)}/blobs/uploads/${uuid}`,
            "docker-upload-uuid": uuid,
            range: `0-${endOffset}`,
          },
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Complete blob upload (PUT /v2/:name/blobs/uploads/:uuid?digest=...)
    yield* router.add("PUT", "/v2/:name/blobs/uploads/:uuid", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const name = decodeURIComponent(params.name ?? "");
        const uuid = decodeURIComponent(params.uuid ?? "");
        const digest = queryParam(req, "digest");
        if (!digest) {
          return ociError(400, "DIGEST_INVALID", "Missing required digest query parameter");
        }

        const existing = yield* blobs.get(uploadBlobKey(name, uuid));
        if (!existing) {
          return ociError(404, "BLOB_UPLOAD_UNKNOWN", `Upload ${uuid} not found`);
        }

        const body = yield* readBytesBody(req);
        const combined = concatBytes(existing.data, body);
        const computed = yield* computeOciDigest(combined);
        if (digest.startsWith("sha256:") && computed !== digest) {
          return ociError(
            400,
            "DIGEST_INVALID",
            `Provided digest ${digest} does not match content digest ${computed}`,
          );
        }

        yield* blobs.put(finalBlobKey(name, digest), combined, "application/octet-stream");
        yield* blobs.delete(uploadBlobKey(name, uuid));

        return HttpServerResponse.empty({
          status: 201,
          headers: {
            ...OCI_VERSION_HEADER,
            location: `/v2/${encodeURIComponent(name)}/blobs/${encodeURIComponent(digest)}`,
            "docker-content-digest": digest,
          },
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Check or fetch blob (HEAD/GET /v2/:name/blobs/:digest)
    yield* router.add("*", "/v2/:name/blobs/:digest", (req) =>
      Effect.gen(function* () {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return ociError(405, "UNSUPPORTED", `Method ${req.method} not allowed`);
        }
        const params = yield* HttpRouter.params;
        const name = decodeURIComponent(params.name ?? "");
        const digest = decodeURIComponent(params.digest ?? "");
        const blob = yield* blobs.get(finalBlobKey(name, digest));
        if (!blob) {
          return req.method === "HEAD"
            ? HttpServerResponse.empty({ status: 404, headers: OCI_VERSION_HEADER })
            : ociError(404, "BLOB_UNKNOWN", `Blob ${digest} not found`);
        }
        if (req.method === "HEAD") {
          return HttpServerResponse.empty({
            status: 200,
            headers: {
              ...OCI_VERSION_HEADER,
              "content-type": blob.contentType,
              "content-length": String(blob.data.byteLength),
              "docker-content-digest": digest,
            },
          });
        }
        return HttpServerResponse.uint8Array(blob.data, {
          status: 200,
          contentType: blob.contentType,
          headers: {
            ...OCI_VERSION_HEADER,
            "content-length": String(blob.data.byteLength),
            "docker-content-digest": digest,
          },
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );

    // Put, head, or get manifest (PUT/HEAD/GET /v2/:name/manifests/:reference)
    yield* router.add("*", "/v2/:name/manifests/:reference", (req) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const name = decodeURIComponent(params.name ?? "");
        const reference = decodeURIComponent(params.reference ?? "");

        if (req.method === "PUT") {
          const body = yield* readBytesBody(req);
          if (body.byteLength === 0) {
            return ociError(400, "MANIFEST_INVALID", "Manifest body cannot be empty");
          }

          const contentType = req.headers["content-type"] ?? DEFAULT_MANIFEST_MEDIA_TYPE;
          const digest = yield* computeOciDigest(body);

          yield* blobs.put(manifestBlobKey(name, reference), body, contentType);
          if (reference !== digest) {
            yield* blobs.put(manifestBlobKey(name, digest), body, contentType);
          }

          return HttpServerResponse.empty({
            status: 201,
            headers: {
              ...OCI_VERSION_HEADER,
              location: `/v2/${encodeURIComponent(name)}/manifests/${encodeURIComponent(digest)}`,
              "docker-content-digest": digest,
            },
          });
        }

        if (req.method !== "GET" && req.method !== "HEAD") {
          return ociError(405, "UNSUPPORTED", `Method ${req.method} not allowed`);
        }

        const blob = yield* blobs.get(manifestBlobKey(name, reference));
        if (!blob) {
          return req.method === "HEAD"
            ? HttpServerResponse.empty({ status: 404, headers: OCI_VERSION_HEADER })
            : ociError(404, "MANIFEST_UNKNOWN", `Manifest ${reference} not found`);
        }
        const digest = yield* computeOciDigest(blob.data);
        if (req.method === "HEAD") {
          return HttpServerResponse.empty({
            status: 200,
            headers: {
              ...OCI_VERSION_HEADER,
              "content-type": blob.contentType,
              "content-length": String(blob.data.byteLength),
              "docker-content-digest": digest,
            },
          });
        }
        return HttpServerResponse.uint8Array(blob.data, {
          status: 200,
          contentType: blob.contentType,
          headers: {
            ...OCI_VERSION_HEADER,
            "content-length": String(blob.data.byteLength),
            "docker-content-digest": digest,
          },
        });
      }).pipe(
        Effect.catchTag("ForgeStorageError", (err) => Effect.succeed(storageErrorResponse(err))),
      ),
    );
  });
