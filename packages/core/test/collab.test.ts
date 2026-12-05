import {
  bytesToHex,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  AuthService,
  createTarGzArchive,
  createZipArchive,
  ForgeService,
  ForgeServiceLive,
  InMemoryBlobStoreLive,
  InMemoryCollaborationStoreLive,
  InMemoryMetadataStoreLive,
  LfsService,
  LfsServiceLive,
  makeHttpWebhookDispatcherLive,
  NoopWebhookDispatcherLive,
  signWebhookPayload,
  TokenAuthServiceLive,
  verifyWebhookSignature,
} from "../src/index.js";

const makeFullTestLayer = () => {
  const metadata = InMemoryMetadataStoreLive;
  const blobs = InMemoryBlobStoreLive;
  const collab = InMemoryCollaborationStoreLive;
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const auth = TokenAuthServiceLive.pipe(Layer.provide(metadata));
  const lfs = LfsServiceLive.pipe(Layer.provide(blobs));
  const forge = ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive, collab, auth)),
  );
  return Layer.mergeAll(forge, auth, lfs);
};

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", owned);
  return bytesToHex(new Uint8Array(digest));
};

const gunzip = async (compressed: Uint8Array): Promise<Uint8Array> => {
  const owned = new Uint8Array(compressed.byteLength);
  owned.set(compressed);
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(owned).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Array<Uint8Array> = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  await writePromise;
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
};

