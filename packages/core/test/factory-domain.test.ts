import {
  buildPack,
  concatBytes,
  encodeCommit,
  encodePktLine,
  encodeTree,
  FLUSH_PKT,
  hashGitObject,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  AuthService,
  ForgeService,
  ForgeServiceLive,
  hashPassword,
  InMemoryCollaborationStoreLive,
  InMemoryCommitStatusStoreLive,
  InMemoryMetadataStoreLive,
  InMemoryMultiTenantStoreLive,
  makeHttpWebhookDispatcherLive,
  NoopWebhookDispatcherLive,
  signWebhookPayload,
  TokenAuthServiceLive,
  verifyPassword,
} from "../src/index.js";

const makeTestLayer = (fetchImpl?: typeof globalThis.fetch) => {
  const metadata = InMemoryMetadataStoreLive;
  const collab = InMemoryCollaborationStoreLive;
  const multiTenant = InMemoryMultiTenantStoreLive;
  const commitStatuses = InMemoryCommitStatusStoreLive;
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const auth = TokenAuthServiceLive.pipe(Layer.provide(metadata));
  const webhooks = fetchImpl
    ? makeHttpWebhookDispatcherLive({ fetch: fetchImpl, maxRetries: 0 }).pipe(
        Layer.provide(metadata),
      )
    : NoopWebhookDispatcherLive;
  const forge = ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(metadata, git, webhooks, collab, multiTenant, commitStatuses, auth),
    ),
  );
  return Layer.merge(forge, auth);
};

