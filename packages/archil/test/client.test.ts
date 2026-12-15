import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
  ArchilClient,
  deriveArchilS3BaseUrl,
  makeArchilClientLayer,
  makeMockArchilClientLayer,
  parseListObjectsV2Xml,
  resolveArchilBaseUrl,
} from "../src/index.js";

describe("@effect-forge/archil core client", () => {
  describe("Schema helpers", () => {
    it("resolves known Archil region control URLs and derives S3 URLs", () => {
      const control = resolveArchilBaseUrl("aws-us-east-1");
      expect(control).toBe("https://control.green.us-east-1.aws.prod.archil.com");
      expect(deriveArchilS3BaseUrl(control!)).toBe(
        "https://s3.green.us-east-1.aws.prod.archil.com",
      );
      expect(resolveArchilBaseUrl("unknown-region")).toBeUndefined();
    });

    it("parses S3 ListObjectsV2 XML including continuation tokens", () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok-2</NextContinuationToken>
  <Contents>
    <Key>src/index.ts</Key>
    <Size>42</Size>
    <ETag>&quot;abc&quot;</ETag>
  </Contents>
  <Contents>
    <Key>README.md</Key>
    <Size>12</Size>
  </Contents>
</ListBucketResult>`;
      const parsed = parseListObjectsV2Xml(xml);
      expect(parsed.isTruncated).toBe(true);
      expect(parsed.nextContinuationToken).toBe("tok-2");
      expect(parsed.entries).toEqual([
        { path: "src/index.ts", size: 42, etag: '"abc"' },
        { path: "README.md", size: 12 },
      ]);
    });
  });

  describe("makeMockArchilClientLayer", () => {
    it("supports disk CRUD and reports 404 ArchilError on missing disks", async () => {
      const layer = makeMockArchilClientLayer();
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const archil = yield* ArchilClient;
          const d1 = yield* archil.createDisk({ name: "base-repo" });
          const d2 = yield* archil.createDisk({ name: "scratch" });

          const fetched = yield* archil.getDisk(d1.id);
          const all = yield* archil.listDisks();
          const filtered = yield* archil.listDisks({ name: "scratch" });

          yield* archil.deleteDisk(d2.id);
          // Idempotent delete
          yield* archil.deleteDisk(d2.id);

          const missingErr = yield* archil.getDisk(d2.id).pipe(Effect.flip);

          return { d1, fetched, allCount: all.length, filtered, missingErr };
        }).pipe(Effect.provide(layer)),
      );

      expect(result.fetched.id).toBe(result.d1.id);
      expect(result.allCount).toBe(2);
      expect(result.filtered).toHaveLength(1);
      expect(result.filtered[0]?.name).toBe("scratch");
      expect(result.missingErr._tag).toBe("ArchilError");
      expect(result.missingErr.status).toBe(404);
    });

    it("provides true Copy-on-Write fork isolation and binary-safe file ops", async () => {
      const layer = makeMockArchilClientLayer();
      const binaryPayload = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const archil = yield* ArchilClient;
          const base = yield* archil.createDisk({ name: "repo-base" });
          yield* archil.writeFile(base.id, "hello.txt", "from-base");
          yield* archil.writeFile(base.id, "bin/data.bin", binaryPayload);

          const forkA = yield* archil.fork(base.id, { name: "job-a" });
          const forkB = yield* archil.fork(base.id, { name: "job-b" });

          // Mutate forkA and delete a file on forkB
          yield* archil.writeFile(forkA.id, "hello.txt", "from-fork-a");
          yield* archil.writeFile(forkA.id, "only-a.txt", "a");
          yield* archil.deleteFile(forkB.id, "hello.txt");

          // Mutate parent after fork — must NOT leak into forks
          yield* archil.writeFile(base.id, "after-fork.txt", "parent-only");

          const baseHello = yield* archil.readTextFile(base.id, "hello.txt");
          const forkAHello = yield* archil.readTextFile(forkA.id, "hello.txt");
          const forkBHello = yield* archil.readTextFile(forkB.id, "hello.txt");
          const forkAAfter = yield* archil.readTextFile(forkA.id, "after-fork.txt");
          const forkABin = yield* archil.readFile(forkA.id, "bin/data.bin");

          // Mutating returned Uint8Array must not corrupt stored bytes
          if (forkABin) forkABin[0] = 0x99;
          const forkABinAgain = yield* archil.readFile(forkA.id, "bin/data.bin");

          const forkAFiles = yield* archil.listFiles(forkA.id);
          const binFiles = yield* archil.listFiles(forkA.id, "bin/");

          return {
            forkA,
            baseHello,
            forkAHello,
            forkBHello,
            forkAAfter,
            forkABinAgain,
            forkAFiles,
            binFiles,
          };
        }).pipe(Effect.provide(layer)),
      );

      expect(result.forkA.parentDiskId).toBeDefined();
      expect(result.baseHello).toBe("from-base");
      expect(result.forkAHello).toBe("from-fork-a");
      expect(result.forkBHello).toBeNull();
      expect(result.forkAAfter).toBeNull();
      expect(Array.from(result.forkABinAgain ?? [])).toEqual([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
      expect(result.forkAFiles.map((f) => f.path)).toEqual([
        "bin/data.bin",
        "hello.txt",
        "only-a.txt",
      ]);
      expect(result.binFiles.map((f) => f.path)).toEqual(["bin/data.bin"]);
    });

    it("executes built-in shell commands and supports pluggable execHandler", async () => {
      const layer = makeMockArchilClientLayer({
        execHandler: (ctx) => {
          if (ctx.command.startsWith("custom-check")) {
            ctx.writeFile("check.log", `checked:${ctx.env["FORGE_REPO"] ?? ""}`);
            return { stdout: "custom ok\n", stderr: "", exitCode: 0 };
          }
          return undefined;
        },
      });

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const archil = yield* ArchilClient;
          const disk = yield* archil.createDisk({ name: "exec-disk" });

          const r1 = yield* archil.exec(
            disk.id,
            'echo "hello $NAME" > notes.txt && echo "line2" >> notes.txt && cat notes.txt',
            { env: { NAME: "archil" } },
          );
          const r2 = yield* archil.exec(disk.id, "custom-check", {
            env: { FORGE_REPO: "acme/app" },
          });
          const checkLog = yield* archil.readTextFile(disk.id, "check.log");
          const r3 = yield* archil.exec(disk.id, "test -f notes.txt && ls");
          const rFail = yield* archil.exec(disk.id, "exit 42");

          return { r1, r2, checkLog, r3, rFail };
        }).pipe(Effect.provide(layer)),
      );

      expect(result.r1.exitCode).toBe(0);
      expect(result.r1.stdout).toBe("hello archil\nline2\n");
      expect(result.r2.exitCode).toBe(0);
      expect(result.r2.stdout).toBe("custom ok\n");
      expect(result.checkLog).toBe("checked:acme/app");
      expect(result.r3.exitCode).toBe(0);
      expect(result.r3.stdout).toContain("notes.txt");
      expect(result.rFail.exitCode).toBe(42);
    });
  });

  describe("makeArchilClientLayer (HTTP wire protocol)", () => {
    it("sends real Archil Control Plane + S3-compatible requests with Bearer auth", async () => {
      const calls: Array<{ method: string; url: string; auth: string | null }> = [];
      const s3Objects = new Map<string, Uint8Array>();

      const mockHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          calls.push({
            method: request.method,
            url: request.url,
            auth: request.headers["authorization"] ?? null,
          });
          const url = new URL(request.url);

          // Control plane routes
          if (url.hostname.startsWith("control.")) {
            if (request.method === "POST" && url.pathname === "/api/disks") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      data: {
                        id: "dsk-live-1",
                        name: "demo",
                        region: "aws-us-east-1",
                        status: "active",
                      },
                    }),
                    { status: 201, headers: { "content-type": "application/json" } },
                  ),
                ),
              );
            }
            if (request.method === "POST" && url.pathname === "/api/disks/dsk-live-1/branches") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      data: {
                        diskId: "dsk-branch-1",
                        name: "job-branch",
                        status: "active",
                      },
                    }),
                    { status: 201, headers: { "content-type": "application/json" } },
                  ),
                ),
              );
            }
            if (request.method === "POST" && url.pathname === "/api/disks/dsk-live-1/exec") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      data: { stdout: "hi\n", stderr: "", exitCode: 0, durationMs: 15 },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                ),
              );
            }
            if (request.method === "DELETE" && url.pathname === "/api/disks/dsk-live-1") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
              );
            }
          }

          // S3-compatible routes
          if (url.hostname.startsWith("s3.")) {
            if (request.method === "PUT") {
              const key = url.pathname;
              const body =
                request.body._tag === "Uint8Array"
                  ? request.body.body
                  : new TextEncoder().encode("fallback");
              s3Objects.set(key, body);
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
              );
            }
            if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
              const xml = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>src/a.txt</Key><Size>5</Size></Contents></ListBucketResult>`;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(xml, {
                    status: 200,
                    headers: { "content-type": "application/xml" },
                  }),
                ),
              );
            }
            if (request.method === "GET") {
              const bytes = s3Objects.get(url.pathname);
              if (!bytes) {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
                );
              }
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(bytes, { status: 200 })),
              );
            }
            if (request.method === "DELETE") {
              s3Objects.delete(url.pathname);
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
              );
            }
          }

          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("Unhandled", { status: 500 })),
          );
        }),
      );

      const liveLayer = makeArchilClientLayer({
        apiKey: "key-test-secret",
        region: "aws-us-east-1",
      }).pipe(Layer.provide(mockHttp));

      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const archil = yield* ArchilClient;
          const disk = yield* archil.createDisk({ name: "demo" });
          yield* archil.writeFile(disk.id, "src/a.txt", "hello");
          const text = yield* archil.readTextFile(disk.id, "src/a.txt");
          const missing = yield* archil.readFile(disk.id, "nope.txt");
          const files = yield* archil.listFiles(disk.id, "src/");
          const execRes = yield* archil.exec(disk.id, "echo hi", {
            cwd: "src",
            env: { FOO: "bar" },
          });
          const forked = yield* archil.fork(disk.id, {
            name: "job-branch",
            fromCheckpoint: "ckpt-1",
          });
          yield* archil.deleteFile(disk.id, "src/a.txt");
          yield* archil.deleteDisk(disk.id);
          return { disk, text, missing, files, execRes, forked };
        }).pipe(Effect.provide(liveLayer)),
      );

      expect(res.disk.id).toBe("dsk-live-1");
      expect(res.text).toBe("hello");
      expect(res.missing).toBeNull();
      expect(res.files).toEqual([{ path: "src/a.txt", size: 5 }]);
      expect(res.execRes.stdout).toBe("hi\n");
      expect(res.forked.id).toBe("dsk-branch-1");
      expect(res.forked.parentDiskId).toBe("dsk-live-1");
      expect(calls.every((c) => c.auth === "Bearer key-test-secret")).toBe(true);
    });
  });
});