describe("@effect-forge/core collaboration, webhooks, LFS, archives, and auth", () => {
  const author = {
    name: "Ben",
    email: "ben@example.com",
    timestamp: 1733260800,
    timezone: "+0000",
  };

  it("enforces branch protection and reviews on mergePullRequest, and supports squash and rebase strategies", async () => {
    const layer = makeFullTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;

          yield* forge.createUser({ username: "ben", email: "ben@example.com" });
          yield* forge.createUser({ username: "alice", email: "alice@example.com" });
          yield* forge.createRepo({ owner: "ben", name: "collab", autoInit: true });
          yield* forge.addCollaborator("ben", "collab", "alice", "write");

          // Protect main branch requiring 1 approval
          const rule = yield* forge.setBranchProtection("ben", "collab", {
            branchPattern: "main",
            requireApprovals: 1,
            allowForcePush: false,
          });

          // Create feature branch with 2 commits
          yield* forge.commitFiles("ben", "collab", {
            branch: "feat/squash",
            files: { "a.txt": "alpha\n" },
            author,
            message: "Add a.txt\n",
          });
          yield* forge.commitFiles("ben", "collab", {
            branch: "feat/squash",
            files: { "a.txt": "alpha\n", "b.txt": "beta\n" },
            author,
            message: "Add b.txt\n",
          });

          const pr1 = yield* forge.createPullRequest("ben", "collab", {
            title: "Squash feature",
            authorUsername: "ben",
            headRef: "feat/squash",
            baseRef: "main",
          });

          // Merge without approval should fail with ForgeForbiddenError
          const blockedNoApproval = yield* Effect.exit(
            forge.mergePullRequest("ben", "collab", pr1.number, author, { strategy: "squash" }),
          );

          // Request changes should also block
          yield* forge.addPullRequestReview("ben", "collab", pr1.number, {
            authorUsername: "alice",
            state: "changes_requested",
            body: "Please polish",
          });
          const blockedChanges = yield* Effect.exit(
            forge.mergePullRequest("ben", "collab", pr1.number, author, { strategy: "squash" }),
          );

          // Alice approves -> latest review overrides changes_requested
          yield* forge.addPullRequestReview("ben", "collab", pr1.number, {
            authorUsername: "alice",
            state: "approved",
            body: "LGTM",
          });
          const reviews = yield* forge.listPullRequestReviews("ben", "collab", pr1.number);

          const squashed = yield* forge.mergePullRequest("ben", "collab", pr1.number, author, {
            strategy: "squash",
          });
          const mainCommitsAfterSquash = yield* forge.listCommits("ben", "collab", "main");
          const bContent = new TextDecoder().decode(
            yield* forge.readFile("ben", "collab", "main", "b.txt"),
          );

          // Now test rebase strategy with 2 commits on a new branch
          yield* forge.commitFiles("ben", "collab", {
            branch: "feat/rebase",
            files: { "c.txt": "charlie\n" },
            author,
            message: "Add c.txt\n",
          });
          yield* forge.commitFiles("ben", "collab", {
            branch: "feat/rebase",
            files: { "c.txt": "charlie\n", "d.txt": "delta\n" },
            author,
            message: "Add d.txt\n",
          });
          const pr2 = yield* forge.createPullRequest("ben", "collab", {
            title: "Rebase feature",
            authorUsername: "ben",
            headRef: "feat/rebase",
            baseRef: "main",
          });
          yield* forge.addPullRequestReview("ben", "collab", pr2.number, {
            authorUsername: "alice",
            state: "approved",
          });

          const rebased = yield* forge.mergePullRequest("ben", "collab", pr2.number, author, {
            strategy: "rebase",
          });
          const mainCommitsAfterRebase = yield* forge.listCommits("ben", "collab", "main");
          const dContent = new TextDecoder().decode(
            yield* forge.readFile("ben", "collab", "main", "d.txt"),
          );

          // Delete branch protection rule
          yield* forge.deleteBranchProtection("ben", "collab", "main");
          const remainingRules = yield* forge.listBranchProtections("ben", "collab");

          return {
            rule,
            blockedNoApproval,
            blockedChanges,
            reviews,
            squashed,
            mainCommitsAfterSquash,
            bContent,
            rebased,
            mainCommitsAfterRebase,
            dContent,
            remainingRules,
          };
        }),
        layer,
      ),
    );

    expect(res.rule.requireApprovals).toBe(1);
    expect(res.blockedNoApproval._tag).toBe("Failure");
    expect(res.blockedChanges._tag).toBe("Failure");
    expect(res.reviews).toHaveLength(2);
    expect(res.squashed.pullRequest.state).toBe("merged");
    // Initial commit + 1 squashed commit = 2 commits on main
    expect(res.mainCommitsAfterSquash).toHaveLength(2);
    expect(res.mainCommitsAfterSquash[0]?.parents).toHaveLength(1);
    expect(res.bContent).toBe("beta\n");
    expect(res.rebased.pullRequest.state).toBe("merged");
    // 2 commits before + 2 rebased commits = 4 commits on main
    expect(res.mainCommitsAfterRebase).toHaveLength(4);
    expect(res.dContent).toBe("delta\n");
    expect(res.remainingRules).toHaveLength(0);
  });

  it("delivers signed HMAC-SHA256 webhooks with retries via HttpWebhookDispatcher", async () => {
    const secret = "top-secret-key";
    const deliveries: Array<{
      url: string;
      event: string | null;
      sig: string | null;
      body: string;
    }> = [];
    let attempts = 0;

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      attempts += 1;
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (attempts === 1) {
        return new Response("temporary failure", { status: 503 });
      }
      deliveries.push({
        url,
        event: headers.get("X-Forge-Event"),
        sig: headers.get("X-Forge-Signature-256"),
        body: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    };

    const metadata = InMemoryMetadataStoreLive;
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const webhooks = makeHttpWebhookDispatcherLive({
      secret,
      fetch: fakeFetch,
      maxRetries: 2,
      baseDelayMs: 5,
    }).pipe(Layer.provide(metadata));
    const forge = ForgeServiceLive.pipe(Layer.provide(Layer.mergeAll(metadata, git, webhooks)));

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* ForgeService;
          yield* svc.createUser({ username: "ben", email: "ben@example.com" });
          yield* svc.createRepo({ owner: "ben", name: "hooks", autoInit: true });
          yield* svc.createWebhook("ben", "hooks", "https://example.test/hook", ["issues.opened"]);
          yield* svc.createWebhook("ben", "hooks", "https://example.test/other", ["push"]);
          yield* svc.createIssue("ben", "hooks", {
            title: "Trigger webhook",
            authorUsername: "ben",
          });
        }),
        forge,
      ),
    );

    expect(attempts).toBe(2);
    expect(deliveries).toHaveLength(1);
    const delivery = deliveries[0]!;
    expect(delivery.url).toBe("https://example.test/hook");
    expect(delivery.event).toBe("issues.opened");
    expect(delivery.sig).toMatch(/^sha256=[0-9a-f]{64}$/);

    const valid = await Effect.runPromise(
      verifyWebhookSignature(secret, delivery.body, delivery.sig ?? ""),
    );
    const invalid = await Effect.runPromise(
      verifyWebhookSignature("wrong-secret", delivery.body, delivery.sig ?? ""),
    );
    const directSig = await Effect.runPromise(signWebhookPayload(secret, delivery.body));
    expect(valid).toBe(true);
    expect(invalid).toBe(false);
    expect(directSig).toBe(delivery.sig);
  });

  it("supports Git LFS batch upload, putObject, download, and digest validation", async () => {
    const layer = makeFullTestLayer();
    const content = new TextEncoder().encode("large binary asset payload");
    const oid = await sha256Hex(content);
    const missingOid = "0".repeat(64);

    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const lfs = yield* LfsService;

          const uploadBatch1 = yield* lfs.batch({
            repoId: "repo-1",
            operation: "upload",
            objects: [{ oid, size: content.byteLength }],
            baseUrl: "https://forge.test/ben/demo/info/lfs/objects",
          });

          // Digest mismatch should fail
          const badPut = yield* Effect.exit(
            lfs.putObject("repo-1", oid, new TextEncoder().encode("corrupted")),
          );

          // Valid put
          yield* lfs.putObject("repo-1", oid, content);

          // Upload batch again should omit upload action since object exists
          const uploadBatch2 = yield* lfs.batch({
            repoId: "repo-1",
            operation: "upload",
            objects: [{ oid, size: content.byteLength }],
            baseUrl: "https://forge.test/ben/demo/info/lfs/objects/",
          });

          // Download batch for existing + missing + invalid oid
          const downloadBatch = yield* lfs.batch({
            repoId: "repo-1",
            operation: "download",
            objects: [
              { oid, size: content.byteLength },
              { oid: missingOid, size: 10 },
              { oid: "not-a-valid-oid", size: 5 },
            ],
            baseUrl: "https://forge.test/ben/demo/info/lfs/objects",
          });

          const fetched = yield* lfs.getObject("repo-1", oid);
          return { uploadBatch1, badPut, uploadBatch2, downloadBatch, fetched };
        }),
        layer,
      ),
    );

    expect(res.uploadBatch1.transfer).toBe("basic");
    expect(res.uploadBatch1.objects[0]?.actions?.upload?.href).toBe(
      `https://forge.test/ben/demo/info/lfs/objects/${oid}`,
    );
    expect(res.badPut._tag).toBe("Failure");
    expect(res.uploadBatch2.objects[0]?.actions).toBeUndefined();
    expect(res.downloadBatch.objects[0]?.actions?.download?.href).toBe(
      `https://forge.test/ben/demo/info/lfs/objects/${oid}`,
    );
    expect(res.downloadBatch.objects[1]?.error?.code).toBe(404);
    expect(res.downloadBatch.objects[2]?.error?.code).toBe(422);
    expect(new TextDecoder().decode(res.fetched)).toBe("large binary asset payload");
  });

  it("creates valid tar.gz and zip archives and exports repo archives via ForgeService", async () => {
    const layer = makeFullTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          yield* forge.createUser({ username: "ben", email: "ben@example.com" });
          yield* forge.createRepo({ owner: "ben", name: "arch", autoInit: true });
          yield* forge.commitFiles("ben", "arch", {
            branch: "main",
            files: {
              "src/hello.ts": 'export const greeting = "hello";\n',
            },
            author,
            message: "Add src/hello.ts\n",
          });

          const tarGz = yield* forge.exportArchive("ben", "arch", "main", "tar.gz");
          const zip = yield* forge.exportArchive("ben", "arch", "main", "zip");

          const standaloneTarGz = yield* createTarGzArchive([
            { path: "a/b.txt", content: new TextEncoder().encode("hello tar") },
          ]);
          const standaloneZip = createZipArchive([
            { path: "a/b.txt", content: new TextEncoder().encode("hello zip") },
          ]);

          return { tarGz, zip, standaloneTarGz, standaloneZip };
        }),
        layer,
      ),
    );

    expect(res.tarGz.contentType).toBe("application/gzip");
    expect(res.tarGz.filename).toBe("arch-main.tar.gz");
    // Gzip magic bytes: 0x1f 0x8b
    expect(res.tarGz.data[0]).toBe(0x1f);
    expect(res.tarGz.data[1]).toBe(0x8b);

    // Decompress tar.gz and verify USTAR header + file content
    const rawTar = await gunzip(res.tarGz.data);
    const tarText = new TextDecoder().decode(rawTar);
    expect(tarText).toContain("ustar");
    expect(tarText).toContain("arch-main/src/hello.ts");
    expect(tarText).toContain('export const greeting = "hello";');

    // Verify ZIP magic bytes (PK\x03\x04) and EOCD (PK\x05\x06)
    expect(res.zip.contentType).toBe("application/zip");
    expect(res.zip.filename).toBe("arch-main.zip");
    const zipView = new DataView(
      res.zip.data.buffer,
      res.zip.data.byteOffset,
      res.zip.data.byteLength,
    );
    expect(zipView.getUint32(0, true)).toBe(0x04034b50);
    expect(zipView.getUint32(res.zip.data.byteLength - 22, true)).toBe(0x06054b50);
    const zipText = new TextDecoder().decode(res.zip.data);
    expect(zipText).toContain("arch-main/src/hello.ts");
    expect(zipText).toContain('export const greeting = "hello";');

    expect(res.standaloneTarGz[0]).toBe(0x1f);
    expect(res.standaloneZip[0]).toBe(0x50); // 'P'
    expect(res.standaloneZip[1]).toBe(0x4b); // 'K'
  });

  it("creates access tokens via ForgeService.createAccessToken and authenticates them", async () => {
    const layer = makeFullTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          const auth = yield* AuthService;
          yield* forge.createUser({ username: "ben", email: "ben@example.com" });
          const created = yield* forge.createAccessToken("ben", "ci-bot", ["repo"]);
          const authed = yield* auth.authenticate(`Bearer ${created.token}`);
          return { created, authed };
        }),
        layer,
      ),
    );

    expect(res.created.token.startsWith("ef_")).toBe(true);
    expect(res.created.record.name).toBe("ci-bot");
    expect(res.created.record.scopes).toEqual(["repo"]);
    expect(res.authed.username).toBe("ben");
  });
});