describe("@effect-forge/core Phase 10 account factory domain", () => {
  const author = {
    name: "alice",
    email: "alice@example.com",
    timestamp: 1733260800,
    timezone: "+0000",
  };

  it("supports PBKDF2-SHA256 password hashing, Basic auth (password + token), updateUser, token CRUD, and accessible repos", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          const auth = yield* AuthService;

          const pwHash = yield* hashPassword("s3cr3t-pass!");
          const okPw = yield* verifyPassword("s3cr3t-pass!", pwHash);
          const badPw = yield* verifyPassword("wrong", pwHash);

          yield* forge.createUser({
            username: "bot",
            email: "bot@example.com",
            passwordHash: pwHash,
          });
          yield* forge.createUser({
            username: "admin",
            email: "admin@example.com",
            isAdmin: true,
          });

          const updated = yield* forge.updateUser("bot", {
            displayName: "Factory Bot",
            email: "factory-bot@example.com",
          });

          // Basic auth with password
          const authedByPw = yield* forge.authenticateBasic("bot", "s3cr3t-pass!");
          const authedHeader = yield* auth.authenticate(`Basic ${btoa("bot:s3cr3t-pass!")}`);
          const badAuth = yield* Effect.exit(forge.authenticateBasic("bot", "wrong"));

          // Token CRUD + Basic auth with token
          const tok = yield* forge.createAccessToken("bot", "ci-token", ["all"]);
          const authedByToken = yield* forge.authenticateBasic("bot", tok.token);
          const tokensBefore = yield* forge.listAccessTokens("bot");
          yield* forge.deleteAccessToken("bot", tok.record.id);
          const tokensAfter = yield* forge.listAccessTokens("bot");

          // Accessible repos (owned + collaborator)
          yield* forge.createRepo({ owner: "bot", name: "own-repo" });
          yield* forge.createRepo({ owner: "admin", name: "shared-repo", isPrivate: true });
          yield* forge.createRepo({ owner: "admin", name: "private-other", isPrivate: true });
          yield* forge.addCollaborator("admin", "shared-repo", "bot", "write");
          const accessible = yield* forge.listAccessibleRepos("bot");

          return {
            okPw,
            badPw,
            updated,
            authedByPw,
            authedHeader,
            badAuth,
            authedByToken,
            tokensBefore,
            tokensAfter,
            accessible,
          };
        }),
        layer,
      ),
    );

    expect(res.okPw).toBe(true);
    expect(res.badPw).toBe(false);
    expect(res.updated.displayName).toBe("Factory Bot");
    expect(res.authedByPw.username).toBe("bot");
    expect(res.authedHeader.username).toBe("bot");
    expect(res.badAuth._tag).toBe("Failure");
    expect(res.authedByToken.username).toBe("bot");
    expect(res.tokensBefore).toHaveLength(1);
    expect(res.tokensAfter).toHaveLength(0);
    expect(res.accessible.map((r) => r.name).sort()).toEqual(["own-repo", "shared-repo"]);
  });

  it("enforces full branch protection (push block, status check globs, official/stale reviews, merge whitelist) and keeps head branch", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;

          yield* forge.createUser({ username: "owner", email: "o@example.com" });
          yield* forge.createUser({ username: "alice", email: "a@example.com" });
          yield* forge.createUser({ username: "outsider", email: "x@example.com" });
          yield* forge.createRepo({ owner: "owner", name: "acct", autoInit: true });
          yield* forge.addCollaborator("owner", "acct", "alice", "write");

          // Create feature branch BEFORE protecting main
          const headOid1 = yield* forge.commitFiles("owner", "acct", {
            branch: "agent/work",
            files: { "account.json": '{"v":1}\n' },
            author,
            message: "Work v1\n",
          });

          // Protect main with full branch protection rules
          yield* forge.setBranchProtection("owner", "acct", {
            branchPattern: "main",
            requireApprovals: 1,
            enablePush: false,
            enableStatusCheck: true,
            statusCheckContexts: ["ci / *"],
            blockOnRejectedReviews: true,
            dismissStaleApprovals: true,
            enableMergeWhitelist: true,
            mergeWhitelistUsernames: ["alice"],
          });

          // Direct commitFiles to protected main must fail
          const blockedDirectCommit = yield* Effect.exit(
            forge.commitFiles("owner", "acct", {
              branch: "main",
              files: { "sneak.txt": "no\n" },
              author,
              message: "Direct commit\n",
            }),
          );

          // Direct gitReceivePack to protected main must also fail
          const mainCommits = yield* forge.listCommits("owner", "acct", "main", 1);
          const baseOid = mainCommits[0]!.oid;
          const blob = yield* hashGitObject("blob", new TextEncoder().encode("push\n"));
          const tree = yield* hashGitObject(
            "tree",
            encodeTree([{ mode: "100644", name: "push.txt", oid: blob.oid }]),
          );
          const commit = yield* hashGitObject(
            "commit",
            encodeCommit({
              tree: tree.oid,
              parents: [baseOid],
              author,
              committer: author,
              message: "Direct push\n",
            }),
          );
          const pack = yield* buildPack([blob, tree, commit]);
          const pushBody = concatBytes([
            encodePktLine(`${baseOid} ${commit.oid} refs/heads/main\0report-status\n`),
            FLUSH_PKT,
            pack,
          ]);
          const blockedPush = yield* Effect.exit(forge.gitReceivePack("owner", "acct", pushBody));

          const pr = yield* forge.createPullRequest("owner", "acct", {
            title: "Agent update",
            authorUsername: "owner",
            headRef: "agent/work",
            baseRef: "main",
          });

          // Self-approval refused
          const selfApprove = yield* Effect.exit(
            forge.addPullRequestReview("owner", "acct", pr.number, {
              authorUsername: "owner",
              state: "approved",
            }),
          );

          // Empty changes_requested body refused
          const emptyReject = yield* Effect.exit(
            forge.addPullRequestReview("owner", "acct", pr.number, {
              authorUsername: "alice",
              state: "changes_requested",
              body: "   ",
            }),
          );

          // Non-official reviewer approval doesn't satisfy requireApprovals
          const outsiderReview = yield* forge.addPullRequestReview("owner", "acct", pr.number, {
            authorUsername: "outsider",
            state: "approved",
          });
          yield* forge.setCommitStatus("owner", "acct", headOid1, {
            context: "ci / validate (pull_request)",
            state: "success",
          });
          const blockedUnofficial = yield* Effect.exit(
            forge.mergePullRequest("owner", "acct", pr.number, author, { mergedBy: "alice" }),
          );

          // Alice (official) approves -> then push new commit -> stale approval dismissed!
          const aliceRev1 = yield* forge.addPullRequestReview("owner", "acct", pr.number, {
            authorUsername: "alice",
            state: "approved",
          });
          const headOid2 = yield* forge.commitFiles("owner", "acct", {
            branch: "agent/work",
            files: { "account.json": '{"v":2}\n' },
            author,
            message: "Work v2\n",
          });
          const reviewsAfterPush = yield* forge.listPullRequestReviews("owner", "acct", pr.number);

          // Blocked because status check not yet reported on headOid2 & approval dismissed
          const blockedAfterPush = yield* Effect.exit(
            forge.mergePullRequest("owner", "acct", pr.number, author, { mergedBy: "alice" }),
          );

          // Report CI success on headOid2 + fresh approval by alice
          yield* forge.setCommitStatus("owner", "acct", headOid2, {
            context: "ci / validate (pull_request)",
            state: "success",
          });
          yield* forge.addPullRequestReview("owner", "acct", pr.number, {
            authorUsername: "alice",
            state: "approved",
          });

          // Non-whitelisted merger blocked
          const blockedWhitelist = yield* Effect.exit(
            forge.mergePullRequest("owner", "acct", pr.number, author, { mergedBy: "owner" }),
          );

          // Whitelisted merger succeeds and keeps head branch!
          const merged = yield* forge.mergePullRequest("owner", "acct", pr.number, author, {
            mergedBy: "alice",
          });
          const branchesAfterMerge = yield* forge.listBranches("owner", "acct");

          return {
            blockedDirectCommit,
            blockedPush,
            selfApprove,
            emptyReject,
            outsiderReview,
            blockedUnofficial,
            aliceRev1,
            reviewsAfterPush,
            blockedAfterPush,
            blockedWhitelist,
            merged,
            branchesAfterMerge,
          };
        }),
        layer,
      ),
    );

    expect(res.blockedDirectCommit._tag).toBe("Failure");
    expect(res.blockedPush._tag).toBe("Failure");
    expect(res.selfApprove._tag).toBe("Failure");
    expect(res.emptyReject._tag).toBe("Failure");
    expect(res.outsiderReview.official).toBe(false);
    expect(res.blockedUnofficial._tag).toBe("Failure");
    expect(res.aliceRev1.official).toBe(true);
    expect(res.reviewsAfterPush.find((r) => r.id === res.aliceRev1.id)?.dismissed).toBe(true);
    expect(res.blockedAfterPush._tag).toBe("Failure");
    expect(res.blockedWhitelist._tag).toBe("Failure");
    expect(res.merged.pullRequest.state).toBe("merged");
    expect(res.merged.pullRequest.mergedBy).toBe("alice");
    expect(res.branchesAfterMerge.some((b) => b.name === "refs/heads/agent/work")).toBe(true);
  });

  it("delivers system webhooks to loopback with HMAC-SHA256 headers for repos created later", async () => {
    const delivered: Array<{
      url: string;
      forgeEvent: string | null;
      forgeHexSig: string | null;
      forgeSig: string | null;
      body: string;
    }> = [];

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      delivered.push({
        url: typeof input === "string" ? input : input.toString(),
        forgeEvent: headers.get("X-Forge-Event"),
        forgeHexSig: headers.get("X-Forge-Signature"),
        forgeSig: headers.get("X-Forge-Signature-256"),
        body: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    };

    const layer = makeTestLayer(fakeFetch);
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;

          const hook = yield* forge.createSystemWebhook({
            url: "http://127.0.0.1:4321/hooks/forge",
            events: ["issues.opened"],
            secret: "hook-secret-xyz",
          });
          const updated = yield* forge.updateSystemWebhook(hook.id, {
            events: ["issues.opened", "push"],
          });
          const hooks = yield* forge.listSystemWebhooks();

          // Repo created AFTER system webhook registration
          yield* forge.createRepo({ owner: "acme", name: "new-acct", autoInit: true });
          yield* forge.createIssue("acme", "new-acct", {
            title: "Ping system hook",
            authorUsername: "acme",
          });

          const expectedSig = yield* signWebhookPayload(
            "hook-secret-xyz",
            delivered[0]?.body ?? "",
          );
          return { hook, updated, hooks, expectedSig };
        }),
        layer,
      ),
    );

    expect(res.hooks).toHaveLength(1);
    expect(res.updated.events).toEqual(["issues.opened", "push"]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.url).toBe("http://127.0.0.1:4321/hooks/forge");
    expect(delivered[0]?.forgeEvent).toBe("issues.opened");
    expect(delivered[0]?.forgeSig).toBe(res.expectedSig);
    expect(delivered[0]?.forgeHexSig).toBe(res.expectedSig.replace(/^sha256=/, ""));
  });
});
