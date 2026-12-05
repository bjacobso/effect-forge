import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  ActionsService,
  ActionsServiceLive,
  ActionsStore,
  makeEffectStepRunnerLayer,
  type StepLog,
  type WorkflowRun,
} from "@effect-forge/actions";
import { AgentService, AgentServiceLive } from "@effect-forge/agents";
import {
  AuditStore,
  BlobStore,
  CollaborationStore,
  CommitStatusStore,
  EnvironmentStore,
  type ForgeGitEvent,
  ForgeService,
  ForgeServiceLive,
  MetadataStore,
  MultiTenantStore,
  NoopWebhookDispatcherLive,
  SecretsStore,
} from "@effect-forge/core";
import { FederationStore } from "@effect-forge/federation";
import {
  buildPack,
  concatBytes,
  encodeCommit,
  encodePktLine,
  encodeTree,
  FLUSH_PKT,
  GitBackend,
  GitObjectStore,
  GitRefStore,
  hashGitObject,
  parsePktLines,
  ZERO_OID,
} from "@effect-forge/git";
import { PackageIndexStore } from "@effect-forge/registry";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  type CloudflareQueueLike,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type DurableObjectNamespaceLike,
  handleActionRunnerDurableObjectRequest,
  handleActionsQueueBatch,
  handleAgentSessionDurableObjectRequest,
  handleRepoDurableObjectRequest,
  makeActionRunnerDoGitEventDispatcherLayer,
  makeAgentSessionDoLayer,
  makeD1ActionsStoreLayer,
  makeD1AgentStoreLayer,
  makeD1AuditStoreLayer,
  makeD1CollaborationStoreLayer,
  makeD1CommitStatusStoreLayer,
  makeD1EnvironmentStoreLayer,
  makeD1FederationStoreLayer,
  makeD1MetadataStoreLayer,
  makeD1MultiTenantStoreLayer,
  makeD1PackageIndexStoreLayer,
  makeD1SecretsStoreLayer,
  makeDurableObjectGitBackendLayer,
  makeQueueGitEventDispatcherLayer,
  makeR2BlobStoreLayer,
  makeR2GitObjectStoreLayer,
  makeSqlGitRefStoreLayer,
  migrateAllD1Schemas,
  migrateD1CollabSchema,
  migrateD1Schema,
  type R2BucketLike,
  type SqlStorageLike,
} from "../src/index.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toSqlParams = (values: ReadonlyArray<unknown>): Array<SQLInputValue> =>
  values.map((v) => (v === undefined ? null : (v as SQLInputValue)));

const createMockD1 = (): { readonly db: D1DatabaseLike; readonly close: () => void } => {
  const sqlite = new DatabaseSync(":memory:");

  const makeStmt = (query: string, bound: ReadonlyArray<unknown>): D1PreparedStatementLike => ({
    bind: (...values) => makeStmt(query, values),
    first: async <T = Record<string, unknown>>(colName?: string): Promise<T | null> => {
      const row = sqlite.prepare(query).get(...toSqlParams(bound)) as
        | Record<string, unknown>
        | undefined;
      if (row === undefined) return null;
      if (colName !== undefined) return (row[colName] ?? null) as T | null;
      return row as T;
    },
    all: async <T = Record<string, unknown>>() => {
      const rows = sqlite.prepare(query).all(...toSqlParams(bound)) as Array<T>;
      return { results: rows };
    },
    run: async () => {
      sqlite.prepare(query).run(...toSqlParams(bound));
      return { success: true };
    },
  });

  return {
    db: {
      prepare: (query) => makeStmt(query, []),
      exec: async (query) => {
        sqlite.exec(query);
      },
    },
    close: () => {
      sqlite.close();
    },
  };
};

interface StoredR2Entry {
  readonly data: Uint8Array;
  readonly httpMetadata?: { readonly contentType?: string | undefined } | undefined;
  readonly customMetadata?: Readonly<Record<string, string>> | undefined;
}

const createMockR2Bucket = (): R2BucketLike => {
  const store = new Map<string, StoredR2Entry>();

  return {
    get: async (key) => {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        arrayBuffer: async () => entry.data.slice().buffer,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      };
    },
    head: async (key) => (store.has(key) ? { key } : null),
    put: async (key, value, options) => {
      const data =
        typeof value === "string"
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      store.set(key, {
        data,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      });
    },
    delete: async (key) => {
      store.delete(key);
    },
  };
};

const createMockSqlStorage = (): { readonly sql: SqlStorageLike; readonly close: () => void } => {
  const sqlite = new DatabaseSync(":memory:");

  return {
    sql: {
      exec: <T = Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
        const trimmed = query.trim();
        if (bindings.length === 0 && !/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
          sqlite.exec(query);
          return { toArray: () => [] as Array<T> };
        }
        const stmt = sqlite.prepare(query);
        if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
          const rows = stmt.all(...toSqlParams(bindings)) as Array<T>;
          return { toArray: () => rows };
        }
        stmt.run(...toSqlParams(bindings));
        return { toArray: () => [] as Array<T> };
      },
    },
    close: () => {
      sqlite.close();
    },
  };
};

const createMockDurableObjectNamespace = (
  bucket: R2BucketLike,
): { readonly ns: DurableObjectNamespaceLike; readonly closeAll: () => void } => {
  const instances = new Map<string, ReturnType<typeof createMockSqlStorage>>();

  const getInstance = (name: string) => {
    let instance = instances.get(name);
    if (!instance) {
      instance = createMockSqlStorage();
      instances.set(name, instance);
    }
    return instance;
  };

  return {
    ns: {
      idFromName: (name) => name,
      get: (id) => {
        const name = String(id);
        return {
          fetch: (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            return handleRepoDurableObjectRequest(getInstance(name).sql, bucket, request);
          },
        };
      },
    },
    closeAll: () => {
      for (const inst of instances.values()) {
        inst.close();
      }
      instances.clear();
    },
  };
};

