import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { ActionsStore } from "@effect-forge/actions";
import { type AgentEvent, AgentStore } from "@effect-forge/agents";
import {
  AuditStore,
  CollaborationStore,
  CommitStatusStore,
  EnvironmentStore,
  FactoryEventStore,
  makeSequenceIdGeneratorLayer,
  MetadataStore,
  MultiTenantStore,
  SecretsStore,
  type SequencedFactoryEvent,
} from "@effect-forge/core";
import { FederationStore } from "@effect-forge/federation";
import { GitRefStore, ZERO_OID } from "@effect-forge/git";
import { PackageIndexStore } from "@effect-forge/registry";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  makeSqlGitRefStoreLayer,
  makeSqliteActionsStoreLayer,
  makeSqliteAgentStoreLayer,
  makeSqliteAuditStoreLayer,
  makeSqliteCollaborationStoreLayer,
  makeSqliteCommitStatusStoreLayer,
  makeSqliteEnvironmentStoreLayer,
  makeSqliteFactoryEventStoreLayer,
  makeSqliteFederationStoreLayer,
  makeSqliteMetadataStoreLayer,
  makeSqliteMultiTenantStoreLayer,
  makeSqlitePackageIndexStoreLayer,
  makeSqliteSecretsStoreLayer,
  migrateAllSqliteSchemas,
  type SqlDatabaseLike,
  type SqlPreparedStatementLike,
  type SqlStorageLike,
} from "../src/index.js";

const toSqlParams = (values: ReadonlyArray<unknown>): Array<SQLInputValue> =>
  values.map((v) => (v === undefined ? null : (v as SQLInputValue)));

