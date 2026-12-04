import { InMemoryBlobStoreLive } from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeOciDigest,
  InMemoryPackageIndexStoreLive,
  type NpmPackument,
  RegistryRoutesLive,
} from "../src/index.js";

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return globalThis.btoa(binary);
};

describe("@effect-forge/registry", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  const createHandler = () => {
    const layer = RegistryRoutesLive.pipe(
      Layer.provide(Layer.mergeAll(InMemoryBlobStoreLive, InMemoryPackageIndexStoreLive)),
    );
    const app = HttpRouter.toWebHandler(layer);
    disposers.push(app.dispose);
    return app.handler;
  };

  it("publishes npm packages, serves merged packuments, rejects duplicate versions, and downloads tarballs", async () => {
    const handler = createHandler();
    const tarballV1 = new TextEncoder().encode("fake-tgz-bytes-v1.0.0");
    const tarballV2 = new TextEncoder().encode("fake-tgz-bytes-v1.1.0");

    // 404 before publish
    const missingRes = await handler(new Request("http://localhost/api/packages/alice/npm/hello"));
    expect(missingRes.status).toBe(404);

    // Publish 1.0.0
    const pub1 = await handler(
      new Request("http://localhost/api/packages/alice/npm/hello", {
        method: "PUT",
        headers: { "content-type": "application/json", host: "registry.local" },
        body: JSON.stringify({
          name: "hello",
          description: "Hello package",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": { name: "hello", version: "1.0.0" },
          },
          _attachments: {
            "hello-1.0.0.tgz": {
              content_type: "application/gzip",
              data: encodeBase64(tarballV1),
            },
          },
        }),
      }),
    );
    expect(pub1.status).toBe(201);

    // Reject duplicate 1.0.0
    const dup = await handler(
      new Request("http://localhost/api/packages/alice/npm/hello", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "hello",
          versions: { "1.0.0": { name: "hello", version: "1.0.0" } },
        }),
      }),
    );
    expect(dup.status).toBe(409);

    // Publish 1.1.0
    const pub2 = await handler(
      new Request("http://localhost/api/packages/alice/npm/hello", {
        method: "PUT",
        headers: { "content-type": "application/json", host: "registry.local" },
        body: JSON.stringify({
          name: "hello",
          "dist-tags": { latest: "1.1.0" },
          versions: {
            "1.1.0": { name: "hello", version: "1.1.0" },
          },
          _attachments: {
            "hello-1.1.0.tgz": {
              content_type: "application/gzip",
              data: encodeBase64(tarballV2),
            },
          },
        }),
      }),
    );
    expect(pub2.status).toBe(201);

    // Fetch merged packument
    const packumentRes = await handler(
      new Request("http://localhost/api/packages/alice/npm/hello"),
    );
    expect(packumentRes.status).toBe(200);
    const packument = (await packumentRes.json()) as NpmPackument;
    expect(packument.name).toBe("hello");
    expect(packument["dist-tags"]["latest"]).toBe("1.1.0");
    expect(Object.keys(packument.versions).sort()).toEqual(["1.0.0", "1.1.0"]);
    expect(packument.versions["1.0.0"]?.dist?.tarball).toBe(
      "http://registry.local/api/packages/alice/npm/hello/-/hello-1.0.0.tgz",
    );
    expect(packument.versions["1.0.0"]?.dist?.integrity).toMatch(/^sha256-/);

    // Download tarball
    const dlRes = await handler(
      new Request("http://localhost/api/packages/alice/npm/hello/-/hello-1.0.0.tgz"),
    );
    expect(dlRes.status).toBe(200);
    const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
    expect(new TextDecoder().decode(dlBytes)).toBe("fake-tgz-bytes-v1.0.0");
  });

  it("supports OCI Distribution v2 version check, blob upload/head/get, and manifest put/get", async () => {
    const handler = createHandler();

    // Version check
    const v2Res = await handler(new Request("http://localhost/v2/"));
    expect(v2Res.status).toBe(200);
    expect(v2Res.headers.get("docker-distribution-api-version")).toBe("registry/2.0");

    // Initiate blob upload
    const initRes = await handler(
      new Request("http://localhost/v2/my-image/blobs/uploads/", { method: "POST" }),
    );
    expect(initRes.status).toBe(202);
    const uuid = initRes.headers.get("docker-upload-uuid");
    const uploadLocation = initRes.headers.get("location");
    expect(uuid).toBeTruthy();
    expect(uploadLocation).toBe(`/v2/my-image/blobs/uploads/${uuid}`);

    // Chunked PATCH + finalizing PUT
    const part1 = new TextEncoder().encode("layer-part-1-");
    const part2 = new TextEncoder().encode("layer-part-2");
    const fullLayer = new TextEncoder().encode("layer-part-1-layer-part-2");
    const digest = await Effect.runPromise(computeOciDigest(fullLayer));

    const patchRes = await handler(
      new Request(`http://localhost${uploadLocation}`, {
        method: "PATCH",
        body: part1,
      }),
    );
    expect(patchRes.status).toBe(202);

    // Wrong digest fails with 400
    const badDigestRes = await handler(
      new Request(
        `http://localhost${uploadLocation}?digest=sha256:0000000000000000000000000000000000000000000000000000000000000000`,
        {
          method: "PUT",
          body: part2,
        },
      ),
    );
    expect(badDigestRes.status).toBe(400);

    // Complete upload with valid digest
    const putBlobRes = await handler(
      new Request(`http://localhost${uploadLocation}?digest=${encodeURIComponent(digest)}`, {
        method: "PUT",
        body: part2,
      }),
    );
    expect(putBlobRes.status).toBe(201);
    expect(putBlobRes.headers.get("docker-content-digest")).toBe(digest);

    // HEAD blob
    const headBlobRes = await handler(
      new Request(`http://localhost/v2/my-image/blobs/${encodeURIComponent(digest)}`, {
        method: "HEAD",
      }),
    );
    expect(headBlobRes.status).toBe(200);
    expect(headBlobRes.headers.get("content-length")).toBe(String(fullLayer.byteLength));
    expect(headBlobRes.headers.get("docker-content-digest")).toBe(digest);

    // GET blob
    const getBlobRes = await handler(
      new Request(`http://localhost/v2/my-image/blobs/${encodeURIComponent(digest)}`),
    );
    expect(getBlobRes.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await getBlobRes.arrayBuffer()))).toBe(
      "layer-part-1-layer-part-2",
    );

    // PUT manifest by tag
    const manifestJson = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      layers: [{ digest, size: fullLayer.byteLength }],
    });
    const putManifestRes = await handler(
      new Request("http://localhost/v2/my-image/manifests/latest", {
        method: "PUT",
        headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
        body: manifestJson,
      }),
    );
    expect(putManifestRes.status).toBe(201);
    const manifestDigest = putManifestRes.headers.get("docker-content-digest");
    expect(manifestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // GET manifest by tag
    const getByTag = await handler(new Request("http://localhost/v2/my-image/manifests/latest"));
    expect(getByTag.status).toBe(200);
    expect(getByTag.headers.get("content-type")).toBe("application/vnd.oci.image.manifest.v1+json");
    expect(await getByTag.text()).toBe(manifestJson);

    // GET manifest by digest
    const getByDigest = await handler(
      new Request(
        `http://localhost/v2/my-image/manifests/${encodeURIComponent(manifestDigest ?? "")}`,
      ),
    );
    expect(getByDigest.status).toBe(200);
    expect(await getByDigest.text()).toBe(manifestJson);
  });
});
