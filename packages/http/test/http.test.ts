import {
  ForgeService,
  ForgeServiceLive,
  InMemoryBlobStoreLive,
  InMemoryMetadataStoreLive,
  LfsServiceLive,
  MetadataStore,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import {
  bytesToHex,
  encodePktLine,
  FLUSH_PKT,
  GitBackend,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultAuthPolicyLive, makeForgeWebHandler, StrictAuthPolicyLive } from "../src/index.js";

const makeTestApp = (options?: { withAuth?: boolean; strict?: boolean; withLfs?: boolean }) => {
  const metadata = InMemoryMetadataStoreLive;
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const forge = ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive)),
  );

  const lfs = LfsServiceLive.pipe(Layer.provide(InMemoryBlobStoreLive));
  const base = options?.withLfs ? Layer.mergeAll(forge, git, lfs) : Layer.mergeAll(forge, git);

  if (!options?.withAuth) {
    return makeForgeWebHandler(base);
  }

  const auth = TokenAuthServiceLive.pipe(Layer.provide(metadata));
  const policy = options.strict ? StrictAuthPolicyLive : DefaultAuthPolicyLive;
  return makeForgeWebHandler(Layer.mergeAll(base, auth, policy));
};

const jsonRequest = (
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...init.headers,
  };
  return new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
};

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", owned);
  return bytesToHex(new Uint8Array(digest));
};