describe("D1MetadataStore", () => {
  it("migrates schema and supports full CRUD for users, repos, issues, PRs, comments, tokens, and webhooks", async () => {
    const { db, close } = createMockD1();
    try {
      await Effect.runPromise(migrateD1Schema(db));
      // Running migration a second time should be idempotent
      await Effect.runPromise(migrateD1Schema(db));

      const layer = makeD1MetadataStoreLayer(db);
      const run = <A, E>(eff: Effect.Effect<A, E, MetadataStore>) =>
        Effect.runPromise(Effect.provide(eff, layer));
      const runExit = <A, E>(eff: Effect.Effect<A, E, MetadataStore>) =>
        Effect.runPromiseExit(Effect.provide(eff, layer));

      // Users
      const alice = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.createUser({
            username: "Alice",
            email: "alice@example.com",
            displayName: "Alice Dev",
            isAdmin: true,
          }),
        ),
      );
      expect(alice.username).toBe("Alice");
      expect(alice.displayName).toBe("Alice Dev");
      expect(alice.isAdmin).toBe(true);

      const aliceByName = await run(
        Effect.flatMap(MetadataStore, (s) => s.getUserByUsername("alice")),
      );
      expect(aliceByName.id).toBe(alice.id);

      const aliceById = await run(Effect.flatMap(MetadataStore, (s) => s.getUserById(alice.id)));
      expect(aliceById.email).toBe("alice@example.com");

      const bob = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.createUser({ username: "bob", email: "bob@example.com" }),
        ),
      );
      expect(bob.displayName).toBe("bob");
      expect(bob.isAdmin).toBe(false);

      const allUsers = await run(Effect.flatMap(MetadataStore, (s) => s.listUsers()));
      expect(allUsers.map((u) => u.username)).toEqual(["Alice", "bob"]);

      // Duplicate user conflict (case-insensitive)
      const dupUserExit = await runExit(
        Effect.flatMap(MetadataStore, (s) =>
          s.createUser({ username: "ALICE", email: "other@example.com" }),
        ),
      );
      expect(Exit.isFailure(dupUserExit)).toBe(true);
      if (Exit.isFailure(dupUserExit)) {
        expect(String(dupUserExit.cause)).toContain("ForgeConflictError");
      }

      // Missing user not-found
      const missingUserExit = await runExit(
        Effect.flatMap(MetadataStore, (s) => s.getUserByUsername("nobody")),
      );
      expect(Exit.isFailure(missingUserExit)).toBe(true);
      if (Exit.isFailure(missingUserExit)) {
        expect(String(missingUserExit.cause)).toContain("ForgeNotFoundError");
      }

      const missingUserIdExit = await runExit(
        Effect.flatMap(MetadataStore, (s) => s.getUserById("nonexistent-id")),
      );
      expect(Exit.isFailure(missingUserIdExit)).toBe(true);

      // Repositories
      const repo = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.createRepo({
            owner: "Alice",
            name: "Effect-Forge",
            description: "Git forge on Effect",
            defaultBranch: "main",
            isPrivate: true,
          }),
        ),
      );
      expect(repo.isPrivate).toBe(true);
      expect(repo.defaultBranch).toBe("main");

      const fetchedRepo = await run(
        Effect.flatMap(MetadataStore, (s) => s.getRepo("alice", "effect-forge")),
      );
      expect(fetchedRepo.id).toBe(repo.id);

      const repos = await run(Effect.flatMap(MetadataStore, (s) => s.listReposByOwner("alice")));
      expect(repos).toHaveLength(1);
      expect(repos[0]?.name).toBe("Effect-Forge");

      // Duplicate repo conflict
      const dupRepoExit = await runExit(
        Effect.flatMap(MetadataStore, (s) =>
          s.createRepo({ owner: "alice", name: "effect-forge" }),
        ),
      );
      expect(Exit.isFailure(dupRepoExit)).toBe(true);
      if (Exit.isFailure(dupRepoExit)) {
        expect(String(dupRepoExit.cause)).toContain("ForgeConflictError");
      }

      // Missing repo not-found
      const missingRepoExit = await runExit(
        Effect.flatMap(MetadataStore, (s) => s.getRepo("alice", "missing")),
      );
      expect(Exit.isFailure(missingRepoExit)).toBe(true);
      if (Exit.isFailure(missingRepoExit)) {
        expect(String(missingRepoExit.cause)).toContain("ForgeNotFoundError");
      }

      // Issues (counter #1, #2)
      const issue1 = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.createIssue({
            repoId: repo.id,
            title: "First issue",
            body: "Details here",
            authorUsername: "Alice",
            labels: ["bug", "d1"],
          }),
        ),
      );
      expect(issue1.number).toBe(1);
      expect(issue1.state).toBe("open");
      expect(issue1.labels).toEqual(["bug", "d1"]);

      const issue2 = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.createIssue({
            repoId: repo.id,
            title: "Second issue",
            authorUsername: "bob",
          }),
        ),
      );
      expect(issue2.number).toBe(2);

      const updatedIssue1 = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.updateIssue(repo.id, 1, {
            title: "First issue (fixed)",
            state: "closed",
            labels: ["resolved"],
          }),
        ),
      );
      expect(updatedIssue1.title).toBe("First issue (fixed)");
      expect(updatedIssue1.state).toBe("closed");
      expect(updatedIssue1.labels).toEqual(["resolved"]);

      const openIssues = await run(
        Effect.flatMap(MetadataStore, (s) => s.listIssues(repo.id, "open")),
      );
      expect(openIssues.map((i) => i.number)).toEqual([2]);

      const allIssues = await run(Effect.flatMap(MetadataStore, (s) => s.listIssues(repo.id)));
      expect(allIssues.map((i) => i.number)).toEqual([2, 1]);

      const fetchedIssue = await run(Effect.flatMap(MetadataStore, (s) => s.getIssue(repo.id, 1)));
      expect(fetchedIssue.state).toBe("closed");

      const missingIssueExit = await runExit(
        Effect.flatMap(MetadataStore, (s) => s.getIssue(repo.id, 999)),
      );
      expect(Exit.isFailure(missingIssueExit)).toBe(true);

      const missingIssueUpdateExit = await runExit(
        Effect.flatMap(MetadataStore, (s) => s.updateIssue(repo.id, 999, { state: "closed" })),
      );
      expect(Exit.isFailure(missingIssueUpdateExit)).toBe(true);

      // Pull requests (shares repo counter -> #3)
      const pr = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.createPullRequest({
            repoId: repo.id,
            title: "Add feature",
            body: "Implements feature X",
            authorUsername: "bob",
            headRef: "feature-x",
            baseRef: "main",
          }),
        ),
      );
      expect(pr.number).toBe(3);
      expect(pr.state).toBe("open");
      expect(pr.mergeCommitOid).toBeNull();

      const mergedPr = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.updatePullRequest(repo.id, 3, {
            state: "merged",
            mergeCommitOid: "a".repeat(40),
          }),
        ),
      );
      expect(mergedPr.state).toBe("merged");
      expect(mergedPr.mergeCommitOid).toBe("a".repeat(40));

      const fetchedPr = await run(
        Effect.flatMap(MetadataStore, (s) => s.getPullRequest(repo.id, 3)),
      );
      expect(fetchedPr.mergeCommitOid).toBe("a".repeat(40));

      const mergedPrs = await run(
        Effect.flatMap(MetadataStore, (s) => s.listPullRequests(repo.id, "merged")),
      );
      expect(mergedPrs).toHaveLength(1);

      const openPrs = await run(
        Effect.flatMap(MetadataStore, (s) => s.listPullRequests(repo.id, "open")),
      );
      expect(openPrs).toHaveLength(0);

      const missingPrExit = await runExit(
        Effect.flatMap(MetadataStore, (s) => s.getPullRequest(repo.id, 42)),
      );
      expect(Exit.isFailure(missingPrExit)).toBe(true);

      // Comments
      const c1 = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.addComment({
            repoId: repo.id,
            targetType: "issue",
            targetNumber: 1,
            authorUsername: "bob",
            body: "Looks good!",
          }),
        ),
      );
      expect(c1.body).toBe("Looks good!");

      await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.addComment({
            repoId: repo.id,
            targetType: "pull",
            targetNumber: 3,
            authorUsername: "Alice",
            body: "Ship it!",
          }),
        ),
      );

      const issueComments = await run(
        Effect.flatMap(MetadataStore, (s) => s.listComments(repo.id, "issue", 1)),
      );
      expect(issueComments).toHaveLength(1);
      expect(issueComments[0]?.authorUsername).toBe("bob");

      const prComments = await run(
        Effect.flatMap(MetadataStore, (s) => s.listComments(repo.id, "pull", 3)),
      );
      expect(prComments).toHaveLength(1);
      expect(prComments[0]?.body).toBe("Ship it!");

      // Access tokens
      const tokenRecord = {
        id: "tok-1",
        userId: alice.id,
        name: "ci-token",
        tokenHash: "sha256-deadbeef",
        scopes: ["repo", "write:user"],
        createdAt: new Date().toISOString(),
      };
      await run(Effect.flatMap(MetadataStore, (s) => s.saveAccessToken(tokenRecord)));

      const foundToken = await run(
        Effect.flatMap(MetadataStore, (s) => s.findAccessTokenByHash("sha256-deadbeef")),
      );
      expect(foundToken).toEqual(tokenRecord);

      const missingToken = await run(
        Effect.flatMap(MetadataStore, (s) => s.findAccessTokenByHash("unknown-hash")),
      );
      expect(missingToken).toBeUndefined();

      // Webhooks
      const hook = await run(
        Effect.flatMap(MetadataStore, (s) =>
          s.createWebhook(repo.id, "https://hooks.example.com/forge", ["push", "pull_request"]),
        ),
      );
      expect(hook.active).toBe(true);
      expect(hook.events).toEqual(["push", "pull_request"]);

      const hooks = await run(Effect.flatMap(MetadataStore, (s) => s.listWebhooks(repo.id)));
      expect(hooks).toHaveLength(1);
      expect(hooks[0]?.url).toBe("https://hooks.example.com/forge");
    } finally {
      close();
    }
  });
});