const createInMemorySqlDb = (): { readonly db: SqlDatabaseLike; readonly close: () => void } => {
  const sqlite = new DatabaseSync(":memory:");

  const makeStmt = (query: string, bound: ReadonlyArray<unknown>): SqlPreparedStatementLike => ({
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

const createInMemorySqlStorage = (): {
  readonly sql: SqlStorageLike;
  readonly close: () => void;
} => {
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
          return { toArray: () => stmt.all(...toSqlParams(bindings)) as Array<T> };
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

describe("@effect-forge/sqlite", () => {
  it("migrates all schemas and persists across all 7 SQLite stores with deterministic IdGenerator", async () => {
    const { db, close } = createInMemorySqlDb();
    try {
      await Effect.runPromise(migrateAllSqliteSchemas(db));
      // Idempotent second run
      await Effect.runPromise(migrateAllSqliteSchemas(db));

      const allStores = Layer.mergeAll(
        makeSequenceIdGeneratorLayer("sq"),
        makeSqliteMetadataStoreLayer(db),
        makeSqliteCollaborationStoreLayer(db),
        makeSqliteMultiTenantStoreLayer(db),
        makeSqlitePackageIndexStoreLayer(db),
        makeSqliteFederationStoreLayer(db),
        makeSqliteActionsStoreLayer(db),
        makeSqliteCommitStatusStoreLayer(db),
        makeSqliteSecretsStoreLayer(db, "sqlite-test-key"),
        makeSqliteEnvironmentStoreLayer(db),
        makeSqliteAuditStoreLayer(db),
        makeSqliteFactoryEventStoreLayer(db),
        makeSqliteAgentStoreLayer(db),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const meta = yield* MetadataStore;
          const collab = yield* CollaborationStore;
          const mt = yield* MultiTenantStore;
          const pkg = yield* PackageIndexStore;
          const fed = yield* FederationStore;
          const actions = yield* ActionsStore;
          const status = yield* CommitStatusStore;
          const secrets = yield* SecretsStore;
          const envs = yield* EnvironmentStore;
          const audit = yield* AuditStore;
          const factoryEvents = yield* FactoryEventStore;
          const agentStore = yield* AgentStore;

          const user = yield* meta.createUser({ username: "alice", email: "alice@example.com" });
          expect(user.id).toBe("sq-1");

          const repo = yield* meta.createRepo({ owner: "alice", name: "demo" });
          expect(repo.id).toBe("sq-2");

          const review = yield* collab.addPullRequestReview({
            repoId: repo.id,
            pullNumber: 1,
            authorUsername: "alice",
            state: "approved",
          });
          expect(review.id).toBe("sq-3");

          const org = yield* mt.createOrg({ name: "acme" });
          expect(org.name).toBe("acme");

          yield* pkg.putPackument("alice", "pkg-a", {
            _id: "pkg-a",
            name: "pkg-a",
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": { name: "pkg-a", version: "1.0.0" } },
            time: { "1.0.0": "2026-01-01T00:00:00.000Z" },
          });
          expect(yield* pkg.listPackages("alice")).toEqual(["pkg-a"]);

          yield* fed.addFollower("alice", "https://remote.example/u/bob");
          expect(yield* fed.listFollowers("alice")).toEqual(["https://remote.example/u/bob"]);

          yield* actions.saveRun({
            id: "run-1",
            executionId: "exec-1",
            owner: "alice",
            repo: "demo",
            workflowName: "CI",
            event: "push",
            ref: "refs/heads/main",
            status: "success",
            jobs: [],
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          expect((yield* actions.getRun("run-1"))?.status).toBe("success");

          const cs = yield* status.setStatus({
            repoId: repo.id,
            commitOid: "a".repeat(40),
            context: "ci",
            state: "success",
          });
          expect(cs.state).toBe("success");

          yield* secrets.setSecret({ repoId: repo.id, name: "TOKEN", value: "s3cr3t" });
          expect(yield* secrets.getDecryptedSecrets(repo.id)).toEqual({ TOKEN: "s3cr3t" });

          const prod = yield* envs.upsertEnvironment({
            repoId: repo.id,
            name: "production",
            requireApproval: true,
          });
          expect(prod.requireApproval).toBe(true);

          const entry = yield* audit.record({
            repoId: repo.id,
            actor: "alice",
            action: "secret.set",
            target: "TOKEN",
          });
          expect(entry.action).toBe("secret.set");

          // Extended user, token, PR, review, branch protection & system webhook persistence
          const updatedUser = yield* meta.updateUser!("alice", {
            displayName: "Alice Ops",
            passwordHash: "pbkdf2_sha256$1000$aa$bb",
            visibility: "private",
          });
          expect(updatedUser.displayName).toBe("Alice Ops");
          expect(updatedUser.passwordHash).toBe("pbkdf2_sha256$1000$aa$bb");
          expect(updatedUser.visibility).toBe("private");

          expect((yield* meta.listAllRepos!()).map((r) => r.name)).toEqual(["demo"]);

          yield* meta.saveAccessToken({
            id: "tok-1",
            userId: user.id,
            name: "bot-token",
            tokenHash: "hash-1",
            scopes: ["repo"],
            isService: true,
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          const savedTokens = yield* meta.listAccessTokens(user.id);
          expect(savedTokens).toHaveLength(1);
          expect(savedTokens[0]?.isService).toBe(true);
          yield* meta.deleteAccessToken(user.id, "tok-1");
          expect(yield* meta.listAccessTokens(user.id)).toHaveLength(0);

          const pr = yield* meta.createPullRequest({
            repoId: repo.id,
            title: "Test PR",
            authorUsername: "alice",
            headRef: "feat",
            baseRef: "main",
          });
          const mergedPr = yield* meta.updatePullRequest(repo.id, pr.number, {
            state: "merged",
            mergeCommitOid: "b".repeat(40),
            mergedBy: "alice",
          });
          expect(mergedPr.mergedBy).toBe("alice");

          const rev2 = yield* collab.addPullRequestReview({
            repoId: repo.id,
            pullNumber: pr.number,
            authorUsername: "bob",
            state: "approved",
            commitOid: "c".repeat(40),
            official: true,
          });
          expect(rev2.official).toBe(true);
          expect(rev2.commitOid).toBe("c".repeat(40));
          expect(rev2.dismissed).toBe(false);

          yield* collab.dismissStaleReviews!(repo.id, pr.number);
          const dismissedList = yield* collab.listPullRequestReviews(repo.id, pr.number);
          expect(dismissedList[0]?.dismissed).toBe(true);

          const bp = yield* collab.upsertBranchProtection({
            repoId: repo.id,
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
          expect(bp.enablePush).toBe(false);
          expect(bp.statusCheckContexts).toEqual(["ci / *"]);
          expect(bp.dismissStaleApprovals).toBe(true);
          expect(bp.mergeWhitelistUsernames).toEqual(["alice"]);

          const sysHook = yield* meta.createWebhook(
            "*",
            "http://127.0.0.1:9999/hook",
            ["action_run_success"],
            { secret: "hook-secret", isSystem: true },
          );
          expect(sysHook.isSystem).toBe(true);
          expect(sysHook.secret).toBe("hook-secret");
          expect(yield* meta.listSystemWebhooks!()).toHaveLength(1);
          const updatedHook = yield* meta.updateWebhook(sysHook.id, { active: false });
          expect(updatedHook.active).toBe(false);

          // SqliteFactoryEventStore: append, listSince resume, scoped subscribe
          const liveEvents: Array<SequencedFactoryEvent> = [];
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* factoryEvents.subscribe((e) =>
                Effect.sync(() => {
                  liveEvents.push(e);
                }),
              );
              const e1 = yield* factoryEvents.append({ type: "repo.created", repo: "alice/demo" });
              const e2 = yield* factoryEvents.append({
                type: "branch.updated",
                repo: "alice/demo",
                branch: "main",
                sha: "a".repeat(40),
              });
              expect(e1.seq).toBe(1);
              expect(e2.seq).toBe(2);
            }),
          );
          expect(liveEvents).toHaveLength(2);
          const resumed = yield* factoryEvents.listSince(1);
          expect(resumed).toHaveLength(1);
          expect(resumed[0]?.event.type).toBe("branch.updated");

          // SqliteAgentStore: create/update/list sessions + append/list/subscribe events
          const session = yield* agentStore.createSession({
            repoId: repo.id,
            owner: "alice",
            repo: "demo",
            branch: "agent/fix-1",
            baseBranch: "main",
            title: "Fix config",
            status: "running",
            runner: "scripted",
            createdBy: "alice",
          });
          const updatedSession = yield* agentStore.updateSession(session.id, {
            status: "completed",
            headSha: "d".repeat(40),
            changeNumber: 1,
          });
          expect(updatedSession?.status).toBe("completed");
          expect(updatedSession?.changeNumber).toBe(1);
          expect(yield* agentStore.listSessions(repo.id)).toHaveLength(1);

          const streamedAgentEvents: Array<AgentEvent> = [];
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* agentStore.subscribe(session.id, (ev) =>
                Effect.sync(() => {
                  streamedAgentEvents.push(ev);
                }),
              );
              const ev1 = yield* agentStore.appendEvent(session.id, "user_message", {
                prompt: "Add feature",
              });
              const ev2 = yield* agentStore.appendEvent(session.id, "assistant_message", {
                text: "Done!",
              });
              expect(ev2.seq).toBeGreaterThan(ev1.seq);
            }),
          );
          expect(streamedAgentEvents).toHaveLength(2);
          const replayedAgentEvents = yield* agentStore.listEvents(
            session.id,
            streamedAgentEvents[0]?.seq,
          );
          expect(replayedAgentEvents).toHaveLength(1);
          expect(replayedAgentEvents[0]?.type).toBe("assistant_message");
        }).pipe(Effect.provide(allStores)),
      );
    } finally {
      close();
    }
  });

  it("supports atomic CAS git ref updates via makeSqlGitRefStoreLayer", async () => {
    const { sql, close } = createInMemorySqlStorage();
    try {
      const layer = makeSqlGitRefStoreLayer(sql);
      const oid1 = "1".repeat(40);
      const oid2 = "2".repeat(40);

      await Effect.runPromise(
        Effect.gen(function* () {
          const refs = yield* GitRefStore;
          yield* refs.compareAndSwapRef("repo-1", "refs/heads/main", ZERO_OID, oid1);
          expect(yield* refs.getRef("repo-1", "refs/heads/main")).toBe(oid1);

          const conflict = yield* Effect.exit(
            refs.compareAndSwapRef("repo-1", "refs/heads/main", ZERO_OID, oid2),
          );
          expect(Exit.isFailure(conflict)).toBe(true);

          yield* refs.compareAndSwapRef("repo-1", "refs/heads/main", oid1, oid2);
          expect(yield* refs.listRefs("repo-1")).toEqual([{ name: "refs/heads/main", oid: oid2 }]);
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      close();
    }
  });

  it("isolates refs and HEAD across multiple repos sharing one SqlStorageLike", async () => {
    const { sql, close } = createInMemorySqlStorage();
    try {
      const layer = makeSqlGitRefStoreLayer(sql);
      const oidA = "a".repeat(40);
      const oidB = "b".repeat(40);
      const oidBFeat = "c".repeat(40);

      await Effect.runPromise(
        Effect.gen(function* () {
          const refs = yield* GitRefStore;

          yield* refs.compareAndSwapRef("repo-a", "refs/heads/main", ZERO_OID, oidA);
          yield* refs.compareAndSwapRef("repo-b", "refs/heads/main", ZERO_OID, oidB);
          yield* refs.compareAndSwapRef("repo-b", "refs/heads/feat/forma", ZERO_OID, oidBFeat);

          yield* refs.setHead("repo-a", "refs/heads/main");
          yield* refs.setHead("repo-b", "refs/heads/develop");

          expect(yield* refs.getRef("repo-a", "refs/heads/main")).toBe(oidA);
          expect(yield* refs.getRef("repo-b", "refs/heads/main")).toBe(oidB);
          expect(yield* refs.getRef("repo-a", "refs/heads/feat/forma")).toBeUndefined();

          expect(yield* refs.listRefs("repo-a")).toEqual([{ name: "refs/heads/main", oid: oidA }]);
          expect(yield* refs.listRefs("repo-b")).toEqual([
            { name: "refs/heads/feat/forma", oid: oidBFeat },
            { name: "refs/heads/main", oid: oidB },
          ]);

          expect(yield* refs.getHead("repo-a")).toBe("refs/heads/main");
          expect(yield* refs.getHead("repo-b")).toBe("refs/heads/develop");

          // Deleting a ref in repo-b must not affect repo-a
          yield* refs.compareAndSwapRef("repo-b", "refs/heads/main", oidB, ZERO_OID);
          expect(yield* refs.getRef("repo-b", "refs/heads/main")).toBeUndefined();
          expect(yield* refs.getRef("repo-a", "refs/heads/main")).toBe(oidA);
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      close();
    }
  });

  it("migrates legacy single-repo git_refs and git_meta tables without crashing", async () => {
    const { sql, close } = createInMemorySqlStorage();
    try {
      const legacyOid = "9".repeat(40);
      const newOid = "4".repeat(40);

      sql.exec(`
        CREATE TABLE git_refs (
          name TEXT PRIMARY KEY,
          oid TEXT NOT NULL
        );
        CREATE TABLE git_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      sql.exec("INSERT INTO git_refs (name, oid) VALUES (?, ?)", "refs/heads/main", legacyOid);
      sql.exec("INSERT INTO git_meta (key, value) VALUES ('HEAD', ?)", "refs/heads/trunk");

      const layer = makeSqlGitRefStoreLayer(sql);
      await Effect.runPromise(
        Effect.gen(function* () {
          const refs = yield* GitRefStore;
          expect(yield* refs.getRef("", "refs/heads/main")).toBe(legacyOid);
          expect(yield* refs.getHead("")).toBe("refs/heads/trunk");

          yield* refs.compareAndSwapRef("repo-new", "refs/heads/main", ZERO_OID, newOid);
          expect(yield* refs.getRef("repo-new", "refs/heads/main")).toBe(newOid);
          expect(yield* refs.getRef("", "refs/heads/main")).toBe(legacyOid);
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      close();
    }
  });
});
