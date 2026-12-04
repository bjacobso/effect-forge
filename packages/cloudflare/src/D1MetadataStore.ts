import {
  type AccessTokenRecord,
  type Comment,
  ForgeConflictError,
  ForgeNotFoundError,
  ForgeStorageError,
  type Issue,
  type IssueState,
  MetadataStore,
  type PullRequest,
  type PullRequestState,
  type Repository,
  type User,
  type Webhook,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { type D1DatabaseLike, execD1Statements } from "./Bindings.js";

export const D1_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repositories (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  default_branch TEXT NOT NULL DEFAULT 'main',
  is_private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner, name)
);

CREATE TABLE IF NOT EXISTS repo_counters (
  repo_id TEXT PRIMARY KEY,
  next_number INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS issues (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  author_username TEXT NOT NULL,
  labels_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, number)
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  author_username TEXT NOT NULL,
  head_ref TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  merge_commit_oid TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, number)
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_number INTEGER NOT NULL,
  author_username TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS access_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
`;

const nowIso = () => new Date().toISOString();
const newId = () => globalThis.crypto.randomUUID();

const isUniqueConstraintError = (cause: unknown): boolean =>
  String(cause).toLowerCase().includes("unique");

const mapUser = (row: Record<string, unknown>): User => ({
  id: String(row.id),
  username: String(row.username),
  email: String(row.email),
  displayName: String(row.display_name),
  isAdmin: Number(row.is_admin) === 1,
  createdAt: String(row.created_at),
});

const mapRepo = (row: Record<string, unknown>): Repository => ({
  id: String(row.id),
  owner: String(row.owner),
  name: String(row.name),
  description: String(row.description),
  defaultBranch: String(row.default_branch),
  isPrivate: Number(row.is_private) === 1,
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapIssue = (row: Record<string, unknown>): Issue => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  number: Number(row.number),
  title: String(row.title),
  body: String(row.body),
  state: String(row.state) as IssueState,
  authorUsername: String(row.author_username),
  labels: JSON.parse(String(row.labels_json)) as ReadonlyArray<string>,
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapPr = (row: Record<string, unknown>): PullRequest => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  number: Number(row.number),
  title: String(row.title),
  body: String(row.body),
  state: String(row.state) as PullRequestState,
  authorUsername: String(row.author_username),
  headRef: String(row.head_ref),
  baseRef: String(row.base_ref),
  mergeCommitOid: row.merge_commit_oid === null ? null : String(row.merge_commit_oid),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapComment = (row: Record<string, unknown>): Comment => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  targetType: String(row.target_type) as "issue" | "pull",
  targetNumber: Number(row.target_number),
  authorUsername: String(row.author_username),
  body: String(row.body),
  createdAt: String(row.created_at),
});

export const migrateD1Schema = (db: D1DatabaseLike): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execD1Statements(db, D1_SCHEMA_SQL),
    catch: (cause) => new ForgeStorageError({ message: "Failed to migrate D1 schema", cause }),
  });

export const makeD1MetadataStoreLayer = (db: D1DatabaseLike): Layer.Layer<MetadataStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new ForgeStorageError({ message: `D1 ${op} failed`, cause }),
    });

  const allocNumber = (repoId: string): Effect.Effect<number, ForgeStorageError> =>
    query("allocNumber", async () => {
      await db
        .prepare(
          "INSERT INTO repo_counters (repo_id, next_number) VALUES (?, 1) ON CONFLICT(repo_id) DO UPDATE SET next_number = next_number + 1",
        )
        .bind(repoId)
        .run();
      const row = await db
        .prepare("SELECT next_number FROM repo_counters WHERE repo_id = ?")
        .bind(repoId)
        .first<{ next_number: number }>();
      return Number(row?.next_number ?? 1);
    });

  return Layer.succeed(MetadataStore, {
    createUser: (input) =>
      Effect.gen(function* () {
        const user: User = {
          id: newId(),
          username: input.username,
          email: input.email,
          displayName: input.displayName ?? input.username,
          isAdmin: input.isAdmin ?? false,
          createdAt: nowIso(),
        };
        yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "INSERT INTO users (id, username, email, display_name, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)",
              )
              .bind(
                user.id,
                user.username,
                user.email,
                user.displayName,
                user.isAdmin ? 1 : 0,
                user.createdAt,
              )
              .run(),
          catch: (cause) =>
            isUniqueConstraintError(cause)
              ? new ForgeConflictError({
                  entity: "User",
                  message: `User "${input.username}" already exists`,
                })
              : new ForgeStorageError({ message: "D1 createUser failed", cause }),
        });
        return user;
      }),

    getUserByUsername: (username) =>
      Effect.gen(function* () {
        const row = yield* query("getUserByUsername", () =>
          db
            .prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE")
            .bind(username)
            .first(),
        );
        if (!row) return yield* new ForgeNotFoundError({ entity: "User", key: username });
        return mapUser(row);
      }),

    getUserById: (id) =>
      Effect.gen(function* () {
        const row = yield* query("getUserById", () =>
          db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first(),
        );
        if (!row) return yield* new ForgeNotFoundError({ entity: "User", key: id });
        return mapUser(row);
      }),

    listUsers: () =>
      query("listUsers", async () => {
        const res = await db.prepare("SELECT * FROM users ORDER BY created_at ASC").all();
        return res.results.map(mapUser);
      }),

    createRepo: (input) =>
      Effect.gen(function* () {
        const now = nowIso();
        const repo: Repository = {
          id: newId(),
          owner: input.owner,
          name: input.name,
          description: input.description ?? "",
          defaultBranch: input.defaultBranch ?? "main",
          isPrivate: input.isPrivate ?? false,
          createdAt: now,
          updatedAt: now,
        };
        yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "INSERT INTO repositories (id, owner, name, description, default_branch, is_private, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              )
              .bind(
                repo.id,
                repo.owner,
                repo.name,
                repo.description,
                repo.defaultBranch,
                repo.isPrivate ? 1 : 0,
                repo.createdAt,
                repo.updatedAt,
              )
              .run(),
          catch: (cause) =>
            isUniqueConstraintError(cause)
              ? new ForgeConflictError({
                  entity: "Repository",
                  message: `Repository "${input.owner}/${input.name}" already exists`,
                })
              : new ForgeStorageError({ message: "D1 createRepo failed", cause }),
        });
        return repo;
      }),

    getRepo: (owner, name) =>
      Effect.gen(function* () {
        const row = yield* query("getRepo", () =>
          db
            .prepare(
              "SELECT * FROM repositories WHERE owner = ? COLLATE NOCASE AND name = ? COLLATE NOCASE",
            )
            .bind(owner, name)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({ entity: "Repository", key: `${owner}/${name}` });
        }
        return mapRepo(row);
      }),

    listReposByOwner: (owner) =>
      query("listReposByOwner", async () => {
        const res = await db
          .prepare("SELECT * FROM repositories WHERE owner = ? COLLATE NOCASE ORDER BY name ASC")
          .bind(owner)
          .all();
        return res.results.map(mapRepo);
      }),

    createIssue: (input) =>
      Effect.gen(function* () {
        const number = yield* allocNumber(input.repoId);
        const now = nowIso();
        const issue: Issue = {
          id: newId(),
          repoId: input.repoId,
          number,
          title: input.title,
          body: input.body ?? "",
          state: "open",
          authorUsername: input.authorUsername,
          labels: [...(input.labels ?? [])],
          createdAt: now,
          updatedAt: now,
        };
        yield* query("createIssue", () =>
          db
            .prepare(
              "INSERT INTO issues (id, repo_id, number, title, body, state, author_username, labels_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              issue.id,
              issue.repoId,
              issue.number,
              issue.title,
              issue.body,
              issue.state,
              issue.authorUsername,
              JSON.stringify(issue.labels),
              issue.createdAt,
              issue.updatedAt,
            )
            .run(),
        );
        return issue;
      }),

    listIssues: (repoId, state) =>
      query("listIssues", async () => {
        const res = state
          ? await db
              .prepare("SELECT * FROM issues WHERE repo_id = ? AND state = ? ORDER BY number DESC")
              .bind(repoId, state)
              .all()
          : await db
              .prepare("SELECT * FROM issues WHERE repo_id = ? ORDER BY number DESC")
              .bind(repoId)
              .all();
        return res.results.map(mapIssue);
      }),

    getIssue: (repoId, number) =>
      Effect.gen(function* () {
        const row = yield* query("getIssue", () =>
          db
            .prepare("SELECT * FROM issues WHERE repo_id = ? AND number = ?")
            .bind(repoId, number)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({ entity: "Issue", key: `${repoId}#${number}` });
        }
        return mapIssue(row);
      }),

    updateIssue: (repoId, number, patch) =>
      Effect.gen(function* () {
        const row = yield* query("getIssueForUpdate", () =>
          db
            .prepare("SELECT * FROM issues WHERE repo_id = ? AND number = ?")
            .bind(repoId, number)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({ entity: "Issue", key: `${repoId}#${number}` });
        }
        const existing = mapIssue(row);
        const updated: Issue = {
          ...existing,
          title: patch.title ?? existing.title,
          body: patch.body ?? existing.body,
          state: patch.state ?? existing.state,
          labels: patch.labels ? [...patch.labels] : existing.labels,
          updatedAt: nowIso(),
        };
        yield* query("updateIssue", () =>
          db
            .prepare(
              "UPDATE issues SET title = ?, body = ?, state = ?, labels_json = ?, updated_at = ? WHERE repo_id = ? AND number = ?",
            )
            .bind(
              updated.title,
              updated.body,
              updated.state,
              JSON.stringify(updated.labels),
              updated.updatedAt,
              repoId,
              number,
            )
            .run(),
        );
        return updated;
      }),

    createPullRequest: (input) =>
      Effect.gen(function* () {
        const number = yield* allocNumber(input.repoId);
        const now = nowIso();
        const pr: PullRequest = {
          id: newId(),
          repoId: input.repoId,
          number,
          title: input.title,
          body: input.body ?? "",
          state: "open",
          authorUsername: input.authorUsername,
          headRef: input.headRef,
          baseRef: input.baseRef,
          mergeCommitOid: null,
          createdAt: now,
          updatedAt: now,
        };
        yield* query("createPullRequest", () =>
          db
            .prepare(
              "INSERT INTO pull_requests (id, repo_id, number, title, body, state, author_username, head_ref, base_ref, merge_commit_oid, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              pr.id,
              pr.repoId,
              pr.number,
              pr.title,
              pr.body,
              pr.state,
              pr.authorUsername,
              pr.headRef,
              pr.baseRef,
              pr.mergeCommitOid,
              pr.createdAt,
              pr.updatedAt,
            )
            .run(),
        );
        return pr;
      }),

    listPullRequests: (repoId, state) =>
      query("listPullRequests", async () => {
        const res = state
          ? await db
              .prepare(
                "SELECT * FROM pull_requests WHERE repo_id = ? AND state = ? ORDER BY number DESC",
              )
              .bind(repoId, state)
              .all()
          : await db
              .prepare("SELECT * FROM pull_requests WHERE repo_id = ? ORDER BY number DESC")
              .bind(repoId)
              .all();
        return res.results.map(mapPr);
      }),

    getPullRequest: (repoId, number) =>
      Effect.gen(function* () {
        const row = yield* query("getPullRequest", () =>
          db
            .prepare("SELECT * FROM pull_requests WHERE repo_id = ? AND number = ?")
            .bind(repoId, number)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({
            entity: "PullRequest",
            key: `${repoId}!${number}`,
          });
        }
        return mapPr(row);
      }),

    updatePullRequest: (repoId, number, patch) =>
      Effect.gen(function* () {
        const row = yield* query("getPrForUpdate", () =>
          db
            .prepare("SELECT * FROM pull_requests WHERE repo_id = ? AND number = ?")
            .bind(repoId, number)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({
            entity: "PullRequest",
            key: `${repoId}!${number}`,
          });
        }
        const existing = mapPr(row);
        const updated: PullRequest = {
          ...existing,
          title: patch.title ?? existing.title,
          body: patch.body ?? existing.body,
          state: patch.state ?? existing.state,
          mergeCommitOid:
            patch.mergeCommitOid !== undefined ? patch.mergeCommitOid : existing.mergeCommitOid,
          updatedAt: nowIso(),
        };
        yield* query("updatePullRequest", () =>
          db
            .prepare(
              "UPDATE pull_requests SET title = ?, body = ?, state = ?, merge_commit_oid = ?, updated_at = ? WHERE repo_id = ? AND number = ?",
            )
            .bind(
              updated.title,
              updated.body,
              updated.state,
              updated.mergeCommitOid,
              updated.updatedAt,
              repoId,
              number,
            )
            .run(),
        );
        return updated;
      }),

    addComment: (input) =>
      Effect.gen(function* () {
        const comment: Comment = {
          id: newId(),
          repoId: input.repoId,
          targetType: input.targetType,
          targetNumber: input.targetNumber,
          authorUsername: input.authorUsername,
          body: input.body,
          createdAt: nowIso(),
        };
        yield* query("addComment", () =>
          db
            .prepare(
              "INSERT INTO comments (id, repo_id, target_type, target_number, author_username, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              comment.id,
              comment.repoId,
              comment.targetType,
              comment.targetNumber,
              comment.authorUsername,
              comment.body,
              comment.createdAt,
            )
            .run(),
        );
        return comment;
      }),

    listComments: (repoId, targetType, targetNumber) =>
      query("listComments", async () => {
        const res = await db
          .prepare(
            "SELECT * FROM comments WHERE repo_id = ? AND target_type = ? AND target_number = ? ORDER BY created_at ASC",
          )
          .bind(repoId, targetType, targetNumber)
          .all();
        return res.results.map(mapComment);
      }),

    saveAccessToken: (record) =>
      query("saveAccessToken", async () => {
        await db
          .prepare(
            "INSERT INTO access_tokens (id, user_id, name, token_hash, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(
            record.id,
            record.userId,
            record.name,
            record.tokenHash,
            JSON.stringify(record.scopes),
            record.createdAt,
          )
          .run();
      }),

    findAccessTokenByHash: (tokenHash) =>
      query("findAccessTokenByHash", async () => {
        const row = await db
          .prepare("SELECT * FROM access_tokens WHERE token_hash = ?")
          .bind(tokenHash)
          .first();
        if (!row) return undefined;
        return {
          id: String(row.id),
          userId: String(row.user_id),
          name: String(row.name),
          tokenHash: String(row.token_hash),
          scopes: JSON.parse(String(row.scopes_json)) as ReadonlyArray<string>,
          createdAt: String(row.created_at),
        } satisfies AccessTokenRecord;
      }),

    listWebhooks: (repoId) =>
      query("listWebhooks", async () => {
        const res = await db.prepare("SELECT * FROM webhooks WHERE repo_id = ?").bind(repoId).all();
        return res.results.map((row): Webhook => ({
          id: String(row.id),
          repoId: String(row.repo_id),
          url: String(row.url),
          events: JSON.parse(String(row.events_json)) as ReadonlyArray<string>,
          active: Number(row.active) === 1,
          createdAt: String(row.created_at),
        }));
      }),

    createWebhook: (repoId, url, events) =>
      Effect.gen(function* () {
        const hook: Webhook = {
          id: newId(),
          repoId,
          url,
          events: [...events],
          active: true,
          createdAt: nowIso(),
        };
        yield* query("createWebhook", () =>
          db
            .prepare(
              "INSERT INTO webhooks (id, repo_id, url, events_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(hook.id, hook.repoId, hook.url, JSON.stringify(hook.events), 1, hook.createdAt)
            .run(),
        );
        return hook;
      }),
  });
};