describe("D1CollaborationStore", () => {
  it("migrates collab schema and manages PR reviews and branch protection rules", async () => {
    const { db, close } = createMockD1();
    try {
      await Effect.runPromise(migrateD1CollabSchema(db));
      // Idempotent second migration
      await Effect.runPromise(migrateD1CollabSchema(db));

      const layer = makeD1CollaborationStoreLayer(db);
      const run = <A, E>(eff: Effect.Effect<A, E, CollaborationStore>) =>
        Effect.runPromise(Effect.provide(eff, layer));

      // PR reviews
      const r1 = await run(
        Effect.flatMap(CollaborationStore, (c) =>
          c.addPullRequestReview({
            repoId: "repo-1",
            pullNumber: 7,
            authorUsername: "alice",
            state: "commented",
            body: "Nice start",
          }),
        ),
      );
      expect(r1.state).toBe("commented");
      expect(r1.body).toBe("Nice start");

      const r2 = await run(
        Effect.flatMap(CollaborationStore, (c) =>
          c.addPullRequestReview({
            repoId: "repo-1",
            pullNumber: 7,
            authorUsername: "bob",
            state: "approved",
          }),
        ),
      );
      expect(r2.state).toBe("approved");
      expect(r2.body).toBe("");

      const reviews = await run(
        Effect.flatMap(CollaborationStore, (c) => c.listPullRequestReviews("repo-1", 7)),
      );
      expect(reviews.map((r) => [r.authorUsername, r.state])).toEqual([
        ["alice", "commented"],
        ["bob", "approved"],
      ]);

      // Branch protections: insert, upsert preserving id/createdAt, list, delete
      const rule1 = await run(
        Effect.flatMap(CollaborationStore, (c) =>
          c.upsertBranchProtection({
            repoId: "repo-1",
            branchPattern: "main",
            requireApprovals: 1,
            allowForcePush: false,
          }),
        ),
      );
      expect(rule1.requireApprovals).toBe(1);
      expect(rule1.allowForcePush).toBe(false);

      const rule1Updated = await run(
        Effect.flatMap(CollaborationStore, (c) =>
          c.upsertBranchProtection({
            repoId: "repo-1",
            branchPattern: "main",
            requireApprovals: 2,
          }),
        ),
      );
      expect(rule1Updated.id).toBe(rule1.id);
      expect(rule1Updated.createdAt).toBe(rule1.createdAt);
      expect(rule1Updated.requireApprovals).toBe(2);
      expect(rule1Updated.allowForcePush).toBe(false);

      await run(
        Effect.flatMap(CollaborationStore, (c) =>
          c.upsertBranchProtection({
            repoId: "repo-1",
            branchPattern: "release/*",
            requireApprovals: 1,
            allowForcePush: true,
          }),
        ),
      );

      const rules = await run(
        Effect.flatMap(CollaborationStore, (c) => c.listBranchProtections("repo-1")),
      );
      expect(rules.map((r) => r.branchPattern)).toEqual(["main", "release/*"]);

      await run(
        Effect.flatMap(CollaborationStore, (c) => c.deleteBranchProtection("repo-1", "release/*")),
      );
      const remaining = await run(
        Effect.flatMap(CollaborationStore, (c) => c.listBranchProtections("repo-1")),
      );
      expect(remaining.map((r) => r.branchPattern)).toEqual(["main"]);
    } finally {
      close();
    }
  });
});