describe("@effect-forge/http", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  const createApp = (options?: { withAuth?: boolean; strict?: boolean; withLfs?: boolean }) => {
    const app = makeTestApp(options);
    disposers.push(app.dispose);
    return app.handler;
  };

  it("handles REST routes for users, repos, branches, tree, blob, issues, and comments", async () => {
    const handler = createApp();

    const versionRes = await handler(new Request("http://localhost/api/v1/version"));
    expect(versionRes.status).toBe(200);
    expect(await versionRes.json()).toEqual({ name: "effect-forge", version: "0.1.0" });

    const userRes = await handler(
      jsonRequest("/api/v1/users", {
        method: "POST",
        body: { username: "alice", email: "alice@example.com", displayName: "Alice" },
      }),
    );
    expect(userRes.status).toBe(201);
    const user = (await userRes.json()) as { username: string };
    expect(user.username).toBe("alice");

    const repoRes = await handler(
      jsonRequest("/api/v1/repos", {
        method: "POST",
        body: { owner: "alice", name: "demo", autoInit: true, description: "Demo repo" },
      }),
    );
    expect(repoRes.status).toBe(201);

    const branchesRes = await handler(
      new Request("http://localhost/api/v1/repos/alice/demo/branches"),
    );
    expect(branchesRes.status).toBe(200);
    const branches = (await branchesRes.json()) as Array<{ name: string }>;
    expect(branches.some((b) => b.name === "refs/heads/main")).toBe(true);

    const treeRes = await handler(
      new Request("http://localhost/api/v1/repos/alice/demo/tree/main"),
    );
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as Array<{ name: string }>;
    expect(tree.some((e) => e.name === "README.md")).toBe(true);

    const blobRes = await handler(
      new Request("http://localhost/api/v1/repos/alice/demo/blob/main?path=README.md"),
    );
    expect(blobRes.status).toBe(200);
    expect(await blobRes.text()).toContain("# demo");

    const issueRes = await handler(
      jsonRequest("/api/v1/repos/alice/demo/issues", {
        method: "POST",
        body: { title: "First issue", body: "Hello", authorUsername: "alice" },
      }),
    );
    expect(issueRes.status).toBe(201);
    const issue = (await issueRes.json()) as { number: number };
    expect(issue.number).toBe(1);

    const commentRes = await handler(
      jsonRequest("/api/v1/repos/alice/demo/issues/1/comments", {
        method: "POST",
        body: { authorUsername: "alice", body: "Comment body" },
      }),
    );
    expect(commentRes.status).toBe(201);

    const tokenWithoutAuth = await handler(
      jsonRequest("/api/v1/users/alice/tokens", {
        method: "POST",
        body: { name: "cli" },
      }),
    );
    expect(tokenWithoutAuth.status).toBe(501);
  });

  it("enforces auth for writes when requireAuthForWrites is true", async () => {
    const handler = createApp({ withAuth: true, strict: true });

    const unauthUser = await handler(
      jsonRequest("/api/v1/users", {
        method: "POST",
        body: { username: "alice", email: "alice@example.com" },
      }),
    );
    expect(unauthUser.status).toBe(401);

    const unauthRepo = await handler(
      jsonRequest("/api/v1/repos", {
        method: "POST",
        body: { owner: "alice", name: "demo" },
      }),
    );
    expect(unauthRepo.status).toBe(401);

    const badTokenRepo = await handler(
      jsonRequest("/api/v1/repos", {
        method: "POST",
        headers: { authorization: "Bearer ef_invalid_token" },
        body: { owner: "alice", name: "demo" },
      }),
    );
    expect(badTokenRepo.status).toBe(401);
  });

  it("mints tokens and enforces Bearer, token, Basic auth, and private repo access", async () => {
    const handler = createApp({ withAuth: true, strict: false });

    expect(
      (
        await handler(
          jsonRequest("/api/v1/users", {
            method: "POST",
            body: { username: "alice", email: "alice@example.com" },
          }),
        )
      ).status,
    ).toBe(201);

    expect(
      (
        await handler(
          jsonRequest("/api/v1/users", {
            method: "POST",
            body: { username: "bob", email: "bob@example.com" },
          }),
        )
      ).status,
    ).toBe(201);

    const mintAliceRes = await handler(
      jsonRequest("/api/v1/users/alice/tokens", {
        method: "POST",
        body: { name: "alice-cli", scopes: ["repo", "user"] },
      }),
    );
    expect(mintAliceRes.status).toBe(201);
    const aliceTokenData = (await mintAliceRes.json()) as {
      token: string;
      record: { name: string };
    };
    expect(aliceTokenData.token.startsWith("ef_")).toBe(true);
    expect(aliceTokenData.record.name).toBe("alice-cli");

    const mintBobRes = await handler(
      jsonRequest("/api/v1/users/bob/tokens", {
        method: "POST",
        body: { name: "bob-cli" },
      }),
    );
    expect(mintBobRes.status).toBe(201);
    const bobTokenData = (await mintBobRes.json()) as { token: string };

    const privRepoRes = await handler(
      jsonRequest("/api/v1/repos", {
        method: "POST",
        headers: { authorization: `Bearer ${aliceTokenData.token}` },
        body: { owner: "alice", name: "secret", isPrivate: true, autoInit: true },
      }),
    );
    expect(privRepoRes.status).toBe(201);

    const unauthRead = await handler(new Request("http://localhost/api/v1/repos/alice/secret"));
    expect(unauthRead.status).toBe(401);
    expect(unauthRead.headers.get("www-authenticate")).toContain("Basic");

    const unauthGit = await handler(
      new Request("http://localhost/alice/secret/info/refs?service=git-upload-pack"),
    );
    expect(unauthGit.status).toBe(401);

    const bobRead = await handler(
      new Request("http://localhost/api/v1/repos/alice/secret", {
        headers: { authorization: `Bearer ${bobTokenData.token}` },
      }),
    );
    expect(bobRead.status).toBe(403);

    const bearerRead = await handler(
      new Request("http://localhost/api/v1/repos/alice/secret", {
        headers: { authorization: `Bearer ${aliceTokenData.token}` },
      }),
    );
    expect(bearerRead.status).toBe(200);

    const tokenSchemeRead = await handler(
      new Request("http://localhost/api/v1/repos/alice/secret", {
        headers: { authorization: `token ${aliceTokenData.token}` },
      }),
    );
    expect(tokenSchemeRead.status).toBe(200);

    const basicCreds = btoa(`alice:${aliceTokenData.token}`);
    const basicGitRead = await handler(
      new Request("http://localhost/alice/secret/info/refs?service=git-upload-pack", {
        headers: { authorization: `Basic ${basicCreds}` },
      }),
    );
    expect(basicGitRead.status).toBe(200);
  });

  it("allows authenticated writes in strict mode after minting a token", async () => {
    const metadataStore = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* MetadataStore;
        yield* store.createUser({
          username: "alice",
          email: "alice@example.com",
          displayName: "Alice",
        });
        return store;
      }).pipe(Effect.provide(InMemoryMetadataStoreLive)),
    );
    const metadata = Layer.succeed(MetadataStore, metadataStore);
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forge = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive)),
    );
    const auth = TokenAuthServiceLive.pipe(Layer.provide(metadata));
    const app = makeForgeWebHandler(Layer.mergeAll(forge, git, auth, StrictAuthPolicyLive));
    disposers.push(app.dispose);

    const mintRes = await app.handler(
      jsonRequest("/api/v1/users/alice/tokens", {
        method: "POST",
        body: { name: "strict-cli" },
      }),
    );
    expect(mintRes.status).toBe(201);
    const { token } = (await mintRes.json()) as { token: string };

    expect(
      (
        await app.handler(
          jsonRequest("/api/v1/repos", {
            method: "POST",
            body: { owner: "alice", name: "strict-repo", autoInit: true },
          }),
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await app.handler(
          jsonRequest("/api/v1/repos", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: { owner: "alice", name: "strict-repo", autoInit: true },
          }),
        )
      ).status,
    ).toBe(201);

    expect(
      (
        await app.handler(
          new Request("http://localhost/alice/strict-repo/info/refs?service=git-receive-pack"),
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await app.handler(
          new Request("http://localhost/alice/strict-repo/info/refs?service=git-receive-pack", {
            headers: { authorization: `Basic ${btoa(`alice:${token}`)}` },
          }),
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await app.handler(
          jsonRequest("/api/v1/repos/alice/strict-repo/issues", {
            method: "POST",
            body: { title: "Blocked", authorUsername: "alice" },
          }),
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await app.handler(
          jsonRequest("/api/v1/repos/alice/strict-repo/issues", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: { title: "Allowed", authorUsername: "alice" },
          }),
        )
      ).status,
    ).toBe(201);
  });

  it("dispatches Git Protocol v2 on info/refs and git-upload-pack", async () => {
    const handler = createApp();

    await handler(
      jsonRequest("/api/v1/users", {
        method: "POST",
        body: { username: "alice", email: "alice@example.com" },
      }),
    );
    await handler(
      jsonRequest("/api/v1/repos", {
        method: "POST",
        body: { owner: "alice", name: "proto", autoInit: true },
      }),
    );

    const refsV2Res = await handler(
      new Request("http://localhost/alice/proto/info/refs?service=git-upload-pack", {
        headers: { "git-protocol": "version=2" },
      }),
    );
    expect(refsV2Res.status).toBe(200);
    const refsV2Text = await refsV2Res.text();
    expect(refsV2Text).toContain("version 2");
    expect(refsV2Text).toContain("ls-refs");

    const lsRefsBody = new Uint8Array([
      ...encodePktLine("command=ls-refs\n"),
      ...encodePktLine("agent=test/1.0\n"),
      ...FLUSH_PKT,
    ]);
    const uploadV2Res = await handler(
      new Request("http://localhost/alice/proto/git-upload-pack", {
        method: "POST",
        headers: {
          "git-protocol": "version=2",
          "content-type": "application/x-git-upload-pack-request",
        },
        body: lsRefsBody,
      }),
    );
    expect(uploadV2Res.status).toBe(200);
    const uploadV2Text = await uploadV2Res.text();
    expect(uploadV2Text).toContain("refs/heads/main");
  });

  it("serves commit diffs, PR diffs, PR reviews, branch protections, and archives", async () => {
    const metadata = InMemoryMetadataStoreLive;
    const gitLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(metadata, gitLayer, NoopWebhookDispatcherLive)),
    );
    const shared = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const git = yield* GitBackend;
        yield* forge.createUser({ username: "alice", email: "alice@example.com" });
        yield* forge.createUser({ username: "bob", email: "bob@example.com" });
        yield* forge.createRepo({ owner: "alice", name: "app", autoInit: true });
        yield* forge.addCollaborator("alice", "app", "bob", "write");
        const featureOid = yield* forge.commitFiles("alice", "app", {
          branch: "feature",
          files: {
            "README.md": "# app\n\nUpdated on feature branch.\n",
            "hello.ts": "export const hello = 'world';\n",
          },
          author: {
            name: "alice",
            email: "alice@example.com",
            timestamp: 1700000000,
            timezone: "+0000",
          },
          message: "Add hello.ts and update README\n",
        });
        return { forge, git, featureOid };
      }).pipe(Effect.provide(Layer.merge(forgeLayer, gitLayer))),
    );

    const app = makeForgeWebHandler(
      Layer.merge(Layer.succeed(ForgeService, shared.forge), Layer.succeed(GitBackend, shared.git)),
    );
    disposers.push(app.dispose);

    // Commit diff
    const commitDiffRes = await app.handler(
      new Request(`http://localhost/api/v1/repos/alice/app/commits/${shared.featureOid}/diff`),
    );
    expect(commitDiffRes.status).toBe(200);
    const commitDiffs = (await commitDiffRes.json()) as Array<{
      path: string;
      status: string;
      unifiedDiff: string;
    }>;
    expect(commitDiffs.some((d) => d.path === "hello.ts")).toBe(true);

    // Archive downloads (.tar.gz, .zip, ?format=zip, invalid format)
    const tarGzRes = await app.handler(
      new Request("http://localhost/api/v1/repos/alice/app/archive/main.tar.gz"),
    );
    expect(tarGzRes.status).toBe(200);
    expect(tarGzRes.headers.get("content-type")).toBe("application/gzip");
    expect(tarGzRes.headers.get("content-disposition")).toContain(".tar.gz");
    const tarGzBytes = new Uint8Array(await tarGzRes.arrayBuffer());
    expect(tarGzBytes[0]).toBe(0x1f);
    expect(tarGzBytes[1]).toBe(0x8b);

    const zipRes = await app.handler(
      new Request("http://localhost/api/v1/repos/alice/app/archive/feature.zip"),
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    expect(zipBytes[0]).toBe(0x50); // 'P'
    expect(zipBytes[1]).toBe(0x4b); // 'K'

    const zipQueryRes = await app.handler(
      new Request("http://localhost/api/v1/repos/alice/app/archive/main?format=zip"),
    );
    expect(zipQueryRes.status).toBe(200);
    expect(zipQueryRes.headers.get("content-type")).toBe("application/zip");

    const badFormatRes = await app.handler(
      new Request("http://localhost/api/v1/repos/alice/app/archive/main?format=rar"),
    );
    expect(badFormatRes.status).toBe(400);

    // Create PR and inspect PR diff
    const prRes = await app.handler(
      jsonRequest("/api/v1/repos/alice/app/pulls", {
        method: "POST",
        body: {
          title: "Add hello",
          authorUsername: "alice",
          headRef: "feature",
          baseRef: "main",
        },
      }),
    );
    expect(prRes.status).toBe(201);
    const pr = (await prRes.json()) as { number: number };

    const prDiffRes = await app.handler(
      new Request(`http://localhost/api/v1/repos/alice/app/pulls/${pr.number}/diff`),
    );
    expect(prDiffRes.status).toBe(200);
    const prDiffs = (await prDiffRes.json()) as Array<{ path: string; status: string }>;
    expect(prDiffs.some((d) => d.path === "hello.ts" && d.status === "added")).toBe(true);

    // Set branch protection requiring 1 approval on main
    const putBpRes = await app.handler(
      jsonRequest("/api/v1/repos/alice/app/branch_protections", {
        method: "PUT",
        body: { branchPattern: "main", requireApprovals: 1, allowForcePush: false },
      }),
    );
    expect(putBpRes.status).toBe(200);

    const listBpRes = await app.handler(
      new Request("http://localhost/api/v1/repos/alice/app/branch_protections"),
    );
    expect(listBpRes.status).toBe(200);
    const rules = (await listBpRes.json()) as Array<{ branchPattern: string }>;
    expect(rules.some((r) => r.branchPattern === "main")).toBe(true);

    // Merge blocked before approval
    const blockedMergeRes = await app.handler(
      jsonRequest(`/api/v1/repos/alice/app/pulls/${pr.number}/merge`, {
        method: "POST",
        body: { name: "alice", email: "alice@example.com" },
      }),
    );
    expect(blockedMergeRes.status).toBe(403);

    // Add approval review
    const reviewRes = await app.handler(
      jsonRequest(`/api/v1/repos/alice/app/pulls/${pr.number}/reviews`, {
        method: "POST",
        body: { authorUsername: "bob", state: "approved", body: "LGTM!" },
      }),
    );
    expect(reviewRes.status).toBe(201);

    const listReviewsRes = await app.handler(
      new Request(`http://localhost/api/v1/repos/alice/app/pulls/${pr.number}/reviews`),
    );
    expect(listReviewsRes.status).toBe(200);
    const reviews = (await listReviewsRes.json()) as Array<{ state: string }>;
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.state).toBe("approved");

    // Merge succeeds with squash strategy after approval
    const mergeRes = await app.handler(
      jsonRequest(`/api/v1/repos/alice/app/pulls/${pr.number}/merge`, {
        method: "POST",
        body: { name: "alice", email: "alice@example.com", strategy: "squash" },
      }),
    );
    expect(mergeRes.status).toBe(200);
    const merged = (await mergeRes.json()) as { pullRequest: { state: string } };
    expect(merged.pullRequest.state).toBe("merged");
  });

  it("handles Git LFS Batch API upload and download lifecycle", async () => {
    const handler = createApp({ withLfs: true });

    await handler(
      jsonRequest("/api/v1/users", {
        method: "POST",
        body: { username: "alice", email: "alice@example.com" },
      }),
    );
    await handler(
      jsonRequest("/api/v1/repos", {
        method: "POST",
        body: { owner: "alice", name: "assets", autoInit: true },
      }),
    );

    const payload = new TextEncoder().encode("large binary asset payload for lfs test");
    const oid = await sha256Hex(payload);

    // Upload batch request
    const uploadBatchRes = await handler(
      jsonRequest("/alice/assets/info/lfs/objects/batch", {
        method: "POST",
        body: { operation: "upload", objects: [{ oid, size: payload.byteLength }] },
      }),
    );
    expect(uploadBatchRes.status).toBe(200);
    expect(uploadBatchRes.headers.get("content-type")).toContain("application/vnd.git-lfs+json");
    const uploadBatch = (await uploadBatchRes.json()) as {
      transfer: string;
      objects: Array<{ oid: string; actions?: { upload?: { href: string } } }>;
    };
    expect(uploadBatch.transfer).toBe("basic");
    const uploadHref = uploadBatch.objects[0]?.actions?.upload?.href;
    expect(uploadHref).toBe(`http://localhost/alice/assets/info/lfs/objects/${oid}`);

    // PUT object to uploadHref
    const putRes = await handler(
      new Request(uploadHref ?? "", {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: payload,
      }),
    );
    expect(putRes.status).toBe(200);

    // Download batch request
    const downloadBatchRes = await handler(
      jsonRequest("/alice/assets/info/lfs/objects/batch", {
        method: "POST",
        body: { operation: "download", objects: [{ oid, size: payload.byteLength }] },
      }),
    );
    expect(downloadBatchRes.status).toBe(200);
    const downloadBatch = (await downloadBatchRes.json()) as {
      objects: Array<{ oid: string; actions?: { download?: { href: string } } }>;
    };
    const downloadHref = downloadBatch.objects[0]?.actions?.download?.href;
    expect(downloadHref).toBe(`http://localhost/alice/assets/info/lfs/objects/${oid}`);

    // GET object from downloadHref
    const getRes = await handler(new Request(downloadHref ?? ""));
    expect(getRes.status).toBe(200);
    const downloaded = new Uint8Array(await getRes.arrayBuffer());
    expect(downloaded).toEqual(payload);
  });

  it("handles organizations, teams, collaborators, and releases with asset upload/download", async () => {
    const handler = createApp();

    // Seed users
    expect(
      (
        await handler(
          jsonRequest("/api/v1/users", {
            method: "POST",
            body: { username: "alice", email: "alice@example.com" },
          }),
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await handler(
          jsonRequest("/api/v1/users", {
            method: "POST",
            body: { username: "bob", email: "bob@example.com" },
          }),
        )
      ).status,
    ).toBe(201);

    // Create, list, and fetch organization
    const createOrgRes = await handler(
      jsonRequest("/api/v1/orgs", {
        method: "POST",
        body: { name: "acme", displayName: "Acme Corp", description: "Acme engineering" },
      }),
    );
    expect(createOrgRes.status).toBe(201);
    const org = (await createOrgRes.json()) as { name: string; displayName: string };
    expect(org.name).toBe("acme");
    expect(org.displayName).toBe("Acme Corp");

    const listOrgsRes = await handler(new Request("http://localhost/api/v1/orgs"));
    expect(listOrgsRes.status).toBe(200);
    const orgs = (await listOrgsRes.json()) as Array<{ name: string }>;
    expect(orgs.some((o) => o.name === "acme")).toBe(true);

    const getOrgRes = await handler(new Request("http://localhost/api/v1/orgs/acme"));
    expect(getOrgRes.status).toBe(200);
    expect(((await getOrgRes.json()) as { name: string }).name).toBe("acme");

    // Create team, list teams, and add member
    const createTeamRes = await handler(
      jsonRequest("/api/v1/orgs/acme/teams", {
        method: "POST",
        body: { name: "maintainers", description: "Core maintainers", permission: "write" },
      }),
    );
    expect(createTeamRes.status).toBe(201);

    const listTeamsRes = await handler(new Request("http://localhost/api/v1/orgs/acme/teams"));
    expect(listTeamsRes.status).toBe(200);
    const teams = (await listTeamsRes.json()) as Array<{ name: string }>;
    expect(teams.some((t) => t.name === "maintainers")).toBe(true);

    const addMemberRes = await handler(
      new Request("http://localhost/api/v1/orgs/acme/teams/maintainers/members/bob", {
        method: "PUT",
      }),
    );
    expect(addMemberRes.status).toBe(200);
    const updatedTeam = (await addMemberRes.json()) as { members: Array<string> };
    expect(updatedTeam.members).toContain("bob");

    // Create repo and manage collaborators
    expect(
      (
        await handler(
          jsonRequest("/api/v1/repos", {
            method: "POST",
            body: { owner: "alice", name: "release-demo", autoInit: true },
          }),
        )
      ).status,
    ).toBe(201);

    const addCollabRes = await handler(
      jsonRequest("/api/v1/repos/alice/release-demo/collaborators/bob", {
        method: "PUT",
        body: { permission: "write" },
      }),
    );
    expect(addCollabRes.status).toBe(200);
    const collab = (await addCollabRes.json()) as { username: string; permission: string };
    expect(collab.username).toBe("bob");
    expect(collab.permission).toBe("write");

    const listCollabsRes = await handler(
      new Request("http://localhost/api/v1/repos/alice/release-demo/collaborators"),
    );
    expect(listCollabsRes.status).toBe(200);
    const collabs = (await listCollabsRes.json()) as Array<{ username: string }>;
    expect(collabs.some((c) => c.username === "bob")).toBe(true);

    // Create and list releases
    const createReleaseRes = await handler(
      jsonRequest("/api/v1/repos/alice/release-demo/releases", {
        method: "POST",
        body: {
          tagName: "v1.0.0",
          title: "Version 1.0.0",
          body: "Initial release notes",
          authorUsername: "alice",
        },
      }),
    );
    expect(createReleaseRes.status).toBe(201);
    const release = (await createReleaseRes.json()) as { id: string; tagName: string };
    expect(release.tagName).toBe("v1.0.0");

    const listReleasesRes = await handler(
      new Request("http://localhost/api/v1/repos/alice/release-demo/releases"),
    );
    expect(listReleasesRes.status).toBe(200);
    const releases = (await listReleasesRes.json()) as Array<{ tagName: string }>;
    expect(releases.some((r) => r.tagName === "v1.0.0")).toBe(true);

    // Upload and download binary release asset
    const assetBytes = new TextEncoder().encode("release-binary-artifact-v1.0.0");
    const uploadAssetRes = await handler(
      new Request(
        `http://localhost/api/v1/repos/alice/release-demo/releases/${release.id}/assets?name=demo-v1.0.0.bin`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: assetBytes,
        },
      ),
    );
    expect(uploadAssetRes.status).toBe(201);
    const uploadedAsset = (await uploadAssetRes.json()) as { name: string; size: number };
    expect(uploadedAsset.name).toBe("demo-v1.0.0.bin");
    expect(uploadedAsset.size).toBe(assetBytes.byteLength);

    const downloadAssetRes = await handler(
      new Request(
        `http://localhost/api/v1/repos/alice/release-demo/releases/${release.id}/assets/demo-v1.0.0.bin`,
      ),
    );
    expect(downloadAssetRes.status).toBe(200);
    expect(downloadAssetRes.headers.get("content-disposition")).toContain("demo-v1.0.0.bin");
    expect(new Uint8Array(await downloadAssetRes.arrayBuffer())).toEqual(assetBytes);
  });

  it("provisions customer repos and manages commit statuses", async () => {
    const handler = createApp();

    const provisionRes = await handler(
      jsonRequest("/api/v1/repos/provision", {
        method: "POST",
        body: {
          owner: "acme",
          name: "sf-config",
          description: "Customer config repo",
          files: {
            "config/account.json": '{"tier":"enterprise"}\n',
            ".forge/workflows/validate.yml":
              "name: Validate\non: [push]\njobs:\n  check:\n    runs-on: effect\n    steps:\n      - name: JSON\n        uses: effect/validate-json\n",
          },
          commitMessage: "Provision starter config\n",
        },
      }),
    );
    expect(provisionRes.status).toBe(201);
    const provisioned = (await provisionRes.json()) as {
      repo: { owner: string; name: string };
      commitOid: string;
    };
    expect(provisioned.repo.owner).toBe("acme");
    expect(provisioned.repo.name).toBe("sf-config");
    expect(provisioned.commitOid).toMatch(/^[0-9a-f]{40}$/);

    // Verify provisioned file exists in Git
    const blobRes = await handler(
      new Request(
        "http://localhost/api/v1/repos/acme/sf-config/blob/main?path=config/account.json",
      ),
    );
    expect(blobRes.status).toBe(200);
    expect(await blobRes.text()).toContain('"tier":"enterprise"');

    // Initially empty commit statuses
    const emptyStatusesRes = await handler(
      new Request(
        `http://localhost/api/v1/repos/acme/sf-config/commits/${provisioned.commitOid}/statuses`,
      ),
    );
    expect(emptyStatusesRes.status).toBe(200);
    expect(await emptyStatusesRes.json()).toEqual([]);

    // Post pending status
    const pendingRes = await handler(
      jsonRequest(`/api/v1/repos/acme/sf-config/commits/${provisioned.commitOid}/statuses`, {
        method: "POST",
        body: {
          context: "ci/validate",
          state: "pending",
          description: "Running validation",
        },
      }),
    );
    expect(pendingRes.status).toBe(201);
    const pending = (await pendingRes.json()) as { context: string; state: string };
    expect(pending.context).toBe("ci/validate");
    expect(pending.state).toBe("pending");

    // Update same context to success with targetUrl
    const successRes = await handler(
      jsonRequest(`/api/v1/repos/acme/sf-config/commits/${provisioned.commitOid}/statuses`, {
        method: "POST",
        body: {
          context: "ci/validate",
          state: "success",
          description: "All checks passed",
          targetUrl: "/acme/sf-config/actions/runs/run-1",
        },
      }),
    );
    expect(successRes.status).toBe(201);

    // List commit statuses
    const listRes = await handler(
      new Request(
        `http://localhost/api/v1/repos/acme/sf-config/commits/${provisioned.commitOid}/statuses`,
      ),
    );
    expect(listRes.status).toBe(200);
    const statuses = (await listRes.json()) as Array<{
      context: string;
      state: string;
      targetUrl: string | null;
    }>;
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.state).toBe("success");
    expect(statuses[0]?.targetUrl).toBe("/acme/sf-config/actions/runs/run-1");
  });

  it("handles /healthz, encrypted secrets CRUD, environments, deployments, and audit logs", async () => {
    const handler = createApp();

    // Health check
    const healthRes = await handler(new Request("http://localhost/healthz"));
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      service: string;
      timestamp: string;
    };
    expect(health.status).toBe("ok");
    expect(health.service).toBe("effect-forge");
    expect(health.timestamp).toBeTruthy();

    // Provision repo
    const provRes = await handler(
      jsonRequest("/api/v1/repos/provision", {
        method: "POST",
        body: {
          owner: "acme",
          name: "factory",
          files: { "config/app.json": '{"ok":true}\n' },
        },
      }),
    );
    expect(provRes.status).toBe(201);
    const { commitOid } = (await provRes.json()) as { commitOid: string };

    // Set encrypted secret
    const secretVal = "super-secret-token-xyz-987";
    const putSecretRes = await handler(
      jsonRequest("/api/v1/repos/acme/factory/secrets/SF_API_TOKEN", {
        method: "PUT",
        body: { value: secretVal, actor: "alice" },
      }),
    );
    expect(putSecretRes.status).toBe(200);
    const putSecretText = await putSecretRes.text();
    expect(putSecretText).not.toContain(secretVal);
    expect(JSON.parse(putSecretText)).toMatchObject({ name: "SF_API_TOKEN" });

    // List secrets returns metadata only — never plaintext values
    const listSecretsRes = await handler(
      new Request("http://localhost/api/v1/repos/acme/factory/secrets"),
    );
    expect(listSecretsRes.status).toBe(200);
    const listSecretsText = await listSecretsRes.text();
    expect(listSecretsText).not.toContain(secretVal);
    const secretList = JSON.parse(listSecretsText) as Array<{ name: string }>;
    expect(secretList.some((s) => s.name === "SF_API_TOKEN")).toBe(true);

    // Delete secret
    const delSecretRes = await handler(
      new Request("http://localhost/api/v1/repos/acme/factory/secrets/SF_API_TOKEN", {
        method: "DELETE",
      }),
    );
    expect(delSecretRes.status).toBe(204);

    const listAfterDel = (await (
      await handler(new Request("http://localhost/api/v1/repos/acme/factory/secrets"))
    ).json()) as Array<{ name: string }>;
    expect(listAfterDel).toHaveLength(0);

    // Upsert and list environments
    const putEnvRes = await handler(
      jsonRequest("/api/v1/repos/acme/factory/environments/production", {
        method: "PUT",
        body: { requireApproval: true, reviewers: ["alice"] },
      }),
    );
    expect(putEnvRes.status).toBe(200);

    const listEnvsRes = await handler(
      new Request("http://localhost/api/v1/repos/acme/factory/environments"),
    );
    expect(listEnvsRes.status).toBe(200);
    const envs = (await listEnvsRes.json()) as Array<{ name: string; requireApproval: boolean }>;
    expect(envs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "production", requireApproval: true }),
      ]),
    );

    // Create gated deployment -> pending_approval
    const createDepRes = await handler(
      jsonRequest("/api/v1/repos/acme/factory/deployments", {
        method: "POST",
        body: {
          environment: "production",
          commitOid,
          ref: "refs/heads/main",
          requestedBy: "agent-bot",
          actorType: "agent",
          summary: "Deploy config update",
        },
      }),
    );
    expect(createDepRes.status).toBe(201);
    const createdDep = (await createDepRes.json()) as { id: string; status: string };
    expect(createdDep.status).toBe("pending_approval");

    // Approve deployment -> success
    const approveRes = await handler(
      jsonRequest(`/api/v1/repos/acme/factory/deployments/${createdDep.id}/approve`, {
        method: "POST",
        body: { approver: "alice", summary: "Approved for prod" },
      }),
    );
    expect(approveRes.status).toBe(200);
    const approvedDep = (await approveRes.json()) as { status: string; approvedBy: string };
    expect(approvedDep.status).toBe("success");
    expect(approvedDep.approvedBy).toBe("alice");

    // Rollback deployment -> rolled_back
    const rollbackRes = await handler(
      jsonRequest(`/api/v1/repos/acme/factory/deployments/${createdDep.id}/rollback`, {
        method: "POST",
        body: { actor: "alice", summary: "Reverting change" },
      }),
    );
    expect(rollbackRes.status).toBe(200);
    const rolledBackDep = (await rollbackRes.json()) as { status: string };
    expect(rolledBackDep.status).toBe("rolled_back");

    // List deployments
    const listDepsRes = await handler(
      new Request("http://localhost/api/v1/repos/acme/factory/deployments?environment=production"),
    );
    expect(listDepsRes.status).toBe(200);
    const deps = (await listDepsRes.json()) as Array<{ id: string }>;
    expect(deps.some((d) => d.id === createdDep.id)).toBe(true);

    // Audit log has recorded entries
    const auditRes = await handler(new Request("http://localhost/api/v1/repos/acme/factory/audit"));
    expect(auditRes.status).toBe(200);
    const auditEntries = (await auditRes.json()) as Array<{ action: string }>;
    const actions = auditEntries.map((e) => e.action);
    expect(actions).toContain("secret.set");
    expect(actions).toContain("deployment.created");
    expect(actions).toContain("deployment.approved");
    expect(actions).toContain("deployment.rolled_back");
  });

  it("returns 400 ForgeValidationError for invalid JSON or schema-invalid payloads", async () => {
    const handler = createApp();

    // Missing required `name` on POST /api/v1/repos
    const missingRepoName = await handler(
      jsonRequest("/api/v1/repos", {
        method: "POST",
        body: { owner: "alice" },
      }),
    );
    expect(missingRepoName.status).toBe(400);
    const missingRepoErr = (await missingRepoName.json()) as { error: string; message: string };
    expect(missingRepoErr.error).toBe("ForgeValidationError");

    // Missing required `owner` on POST /api/v1/repos/provision
    const missingProvisionOwner = await handler(
      jsonRequest("/api/v1/repos/provision", {
        method: "POST",
        body: { name: "sf-config", files: { "a.json": "{}" } },
      }),
    );
    expect(missingProvisionOwner.status).toBe(400);
    const missingProvisionErr = (await missingProvisionOwner.json()) as { error: string };
    expect(missingProvisionErr.error).toBe("ForgeValidationError");

    // Malformed JSON syntax
    const malformedJson = await handler(
      new Request("http://localhost/api/v1/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not valid json",
      }),
    );
    expect(malformedJson.status).toBe(400);
    const malformedErr = (await malformedJson.json()) as { error: string };
    expect(malformedErr.error).toBe("ForgeValidationError");
  });
});
