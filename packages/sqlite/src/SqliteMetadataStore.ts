import {
  type AccessTokenRecord,
  type Comment,
  ForgeConflictError,
  ForgeNotFoundError,
  ForgeStorageError,
  type Issue,
  type IssueState,
  MetadataStore,
  nextId,
  nowIso,
  type PullRequest,
  type PullRequestState,
  type Repository,
  type User,
  type Webhook,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { addColumnIfMissing, execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_METADATA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT,
  visibility TEXT NOT NULL DEFAULT 'public',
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
  merged_by TEXT,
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
  is_service INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  secret TEXT,
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`;

export const D1_SCHEMA_SQL = SQLITE_METADATA_SCHEMA_SQL;

const isUniqueConstraintError = (cause: unknown): boolean =>
  String(cause).toLowerCase().includes("unique");

const mapUser = (row: Record<string, unknown>): User => {
  const base: User = {
    id: String(row.id),
    username: String(row.username),
    email: String(row.email),
    displayName: String(row.display_name),
    isAdmin: Number(row.is_admin) === 1,
    createdAt: String(row.created_at),
  };
  return {
    ...base,
    passwordHash:
      row.password_hash === null || row.password_hash === undefined
        ? null
        : String(row.password_hash),
    visibility:
      row.visibility === null || row.visibility === undefined ? "public" : String(row.visibility),
  };
};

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
  mergeCommitOid:
    row.merge_commit_oid === null || row.merge_commit_oid === undefined
      ? null
      : String(row.merge_commit_oid),
  mergedBy: row.merged_by === null || row.merged_by === undefined ? null : String(row.merged_by),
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

const mapAccessToken = (row: Record<string, unknown>): AccessTokenRecord => {
  const isService = Number(row.is_service ?? 0) === 1;
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    tokenHash: String(row.token_hash),
    scopes: JSON.parse(String(row.scopes_json)) as ReadonlyArray<string>,
    ...(isService ? { isService: true } : {}),
    createdAt: String(row.created_at),
  };
};

const mapWebhook = (row: Record<string, unknown>): Webhook => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  url: String(row.url),
  events: JSON.parse(String(row.events_json)) as ReadonlyArray<string>,
  active: Number(row.active) === 1,
  secret: row.secret === null || row.secret === undefined ? null : String(row.secret),
  isSystem: Number(row.is_system ?? 0) === 1 || String(row.repo_id) === "*",
  createdAt: String(row.created_at),
});

export const migrateSqliteMetadataSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: async () => {
      await execSqlStatements(db, SQLITE_METADATA_SCHEMA_SQL);
      await addColumnIfMissing(db, "users", "password_hash TEXT");
      await addColumnIfMissing(db, "users", "visibility TEXT NOT NULL DEFAULT 'public'");
      await addColumnIfMissing(db, "pull_requests", "merged_by TEXT");
      await addColumnIfMissing(db, "access_tokens", "is_service INTEGER NOT NULL DEFAULT 0");
      await addColumnIfMissing(db, "webhooks", "secret TEXT");
      await addColumnIfMissing(db, "webhooks", "is_system INTEGER NOT NULL DEFAULT 0");
    },
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite metadata schema", cause }),
  });

export const migrateD1Schema = migrateSqliteMetadataSchema;

export const makeSqliteMetadataStoreLayer = (db: SqlDatabaseLike): Layer.Layer<MetadataStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new ForgeStorageError({ message: `SQLite ${op} failed`, cause }),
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
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const user: User = {
          id,
          username: input.username,
          email: input.email,
          displayName: input.displayName ?? input.username,
          isAdmin: input.isAdmin ?? false,
          passwordHash: input.passwordHash ?? null,
          visibility: input.visibility ?? "public",
          createdAt,
        };
        yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "INSERT INTO users (id, username, email, display_name, is_admin, password_hash, visibility, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              )
              .bind(
                user.id,
                user.username,
                user.email,
                user.displayName,
                user.isAdmin ? 1 : 0,
                user.passwordHash ?? null,
                user.visibility ?? "public",
                user.createdAt,
              )
              .run(),
          catch: (cause) =>
            isUniqueConstraintError(cause)
              ? new ForgeConflictError({
                  entity: "User",
                  message: `User "${input.username}" already exists`,
                })
              : new ForgeStorageError({ message: "SQLite createUser failed", cause }),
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

    updateUser: (username, patch) =>
      Effect.gen(function* () {
        const row = yield* query("getUserForUpdate", () =>
          db
            .prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE")
            .bind(username)
            .first(),
        );
        if (!row) return yield* new ForgeNotFoundError({ entity: "User", key: username });
        const existing = mapUser(row);
        const updated: User = {
          ...existing,
          displayName: patch.displayName ?? existing.displayName,
          email: patch.email ?? existing.email,
          passwordHash:
            patch.passwordHash !== undefined ? patch.passwordHash : (existing.passwordHash ?? null),
          visibility: patch.visibility ?? existing.visibility ?? "public",
        };
        yield* query("updateUser", () =>
          db
            .prepare(
              "UPDATE users SET display_name = ?, email = ?, password_hash = ?, visibility = ? WHERE id = ?",
            )
            .bind(
              updated.displayName,
              updated.email,
              updated.passwordHash ?? null,
              updated.visibility ?? "public",
              updated.id,
            )
            .run(),
        );
        return updated;
      }),

    createRepo: (input) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const now = yield* nowIso;
        const repo: Repository = {
          id,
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
              : new ForgeStorageError({ message: "SQLite createRepo failed", cause }),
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

    listAllRepos: () =>
      query("listAllRepos", async () => {
        const res = await db
          .prepare("SELECT * FROM repositories ORDER BY owner ASC, name ASC")
          .all();
        return res.results.map(mapRepo);
      }),

    createIssue: (input) =>
      Effect.gen(function* () {
        const number = yield* allocNumber(input.repoId);
        const id = yield* nextId;
        const now = yield* nowIso;
        const issue: Issue = {
          id,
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
        const updatedAt = yield* nowIso;
        const updated: Issue = {
          ...existing,
          title: patch.title ?? existing.title,
          body: patch.body ?? existing.body,
          state: patch.state ?? existing.state,
          labels: patch.labels ? [...patch.labels] : existing.labels,
          updatedAt,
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
        const id = yield* nextId;
        const now = yield* nowIso;
        const pr: PullRequest = {
          id,
          repoId: input.repoId,
          number,
          title: input.title,
          body: input.body ?? "",
          state: "open",
          authorUsername: input.authorUsername,
          headRef: input.headRef,
          baseRef: input.baseRef,
          mergeCommitOid: null,
          mergedBy: null,
          createdAt: now,
          updatedAt: now,
        };
        yield* query("createPullRequest", () =>
          db
            .prepare(
              "INSERT INTO pull_requests (id, repo_id, number, title, body, state, author_username, head_ref, base_ref, merge_commit_oid, merged_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
              pr.mergedBy ?? null,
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
        const updatedAt = yield* nowIso;
        const updated: PullRequest = {
          ...existing,
          title: patch.title ?? existing.title,
          body: patch.body ?? existing.body,
          state: patch.state ?? existing.state,
          mergeCommitOid:
            patch.mergeCommitOid !== undefined ? patch.mergeCommitOid : existing.mergeCommitOid,
          mergedBy: patch.mergedBy !== undefined ? patch.mergedBy : (existing.mergedBy ?? null),
          updatedAt,
        };
        yield* query("updatePullRequest", () =>
          db
            .prepare(
              "UPDATE pull_requests SET title = ?, body = ?, state = ?, merge_commit_oid = ?, merged_by = ?, updated_at = ? WHERE repo_id = ? AND number = ?",
            )
            .bind(
              updated.title,
              updated.body,
              updated.state,
              updated.mergeCommitOid,
              updated.mergedBy ?? null,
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
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const comment: Comment = {
          id,
          repoId: input.repoId,
          targetType: input.targetType,
          targetNumber: input.targetNumber,
          authorUsername: input.authorUsername,
          body: input.body,
          createdAt,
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
            "INSERT INTO access_tokens (id, user_id, name, token_hash, scopes_json, is_service, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            record.id,
            record.userId,
            record.name,
            record.tokenHash,
            JSON.stringify(record.scopes),
            record.isService ? 1 : 0,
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
        return mapAccessToken(row);
      }),

    listAccessTokens: (userId) =>
      query("listAccessTokens", async () => {
        const res = await db
          .prepare("SELECT * FROM access_tokens WHERE user_id = ? ORDER BY created_at ASC")
          .bind(userId)
          .all();
        return res.results.map(mapAccessToken);
      }),

    deleteAccessToken: (userId, tokenId) =>
      query("deleteAccessToken", async () => {
        await db
          .prepare("DELETE FROM access_tokens WHERE user_id = ? AND (id = ? OR name = ?)")
          .bind(userId, tokenId, tokenId)
          .run();
      }),

    listWebhooks: (repoId) =>
      query("listWebhooks", async () => {
        const res = await db
          .prepare("SELECT * FROM webhooks WHERE repo_id = ? ORDER BY created_at ASC")
          .bind(repoId)
          .all();
        return res.results.map(mapWebhook);
      }),

    createWebhook: (repoId, url, events, options) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const isSystem = options?.isSystem ?? repoId === "*";
        const active = options?.active ?? true;
        const secret = options?.secret ?? null;
        const hook: Webhook = {
          id,
          repoId,
          url,
          events: [...events],
          active,
          secret,
          isSystem,
          createdAt,
        };
        yield* query("createWebhook", () =>
          db
            .prepare(
              "INSERT INTO webhooks (id, repo_id, url, events_json, active, secret, is_system, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              hook.id,
              hook.repoId,
              hook.url,
              JSON.stringify(hook.events),
              hook.active ? 1 : 0,
              hook.secret ?? null,
              hook.isSystem ? 1 : 0,
              hook.createdAt,
            )
            .run(),
        );
        return hook;
      }),

    listSystemWebhooks: () =>
      query("listSystemWebhooks", async () => {
        const res = await db
          .prepare(
            "SELECT * FROM webhooks WHERE is_system = 1 OR repo_id = '*' ORDER BY created_at ASC",
          )
          .all();
        return res.results.map(mapWebhook);
      }),

    updateWebhook: (id, patch) =>
      Effect.gen(function* () {
        const row = yield* query("getWebhookForUpdate", () =>
          db.prepare("SELECT * FROM webhooks WHERE id = ?").bind(id).first(),
        );
        if (!row) return yield* new ForgeNotFoundError({ entity: "Webhook", key: id });
        const existing = mapWebhook(row);
        const updated: Webhook = {
          ...existing,
          url: patch.url ?? existing.url,
          events: patch.events ? [...patch.events] : existing.events,
          active: patch.active ?? existing.active,
          secret: patch.secret !== undefined ? patch.secret : (existing.secret ?? null),
        };
        yield* query("updateWebhook", () =>
          db
            .prepare(
              "UPDATE webhooks SET url = ?, events_json = ?, active = ?, secret = ? WHERE id = ?",
            )
            .bind(
              updated.url,
              JSON.stringify(updated.events),
              updated.active ? 1 : 0,
              updated.secret ?? null,
              updated.id,
            )
            .run(),
        );
        return updated;
      }),
  });
};

export const makeD1MetadataStoreLayer = makeSqliteMetadataStoreLayer;