describe("D1MultiTenantStore, D1PackageIndexStore & D1FederationStore", () => {
  it("migrates all D1 schemas and persists orgs, teams, collaborators, releases, npm packages, and federation state", async () => {
    const { db, close } = createMockD1();
    try {
      await Effect.runPromise(migrateAllD1Schemas(db));
      // Idempotent second run
      await Effect.runPromise(migrateAllD1Schemas(db));

      // 1. D1MultiTenantStore
      const mtLayer = makeD1MultiTenantStoreLayer(db);
      const runMt = <A, E>(eff: Effect.Effect<A, E, MultiTenantStore>) =>
        Effect.runPromise(Effect.provide(eff, mtLayer));
      const runMtExit = <A, E>(eff: Effect.Effect<A, E, MultiTenantStore>) =>
        Effect.runPromiseExit(Effect.provide(eff, mtLayer));

      const org = await runMt(
        Effect.flatMap(MultiTenantStore, (m) =>
          m.createOrg({ name: "Acme", displayName: "Acme Corp", description: "Builders" }),
        ),
      );
      expect(org.name).toBe("Acme");

      const fetchedOrg = await runMt(
        Effect.flatMap(MultiTenantStore, (m) => m.getOrgByName("acme")),
      );
      expect(fetchedOrg.id).toBe(org.id);

      const dupOrg = await runMtExit(
        Effect.flatMap(MultiTenantStore, (m) => m.createOrg({ name: "ACME" })),
      );
      expect(Exit.isFailure(dupOrg)).toBe(true);

      const team = await runMt(
        Effect.flatMap(MultiTenantStore, (m) =>
          m.createTeam({ orgId: org.id, name: "core", permission: "write" }),
        ),
      );
      expect(team.members).toEqual([]);

      const teamWithMember = await runMt(
        Effect.flatMap(MultiTenantStore, (m) => m.addTeamMember(org.id, "CORE", "alice")),
      );
      expect(teamWithMember.members).toEqual(["alice"]);

      const teams = await runMt(Effect.flatMap(MultiTenantStore, (m) => m.listTeams(org.id)));
      expect(teams).toHaveLength(1);
      expect(teams[0]?.members).toEqual(["alice"]);

      const collab1 = await runMt(
        Effect.flatMap(MultiTenantStore, (m) => m.upsertCollaborator("repo-1", "bob", "read")),
      );
      const collab2 = await runMt(
        Effect.flatMap(MultiTenantStore, (m) => m.upsertCollaborator("repo-1", "bob", "admin")),
      );
      expect(collab2.id).toBe(collab1.id);
      expect(collab2.permission).toBe("admin");

      const release = await runMt(
        Effect.flatMap(MultiTenantStore, (m) =>
          m.createRelease({
            repoId: "repo-1",
            tagName: "v1.0.0",
            title: "First Release",
            authorUsername: "alice",
          }),
        ),
      );
      const asset = await runMt(
        Effect.flatMap(MultiTenantStore, (m) =>
          m.addReleaseAsset("repo-1", {
            releaseId: release.id,
            name: "app.tar.gz",
            contentType: "application/gzip",
            size: 1024,
            blobKey: "releases/repo-1/app.tar.gz",
          }),
        ),
      );
      expect(asset.name).toBe("app.tar.gz");

      const loadedRelease = await runMt(
        Effect.flatMap(MultiTenantStore, (m) => m.getRelease("repo-1", release.id)),
      );
      expect(loadedRelease.assets).toHaveLength(1);
      expect(loadedRelease.assets[0]?.blobKey).toBe("releases/repo-1/app.tar.gz");

      // 2. D1PackageIndexStore
      const pkgLayer = makeD1PackageIndexStoreLayer(db);
      const runPkg = <A, E>(eff: Effect.Effect<A, E, PackageIndexStore>) =>
        Effect.runPromise(Effect.provide(eff, pkgLayer));

      expect(
        await runPkg(Effect.flatMap(PackageIndexStore, (p) => p.getPackument("alice", "demo"))),
      ).toBeUndefined();

      const packument = {
        _id: "demo",
        name: "demo",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "demo", version: "1.0.0" } },
        time: { "1.0.0": new Date().toISOString() },
      };
      await runPkg(
        Effect.flatMap(PackageIndexStore, (p) => p.putPackument("alice", "demo", packument)),
      );
      const loadedPkg = await runPkg(
        Effect.flatMap(PackageIndexStore, (p) => p.getPackument("ALICE", "demo")),
      );
      expect(loadedPkg?.["dist-tags"].latest).toBe("1.0.0");

      const pkgNames = await runPkg(
        Effect.flatMap(PackageIndexStore, (p) => p.listPackages("alice")),
      );
      expect(pkgNames).toEqual(["demo"]);

      // 3. D1FederationStore
      const fedLayer = makeD1FederationStoreLayer(db);
      const runFed = <A, E>(eff: Effect.Effect<A, E, FederationStore>) =>
        Effect.runPromise(Effect.provide(eff, fedLayer));

      await runFed(
        Effect.flatMap(FederationStore, (f) =>
          f.recordInboxActivity({
            id: "https://remote.example/activities/1",
            type: "Follow",
            actor: "https://remote.example/users/bob",
            object: "https://local.example/federation/actors/alice",
            receivedAt: new Date().toISOString(),
            raw: { type: "Follow", actor: "https://remote.example/users/bob" },
          }),
        ),
      );
      const inbox = await runFed(Effect.flatMap(FederationStore, (f) => f.listInboxActivities()));
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.type).toBe("Follow");

      await runFed(
        Effect.flatMap(FederationStore, (f) =>
          f.addOutboxActivity("alice", { type: "Create", summary: "Opened issue" }),
        ),
      );
      const outbox = await runFed(
        Effect.flatMap(FederationStore, (f) => f.listOutboxActivities("ALICE")),
      );
      expect(outbox).toHaveLength(1);

      await runFed(
        Effect.flatMap(FederationStore, (f) =>
          f.addFollower("alice", "https://remote.example/users/bob"),
        ),
      );
      expect(
        await runFed(Effect.flatMap(FederationStore, (f) => f.listFollowers("alice"))),
      ).toEqual(["https://remote.example/users/bob"]);

      await runFed(
        Effect.flatMap(FederationStore, (f) =>
          f.addStar("alice/demo", "https://remote.example/users/bob"),
        ),
      );
      expect(
        await runFed(Effect.flatMap(FederationStore, (f) => f.listStars("alice/demo"))),
      ).toEqual(["https://remote.example/users/bob"]);

      await runFed(
        Effect.flatMap(FederationStore, (f) =>
          f.setActorPublicKey("alice", "-----BEGIN PUBLIC KEY-----\nABC\n-----END PUBLIC KEY-----"),
        ),
      );
      expect(
        await runFed(Effect.flatMap(FederationStore, (f) => f.getActorPublicKey("ALICE"))),
      ).toContain("BEGIN PUBLIC KEY");

      // 4. D1ActionsStore
      const actionsLayer = makeD1ActionsStoreLayer(db);
      const runActions = <A, E>(eff: Effect.Effect<A, E, ActionsStore>) =>
        Effect.runPromise(Effect.provide(eff, actionsLayer));

      const sampleRun: WorkflowRun = {
        id: "run-1",
        executionId: "exec-1",
        owner: "acme",
        repo: "sf-config",
        workflowName: "Validate JSON",
        workflowPath: ".forge/workflows/validate.yml",
        event: "push",
        ref: "refs/heads/main",
        sha: "a".repeat(40),
        status: "running",
        jobs: [],
        createdAt: "2026-12-04T00:00:00.000Z",
      };
      await runActions(Effect.flatMap(ActionsStore, (a) => a.saveRun(sampleRun)));
      await runActions(
        Effect.flatMap(ActionsStore, (a) => a.saveRun({ ...sampleRun, status: "success" })),
      );
      const loadedRun = await runActions(Effect.flatMap(ActionsStore, (a) => a.getRun("run-1")));
      expect(loadedRun?.status).toBe("success");
      const listedRuns = await runActions(
        Effect.flatMap(ActionsStore, (a) => a.listRuns("ACME/SF-CONFIG")),
      );
      expect(listedRuns).toHaveLength(1);
      expect(listedRuns[0]?.id).toBe("run-1");

      const sampleLogs: ReadonlyArray<StepLog> = [
        {
          timestamp: "2026-12-04T00:00:01.000Z",
          jobId: "validate",
          stepIndex: 0,
          stepName: "Validate JSON",
          stream: "stdout",
          message: "Validated 1 JSON file",
        },
      ];
      await runActions(Effect.flatMap(ActionsStore, (a) => a.appendLogs("run-1", sampleLogs)));
      const loadedLogs = await runActions(Effect.flatMap(ActionsStore, (a) => a.getLogs("run-1")));
      expect(loadedLogs).toEqual(sampleLogs);

      // 5. D1CommitStatusStore
      const statusLayer = makeD1CommitStatusStoreLayer(db);
      const runStatus = <A, E>(eff: Effect.Effect<A, E, CommitStatusStore>) =>
        Effect.runPromise(Effect.provide(eff, statusLayer));

      const pending = await runStatus(
        Effect.flatMap(CommitStatusStore, (s) =>
          s.setStatus({
            repoId: "repo-1",
            commitOid: "b".repeat(40),
            context: "actions/Validate JSON",
            state: "pending",
            description: "Running...",
          }),
        ),
      );
      expect(pending.state).toBe("pending");

      const succeeded = await runStatus(
        Effect.flatMap(CommitStatusStore, (s) =>
          s.setStatus({
            repoId: "repo-1",
            commitOid: "b".repeat(40),
            context: "actions/Validate JSON",
            state: "success",
            description: "All checks passed",
            targetUrl: "/acme/sf-config/actions/runs/run-1",
          }),
        ),
      );
      expect(succeeded.id).toBe(pending.id);
      expect(succeeded.state).toBe("success");
      expect(succeeded.targetUrl).toBe("/acme/sf-config/actions/runs/run-1");

      const statuses = await runStatus(
        Effect.flatMap(CommitStatusStore, (s) => s.listStatuses("repo-1", "b".repeat(40))),
      );
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.state).toBe("success");

      // 6. D1SecretsStore (encrypted at rest, env override, delete)
      const secretsLayer = makeD1SecretsStoreLayer(db, "test-master-key-2026");
      const runSecrets = <A, E>(eff: Effect.Effect<A, E, SecretsStore>) =>
        Effect.runPromise(Effect.provide(eff, secretsLayer));

      await runSecrets(
        Effect.flatMap(SecretsStore, (s) =>
          s.setSecret({ repoId: "repo-1", name: "API_TOKEN", value: "repo-secret-123" }),
        ),
      );
      await runSecrets(
        Effect.flatMap(SecretsStore, (s) =>
          s.setSecret({
            repoId: "repo-1",
            name: "API_TOKEN",
            value: "prod-secret-456",
            environment: "production",
          }),
        ),
      );
      const secretNames = await runSecrets(
        Effect.flatMap(SecretsStore, (s) => s.listSecretNames("repo-1")),
      );
      expect(secretNames).toHaveLength(2);
      // Confirm raw DB row does NOT contain plaintext
      const rawSecretRow = await db
        .prepare("SELECT ciphertext, iv FROM repo_secrets WHERE repo_id = ? AND env_scope = ''")
        .bind("repo-1")
        .first<{ ciphertext: string; iv: string }>();
      expect(rawSecretRow?.ciphertext).toBeTruthy();
      expect(rawSecretRow?.ciphertext).not.toContain("repo-secret-123");

      const repoDecrypted = await runSecrets(
        Effect.flatMap(SecretsStore, (s) => s.getDecryptedSecrets("repo-1")),
      );
      expect(repoDecrypted).toEqual({ API_TOKEN: "repo-secret-123" });

      const prodDecrypted = await runSecrets(
        Effect.flatMap(SecretsStore, (s) => s.getDecryptedSecrets("repo-1", "production")),
      );
      expect(prodDecrypted).toEqual({ API_TOKEN: "prod-secret-456" });

      await runSecrets(
        Effect.flatMap(SecretsStore, (s) => s.deleteSecret("repo-1", "API_TOKEN", "production")),
      );
      expect(
        await runSecrets(Effect.flatMap(SecretsStore, (s) => s.listSecretNames("repo-1"))),
      ).toHaveLength(1);

      // 7. D1EnvironmentStore (environments + deployments + updates)
      const envLayer = makeD1EnvironmentStoreLayer(db);
      const runEnv = <A, E>(eff: Effect.Effect<A, E, EnvironmentStore>) =>
        Effect.runPromise(Effect.provide(eff, envLayer));

      const prodEnv = await runEnv(
        Effect.flatMap(EnvironmentStore, (e) =>
          e.upsertEnvironment({
            repoId: "repo-1",
            name: "production",
            requireApproval: true,
            reviewers: ["alice"],
          }),
        ),
      );
      expect(prodEnv.requireApproval).toBe(true);
      expect(prodEnv.reviewers).toEqual(["alice"]);

      const fetchedEnv = await runEnv(
        Effect.flatMap(EnvironmentStore, (e) => e.getEnvironment("repo-1", "PRODUCTION")),
      );
      expect(fetchedEnv.id).toBe(prodEnv.id);

      const dep = await runEnv(
        Effect.flatMap(EnvironmentStore, (e) =>
          e.createDeployment({
            repoId: "repo-1",
            environment: "production",
            commitOid: "c".repeat(40),
            ref: "refs/heads/main",
            status: "pending_approval",
            requestedBy: "agent-1",
          }),
        ),
      );
      expect(dep.status).toBe("pending_approval");

      const approvedDep = await runEnv(
        Effect.flatMap(EnvironmentStore, (e) =>
          e.updateDeployment("repo-1", dep.id, {
            status: "success",
            approvedBy: "alice",
            summary: "Approved & deployed",
          }),
        ),
      );
      expect(approvedDep.status).toBe("success");
      expect(approvedDep.approvedBy).toBe("alice");

      const deps = await runEnv(
        Effect.flatMap(EnvironmentStore, (e) => e.listDeployments("repo-1", "production")),
      );
      expect(deps).toHaveLength(1);

      // 8. D1AuditStore
      const auditLayer = makeD1AuditStoreLayer(db);
      const runAudit = <A, E>(eff: Effect.Effect<A, E, AuditStore>) =>
        Effect.runPromise(Effect.provide(eff, auditLayer));

      await runAudit(
        Effect.flatMap(AuditStore, (a) =>
          a.record({
            repoId: "repo-1",
            actor: "agent-1",
            actorType: "agent",
            action: "deployment.create",
            target: dep.id,
            metadata: { environment: "production" },
          }),
        ),
      );
      const logs = await runAudit(Effect.flatMap(AuditStore, (a) => a.listByRepo("repo-1", 10)));
      expect(logs).toHaveLength(1);
      expect(logs[0]?.actorType).toBe("agent");
      expect(logs[0]?.action).toBe("deployment.create");
    } finally {
      close();
    }
  });
});

describe("R2Storage", () => {
  it("stores, reads, and deletes blobs via makeR2BlobStoreLayer", async () => {
    const bucket = createMockR2Bucket();
    const layer = makeR2BlobStoreLayer(bucket, "custom-blobs");
    const run = <A, E>(eff: Effect.Effect<A, E, BlobStore>) =>
      Effect.runPromise(Effect.provide(eff, layer));

    const payload = encoder.encode("hello r2 blob");
    await run(Effect.flatMap(BlobStore, (b) => b.put("dir/file.txt", payload, "text/plain")));

    const loaded = await run(Effect.flatMap(BlobStore, (b) => b.get("dir/file.txt")));
    expect(loaded).toBeDefined();
    expect(loaded?.contentType).toBe("text/plain");
    expect(decoder.decode(loaded?.data)).toBe("hello r2 blob");

    // Default content type
    await run(Effect.flatMap(BlobStore, (b) => b.put("raw.bin", new Uint8Array([1, 2, 3]))));
    const loadedRaw = await run(Effect.flatMap(BlobStore, (b) => b.get("raw.bin")));
    expect(loadedRaw?.contentType).toBe("application/octet-stream");
    expect(Array.from(loadedRaw?.data ?? [])).toEqual([1, 2, 3]);

    // Delete and verify missing returns undefined
    await run(Effect.flatMap(BlobStore, (b) => b.delete("dir/file.txt")));
    const afterDelete = await run(Effect.flatMap(BlobStore, (b) => b.get("dir/file.txt")));
    expect(afterDelete).toBeUndefined();
  });

  it("stores and retrieves content-addressed Git objects via makeR2GitObjectStoreLayer", async () => {
    const bucket = createMockR2Bucket();
    const layer = makeR2GitObjectStoreLayer(bucket, "git-repos");
    const run = <A, E>(eff: Effect.Effect<A, E, GitObjectStore>) =>
      Effect.runPromise(Effect.provide(eff, layer));
    const runExit = <A, E>(eff: Effect.Effect<A, E, GitObjectStore>) =>
      Effect.runPromiseExit(Effect.provide(eff, layer));

    const obj = await Effect.runPromise(hashGitObject("blob", encoder.encode("git content\n")));

    const existsBefore = await run(Effect.flatMap(GitObjectStore, (s) => s.has("repo-1", obj.oid)));
    expect(existsBefore).toBe(false);

    await run(Effect.flatMap(GitObjectStore, (s) => s.put("repo-1", obj)));

    const existsAfter = await run(Effect.flatMap(GitObjectStore, (s) => s.has("repo-1", obj.oid)));
    expect(existsAfter).toBe(true);

    const fetched = await run(Effect.flatMap(GitObjectStore, (s) => s.get("repo-1", obj.oid)));
    expect(fetched.oid).toBe(obj.oid);
    expect(fetched.type).toBe("blob");
    expect(decoder.decode(fetched.content)).toBe("git content\n");

    const missingExit = await runExit(
      Effect.flatMap(GitObjectStore, (s) => s.get("repo-1", "f".repeat(40))),
    );
    expect(Exit.isFailure(missingExit)).toBe(true);
    if (Exit.isFailure(missingExit)) {
      expect(String(missingExit.cause)).toContain("GitObjectNotFoundError");
    }
  });
});

describe("SqlGitRefStore", () => {
  it("enforces atomic CAS create, update, delete, and GitRefConflictError", async () => {
    const { sql, close } = createMockSqlStorage();
    try {
      const layer = makeSqlGitRefStoreLayer(sql);
      const run = <A, E>(eff: Effect.Effect<A, E, GitRefStore>) =>
        Effect.runPromise(Effect.provide(eff, layer));
      const runExit = <A, E>(eff: Effect.Effect<A, E, GitRefStore>) =>
        Effect.runPromiseExit(Effect.provide(eff, layer));

      // Default HEAD
      expect(await run(Effect.flatMap(GitRefStore, (r) => r.getHead("repo-1")))).toBe(
        "refs/heads/main",
      );
      await run(Effect.flatMap(GitRefStore, (r) => r.setHead("repo-1", "refs/heads/trunk")));
      expect(await run(Effect.flatMap(GitRefStore, (r) => r.getHead("repo-1")))).toBe(
        "refs/heads/trunk",
      );

      const oid1 = "1".repeat(40);
      const oid2 = "2".repeat(40);

      // Create ref via CAS from ZERO_OID
      await run(
        Effect.flatMap(GitRefStore, (r) =>
          r.compareAndSwapRef("repo-1", "refs/heads/trunk", ZERO_OID, oid1),
        ),
      );
      expect(
        await run(Effect.flatMap(GitRefStore, (r) => r.getRef("repo-1", "refs/heads/trunk"))),
      ).toBe(oid1);

      // Conflicting CAS with stale expected OID must fail with GitRefConflictError
      const conflictExit = await runExit(
        Effect.flatMap(GitRefStore, (r) =>
          r.compareAndSwapRef("repo-1", "refs/heads/trunk", ZERO_OID, oid2),
        ),
      );
      expect(Exit.isFailure(conflictExit)).toBe(true);
      if (Exit.isFailure(conflictExit)) {
        expect(String(conflictExit.cause)).toContain("GitRefConflictError");
      }

      // Valid update from oid1 -> oid2
      await run(
        Effect.flatMap(GitRefStore, (r) =>
          r.compareAndSwapRef("repo-1", "refs/heads/trunk", oid1, oid2),
        ),
      );
      const refs = await run(Effect.flatMap(GitRefStore, (r) => r.listRefs("repo-1")));
      expect(refs).toEqual([{ name: "refs/heads/trunk", oid: oid2 }]);

      // Delete ref via CAS to ZERO_OID
      await run(
        Effect.flatMap(GitRefStore, (r) =>
          r.compareAndSwapRef("repo-1", "refs/heads/trunk", oid2, ZERO_OID),
        ),
      );
      expect(
        await run(Effect.flatMap(GitRefStore, (r) => r.getRef("repo-1", "refs/heads/trunk"))),
      ).toBeUndefined();
      expect(await run(Effect.flatMap(GitRefStore, (r) => r.listRefs("repo-1")))).toEqual([]);
    } finally {
      close();
    }
  });
});

describe("RepoDurableObject & DurableObjectGitBackend", () => {
  it("supports initRepo, createCommit, listTree, readBlob, infoRefs, uploadPack, and receivePack end-to-end", async () => {
    const bucket = createMockR2Bucket();
    const { ns, closeAll } = createMockDurableObjectNamespace(bucket);
    try {
      const layer = makeDurableObjectGitBackendLayer(ns, bucket);
      const run = <A, E>(eff: Effect.Effect<A, E, GitBackend>) =>
        Effect.runPromise(Effect.provide(eff, layer));

      const repoId = "repo-do-e2e";
      const author = {
        name: "Alice",
        email: "alice@example.com",
        timestamp: 1_700_000_000,
        timezone: "+0000",
      };

      // 1. initRepo + getHead
      await run(Effect.flatMap(GitBackend, (g) => g.initRepo(repoId, "main")));
      expect(await run(Effect.flatMap(GitBackend, (g) => g.getHead(repoId)))).toBe(
        "refs/heads/main",
      );

      // 2. createCommit + listTree + readBlob + logCommits
      const commit1Oid = await run(
        Effect.flatMap(GitBackend, (g) =>
          g.createCommit(repoId, {
            ref: "refs/heads/main",
            files: {
              "README.md": "# Effect Forge on Cloudflare\n",
              "src/index.ts": "export const hello = 'world';\n",
            },
            author,
            message: "Initial commit",
          }),
        ),
      );
      expect(commit1Oid).toMatch(/^[0-9a-f]{40}$/);

      const resolvedMain = await run(
        Effect.flatMap(GitBackend, (g) => g.resolveRef(repoId, "refs/heads/main")),
      );
      expect(resolvedMain).toBe(commit1Oid);

      const rootTree = await run(Effect.flatMap(GitBackend, (g) => g.listTree(repoId, "main")));
      expect(rootTree.map((e) => e.name).sort()).toEqual(["README.md", "src"]);

      const srcTree = await run(
        Effect.flatMap(GitBackend, (g) => g.listTree(repoId, "main", "src")),
      );
      expect(srcTree.map((e) => e.name)).toEqual(["index.ts"]);

      const readmeBytes = await run(
        Effect.flatMap(GitBackend, (g) => g.readBlob(repoId, "main", "README.md")),
      );
      expect(decoder.decode(readmeBytes)).toBe("# Effect Forge on Cloudflare\n");

      const commits = await run(Effect.flatMap(GitBackend, (g) => g.logCommits(repoId, "main", 5)));
      expect(commits).toHaveLength(1);
      expect(commits[0]?.message).toBe("Initial commit");

      // Direct object read via R2
      const commitObj = await run(
        Effect.flatMap(GitBackend, (g) => g.getObject(repoId, commit1Oid)),
      );
      expect(commitObj.type).toBe("commit");

      // 3. Smart HTTP infoRefs
      const uploadInfoRefs = await run(
        Effect.flatMap(GitBackend, (g) => g.infoRefs(repoId, "git-upload-pack")),
      );
      expect(uploadInfoRefs.contentType).toBe("application/x-git-upload-pack-advertisement");
      const infoRefsText = decoder.decode(uploadInfoRefs.body);
      expect(infoRefsText).toContain("# service=git-upload-pack");
      expect(infoRefsText).toContain(`${commit1Oid} HEAD`);
      expect(infoRefsText).toContain(`${commit1Oid} refs/heads/main`);

      // 4. Smart HTTP uploadPack (clone/fetch)
      const uploadReq = concatBytes([
        encodePktLine(`want ${commit1Oid} multi_ack_detailed side-band-64k\n`),
        FLUSH_PKT,
        encodePktLine("done\n"),
      ]);
      const uploadRes = await run(
        Effect.flatMap(GitBackend, (g) => g.uploadPack(repoId, uploadReq)),
      );
      expect(uploadRes.contentType).toBe("application/x-git-upload-pack-result");
      const uploadParsed = await Effect.runPromise(parsePktLines(uploadRes.body));
      const packChunks = uploadParsed.lines
        .filter((l) => l._tag === "Data" && l.raw[0] === 1)
        .map((l) => (l._tag === "Data" ? l.raw.subarray(1) : new Uint8Array()));
      const packBytes = concatBytes(packChunks);
      expect(decoder.decode(packBytes.subarray(0, 4))).toBe("PACK");

      // 5. Smart HTTP receivePack (push a new branch with a fresh commit & packfile)
      const newBlob = await Effect.runPromise(
        hashGitObject("blob", encoder.encode("pushed via receive-pack\n")),
      );
      const newTree = await Effect.runPromise(
        hashGitObject(
          "tree",
          encodeTree([{ mode: "100644", name: "pushed.txt", oid: newBlob.oid }]),
        ),
      );
      const newCommit = await Effect.runPromise(
        hashGitObject(
          "commit",
          encodeCommit({
            tree: newTree.oid,
            parents: [commit1Oid],
            author: { ...author, timestamp: 1_700_000_100 },
            committer: { ...author, timestamp: 1_700_000_100 },
            message: "Push over DO receive-pack\n",
          }),
        ),
      );
      const pushPack = await Effect.runPromise(buildPack([newBlob, newTree, newCommit]));
      const receiveReq = concatBytes([
        encodePktLine(`${ZERO_OID} ${newCommit.oid} refs/heads/pushed\0report-status\n`),
        FLUSH_PKT,
        pushPack,
      ]);
      const receiveRes = await run(
        Effect.flatMap(GitBackend, (g) => g.receivePack(repoId, receiveReq)),
      );
      expect(receiveRes.contentType).toBe("application/x-git-receive-pack-result");
      const receiveText = decoder.decode(receiveRes.body);
      expect(receiveText).toContain("unpack ok");
      expect(receiveText).toContain("ok refs/heads/pushed");

      // Verify the pushed branch & file are readable from DO SQLite + R2
      const pushedRefOid = await run(
        Effect.flatMap(GitBackend, (g) => g.resolveRef(repoId, "refs/heads/pushed")),
      );
      expect(pushedRefOid).toBe(newCommit.oid);

      const pushedBlobBytes = await run(
        Effect.flatMap(GitBackend, (g) => g.readBlob(repoId, "refs/heads/pushed", "pushed.txt")),
      );
      expect(decoder.decode(pushedBlobBytes)).toBe("pushed via receive-pack\n");

      // 6. Direct DO error handling (404 on unknown route, 500 on unknown RPC method)
      const stub = ns.get(ns.idFromName(repoId));
      const notFoundRes = await stub.fetch("https://repo-do/unknown-op", {
        headers: { "x-repo-id": repoId },
      });
      expect(notFoundRes.status).toBe(404);

      const badRpcRes = await stub.fetch("https://repo-do/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", "x-repo-id": repoId },
        body: JSON.stringify({ method: "doesNotExist", args: [] }),
      });
      expect(badRpcRes.status).toBe(500);
    } finally {
      closeAll();
    }
  });
});

describe("AsyncActions (Cloudflare Queue & ActionRunnerDurableObject)", () => {
  const VALIDATE_WORKFLOW = [
    "name: Validate JSON",
    "on: [push]",
    "jobs:",
    "  validate:",
    "    runs-on: effect-worker",
    "    steps:",
    "      - name: Validate JSON files",
    "        uses: effect/validate-json",
    "",
  ].join("\n");

  it("enqueues ForgeGitEvent to a Cloudflare Queue and executes workflows in handleActionsQueueBatch", async () => {
    const { db, close } = createMockD1();
    const bucket = createMockR2Bucket();
    const { ns: repoNs, closeAll } = createMockDurableObjectNamespace(bucket);
    try {
      await Effect.runPromise(migrateAllD1Schemas(db));

      const queued: Array<ForgeGitEvent> = [];
      const mockQueue: CloudflareQueueLike = {
        send: async (body) => {
          queued.push(body as ForgeGitEvent);
        },
      };

      const gitLayer = makeDurableObjectGitBackendLayer(repoNs, bucket);
      const forgeLayer = ForgeServiceLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            makeD1MetadataStoreLayer(db),
            makeD1CommitStatusStoreLayer(db),
            gitLayer,
            NoopWebhookDispatcherLive,
            makeQueueGitEventDispatcherLayer(mockQueue),
          ),
        ),
      );
      const actionsLayer = ActionsServiceLive.pipe(
        Layer.provide(Layer.merge(makeEffectStepRunnerLayer(), makeD1ActionsStoreLayer(db))),
      );

      const { commitOid, acked, runs, statuses } = await Effect.runPromise(
        Effect.gen(function* () {
          const forgeSvc = yield* ForgeService;
          const actionsSvc = yield* ActionsService;
          const provisioned = yield* forgeSvc.provisionRepo({
            owner: "acme",
            name: "queue-demo",
            files: {
              "config/ok.json": '{"ok":true}\n',
              ".forge/workflows/validate.yml": VALIDATE_WORKFLOW,
            },
          });

          let ackCount = 0;
          const batchRuns = yield* Effect.promise(() =>
            handleActionsQueueBatch(
              {
                queue: "effect-forge-actions",
                messages: queued.map((body, idx) => ({
                  id: `msg-${idx}`,
                  body,
                  ack: () => {
                    ackCount += 1;
                  },
                })),
              },
              actionsSvc,
              forgeSvc,
            ),
          );

          const commitStatuses = yield* forgeSvc.listCommitStatuses(
            "acme",
            "queue-demo",
            provisioned.commitOid,
          );
          return {
            commitOid: provisioned.commitOid,
            acked: ackCount,
            runs: batchRuns,
            statuses: commitStatuses,
          };
        }).pipe(Effect.provide(Layer.merge(forgeLayer, actionsLayer))),
      );

      expect(commitOid).toMatch(/^[0-9a-f]{40}$/);
      expect(queued).toHaveLength(1);
      expect(queued[0]?._tag).toBe("Push");
      expect(acked).toBe(1);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe("success");
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.state).toBe("success");
    } finally {
      closeAll();
      close();
    }
  });

  it("dispatches ForgeGitEvent asynchronously to ActionRunnerDurableObject", async () => {
    const { db, close } = createMockD1();
    const bucket = createMockR2Bucket();
    const { ns: repoNs, closeAll } = createMockDurableObjectNamespace(bucket);
    try {
      await Effect.runPromise(migrateAllD1Schemas(db));

      const gitLayer = makeDurableObjectGitBackendLayer(repoNs, bucket);
      const actionsLayer = ActionsServiceLive.pipe(
        Layer.provide(Layer.merge(makeEffectStepRunnerLayer(), makeD1ActionsStoreLayer(db))),
      );
      const runnerForgeLayer = ForgeServiceLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            makeD1MetadataStoreLayer(db),
            makeD1CommitStatusStoreLayer(db),
            gitLayer,
            NoopWebhookDispatcherLive,
          ),
        ),
      );

      let dispatchedCount = 0;
      const actionRunnerNs: DurableObjectNamespaceLike = {
        idFromName: (name) => name,
        get: () => ({
          fetch: async (input, init) => {
            dispatchedCount += 1;
            const request = input instanceof Request ? input : new Request(input, init);
            return Effect.runPromise(
              Effect.gen(function* () {
                const actions = yield* ActionsService;
                const runnerForge = yield* ForgeService;
                return yield* Effect.promise(() =>
                  handleActionRunnerDurableObjectRequest(request, actions, runnerForge),
                );
              }).pipe(Effect.provide(Layer.merge(actionsLayer, runnerForgeLayer))),
            );
          },
        }),
      };

      const forgeLayer = ForgeServiceLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            makeD1MetadataStoreLayer(db),
            makeD1CommitStatusStoreLayer(db),
            gitLayer,
            NoopWebhookDispatcherLive,
            makeActionRunnerDoGitEventDispatcherLayer(actionRunnerNs),
          ),
        ),
      );

      const { runs, statuses, notFoundStatus } = await Effect.runPromise(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          const actions = yield* ActionsService;
          const provisioned = yield* forge.provisionRepo({
            owner: "acme",
            name: "do-runner-demo",
            files: {
              "config/bad.json": "{ invalid json\n",
              ".forge/workflows/validate.yml": VALIDATE_WORKFLOW,
            },
          });

          const listedRuns = yield* actions.listRuns("acme", "do-runner-demo");
          const listedStatuses = yield* forge.listCommitStatuses(
            "acme",
            "do-runner-demo",
            provisioned.commitOid,
          );
          const notFound = yield* Effect.promise(() =>
            handleActionRunnerDurableObjectRequest(
              new Request("https://action-runner-do/unknown", { method: "GET" }),
              actions,
              forge,
            ),
          );
          return {
            runs: listedRuns,
            statuses: listedStatuses,
            notFoundStatus: notFound.status,
          };
        }).pipe(Effect.provide(Layer.merge(forgeLayer, actionsLayer))),
      );

      expect(dispatchedCount).toBe(1);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe("failure");
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.state).toBe("failure");
      expect(notFoundStatus).toBe(404);
    } finally {
      closeAll();
      close();
    }
  });
});

describe("AgentSessionDurableObject", () => {
  it("routes startSession, sendMessage, listSessions, getEvents, and cancelSession through DO RPC", async () => {
    const { db, close } = createMockD1();
    const bucket = createMockR2Bucket();
    const { ns: repoNs, closeAll } = createMockDurableObjectNamespace(bucket);
    try {
      await Effect.runPromise(migrateAllD1Schemas(db));

      const gitLayer = makeDurableObjectGitBackendLayer(repoNs, bucket);
      const forgeLayer = ForgeServiceLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            makeD1MetadataStoreLayer(db),
            makeD1CommitStatusStoreLayer(db),
            gitLayer,
            NoopWebhookDispatcherLive,
          ),
        ),
      );
      const innerAgentLayer = AgentServiceLive.pipe(
        Layer.provide(Layer.merge(forgeLayer, makeD1AgentStoreLayer(db))),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          yield* forge.createUser({ username: "acme", email: "acme@example.com" });
          yield* forge.provisionRepo({
            owner: "acme",
            name: "agent-do-demo",
            files: { "README.md": "# Agent DO Demo\n" },
          });
        }).pipe(Effect.provide(forgeLayer)),
      );

      const agentDoNs: DurableObjectNamespaceLike = {
        idFromName: (name) => name,
        get: () => ({
          fetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            return Effect.runPromise(
              Effect.gen(function* () {
                const svc = yield* AgentService;
                return yield* Effect.promise(() =>
                  handleAgentSessionDurableObjectRequest(request, svc),
                );
              }).pipe(Effect.provide(innerAgentLayer)),
            );
          },
        }),
      };

      const doAgentLayer = makeAgentSessionDoLayer(agentDoNs);
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const agents = yield* AgentService;
          const started = yield* agents.startSession({
            owner: "acme",
            repo: "agent-do-demo",
            prompt: "Add a hello file",
            actor: "acme",
          });
          const followUp = yield* agents.sendMessage(
            started.session.id,
            "Add a second note",
            "acme",
          );
          const listed = yield* agents.listSessions("acme", "agent-do-demo");
          const events = yield* agents.getEvents(started.session.id);
          const cancelled = yield* agents.cancelSession(started.session.id);
          return { started, followUp, listed, events, cancelled };
        }).pipe(Effect.provide(doAgentLayer)),
      );

      expect(result.started.session.status).toBe("completed");
      expect(result.followUp.session.headSha).toBeTruthy();
      expect(result.listed).toHaveLength(1);
      expect(result.events.length).toBeGreaterThanOrEqual(4);
      expect(result.cancelled.status).toBe("cancelled");
    } finally {
      closeAll();
      close();
    }
  });
});
