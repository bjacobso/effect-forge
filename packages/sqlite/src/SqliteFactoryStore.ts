import {
  type AuditActorType,
  type AuditLogEntry,
  AuditStore,
  decryptSecret,
  DEFAULT_DEV_SECRETS_KEY,
  type Deployment,
  type DeploymentStatus,
  encryptSecret,
  type Environment,
  EnvironmentStore,
  ForgeNotFoundError,
  ForgeStorageError,
  nextId,
  nowIso,
  type SecretMetadata,
  SecretsKey,
  SecretsStore,
} from "@effect-forge/core";
import { Effect, Layer, Option } from "effect";
import { execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_FACTORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS repo_secrets (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  env_scope TEXT NOT NULL DEFAULT '',
  environment TEXT,
  name TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, env_scope, name)
);

CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  require_approval INTEGER NOT NULL DEFAULT 0,
  reviewers_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE(repo_id, name)
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  environment TEXT NOT NULL COLLATE NOCASE,
  commit_oid TEXT NOT NULL,
  ref TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  approved_by TEXT,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  repo_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_type TEXT NOT NULL DEFAULT 'human',
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
`;

export const D1_FACTORY_SCHEMA_SQL = SQLITE_FACTORY_SCHEMA_SQL;

const normalizeEnvScope = (environment?: string | null): string =>
  environment ? environment.trim().toLowerCase() : "";

const mapSecretMetadata = (row: Record<string, unknown>): SecretMetadata => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  name: String(row.name),
  environment:
    row.environment === null || row.environment === undefined ? null : String(row.environment),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapEnvironment = (row: Record<string, unknown>): Environment => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  name: String(row.name),
  requireApproval: Number(row.require_approval) === 1,
  reviewers: JSON.parse(String(row.reviewers_json)) as ReadonlyArray<string>,
  createdAt: String(row.created_at),
});

const mapDeployment = (row: Record<string, unknown>): Deployment => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  environment: String(row.environment),
  commitOid: String(row.commit_oid),
  ref: String(row.ref),
  status: String(row.status) as DeploymentStatus,
  requestedBy: String(row.requested_by),
  approvedBy:
    row.approved_by === null || row.approved_by === undefined ? null : String(row.approved_by),
  summary: String(row.summary),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapAuditLog = (row: Record<string, unknown>): AuditLogEntry => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  actor: String(row.actor),
  actorType: String(row.actor_type) as AuditActorType,
  action: String(row.action),
  target: String(row.target),
  metadata: JSON.parse(String(row.metadata_json)) as Readonly<Record<string, unknown>>,
  createdAt: String(row.created_at),
});

export const migrateSqliteFactorySchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execSqlStatements(db, SQLITE_FACTORY_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite factory schema", cause }),
  });

export const migrateD1FactorySchema = migrateSqliteFactorySchema;

export const makeSqliteSecretsStoreLayer = (
  db: SqlDatabaseLike,
  keyMaterial?: string,
): Layer.Layer<SecretsStore> =>
  Layer.effect(
    SecretsStore,
    Effect.gen(function* () {
      const maybeKey = yield* Effect.serviceOption(SecretsKey);
      const effectiveKey = Option.isSome(maybeKey)
        ? maybeKey.value.key
        : (keyMaterial ?? DEFAULT_DEV_SECRETS_KEY);

      const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
        Effect.tryPromise({
          try: fn,
          catch: (cause) =>
            new ForgeStorageError({ message: `SQLite secrets ${op} failed`, cause }),
        });

      return {
        setSecret: (input) =>
          Effect.gen(function* () {
            const envScope = normalizeEnvScope(input.environment);
            const envValue = envScope.length > 0 ? (input.environment?.trim() ?? null) : null;
            const existingRow = yield* query("getSecretForUpsert", () =>
              db
                .prepare(
                  "SELECT id, created_at FROM repo_secrets WHERE repo_id = ? AND env_scope = ? AND name = ?",
                )
                .bind(input.repoId, envScope, input.name)
                .first(),
            );
            const encrypted = yield* encryptSecret(input.value, effectiveKey);
            const id = existingRow ? String(existingRow.id) : yield* nextId;
            const now = yield* nowIso;
            const metadata: SecretMetadata = {
              id,
              repoId: input.repoId,
              name: input.name,
              environment: envValue,
              createdAt: existingRow ? String(existingRow.created_at) : now,
              updatedAt: now,
            };
            yield* query("setSecret", () =>
              db
                .prepare(
                  `INSERT INTO repo_secrets (id, repo_id, env_scope, environment, name, ciphertext, iv, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(repo_id, env_scope, name) DO UPDATE SET
                     environment = excluded.environment,
                     ciphertext = excluded.ciphertext,
                     iv = excluded.iv,
                     updated_at = excluded.updated_at`,
                )
                .bind(
                  metadata.id,
                  metadata.repoId,
                  envScope,
                  metadata.environment,
                  metadata.name,
                  encrypted.ciphertext,
                  encrypted.iv,
                  metadata.createdAt,
                  metadata.updatedAt,
                )
                .run(),
            );
            return metadata;
          }),

        listSecretNames: (repoId, environment) =>
          query("listSecretNames", async () => {
            const res =
              environment === undefined
                ? await db
                    .prepare(
                      "SELECT id, repo_id, environment, name, created_at, updated_at FROM repo_secrets WHERE repo_id = ? ORDER BY env_scope ASC, name ASC",
                    )
                    .bind(repoId)
                    .all()
                : await db
                    .prepare(
                      "SELECT id, repo_id, environment, name, created_at, updated_at FROM repo_secrets WHERE repo_id = ? AND env_scope = ? ORDER BY name ASC",
                    )
                    .bind(repoId, normalizeEnvScope(environment))
                    .all();
            return res.results.map(mapSecretMetadata);
          }),

        getDecryptedSecrets: (repoId, environment) =>
          Effect.gen(function* () {
            const envScope = normalizeEnvScope(environment);
            const rows = yield* query("getDecryptedSecrets", async () => {
              const repoRes = await db
                .prepare(
                  "SELECT name, ciphertext, iv FROM repo_secrets WHERE repo_id = ? AND env_scope = '' ORDER BY name ASC",
                )
                .bind(repoId)
                .all();
              if (envScope.length === 0) return repoRes.results;
              const envRes = await db
                .prepare(
                  "SELECT name, ciphertext, iv FROM repo_secrets WHERE repo_id = ? AND env_scope = ? ORDER BY name ASC",
                )
                .bind(repoId, envScope)
                .all();
              return [...repoRes.results, ...envRes.results];
            });
            const resolved: Record<string, string> = {};
            for (const row of rows) {
              const plaintext = yield* decryptSecret(
                String(row.ciphertext),
                String(row.iv),
                effectiveKey,
              );
              resolved[String(row.name)] = plaintext;
            }
            return resolved;
          }),

        deleteSecret: (repoId, name, environment) =>
          query("deleteSecret", async () => {
            await db
              .prepare("DELETE FROM repo_secrets WHERE repo_id = ? AND env_scope = ? AND name = ?")
              .bind(repoId, normalizeEnvScope(environment), name)
              .run();
          }),
      };
    }),
  );

export const makeD1SecretsStoreLayer = makeSqliteSecretsStoreLayer;

export const makeSqliteEnvironmentStoreLayer = (
  db: SqlDatabaseLike,
): Layer.Layer<EnvironmentStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) =>
        new ForgeStorageError({ message: `SQLite environments ${op} failed`, cause }),
    });

  return Layer.succeed(EnvironmentStore, {
    upsertEnvironment: (input) =>
      Effect.gen(function* () {
        const existingRow = yield* query("getEnvironmentForUpsert", () =>
          db
            .prepare("SELECT * FROM environments WHERE repo_id = ? AND name = ? COLLATE NOCASE")
            .bind(input.repoId, input.name)
            .first(),
        );
        const existing = existingRow ? mapEnvironment(existingRow) : undefined;
        const id = existing?.id ?? (yield* nextId);
        const createdAt = existing?.createdAt ?? (yield* nowIso);
        const env: Environment = {
          id,
          repoId: input.repoId,
          name: existing?.name ?? input.name,
          requireApproval: input.requireApproval ?? existing?.requireApproval ?? false,
          reviewers: input.reviewers ? [...input.reviewers] : (existing?.reviewers ?? []),
          createdAt,
        };
        yield* query("upsertEnvironment", () =>
          db
            .prepare(
              `INSERT INTO environments (id, repo_id, name, require_approval, reviewers_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(repo_id, name) DO UPDATE SET
                 require_approval = excluded.require_approval,
                 reviewers_json = excluded.reviewers_json`,
            )
            .bind(
              env.id,
              env.repoId,
              env.name,
              env.requireApproval ? 1 : 0,
              JSON.stringify(env.reviewers),
              env.createdAt,
            )
            .run(),
        );
        return env;
      }),

    getEnvironment: (repoId, name) =>
      Effect.gen(function* () {
        const row = yield* query("getEnvironment", () =>
          db
            .prepare("SELECT * FROM environments WHERE repo_id = ? AND name = ? COLLATE NOCASE")
            .bind(repoId, name)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({ entity: "Environment", key: `${repoId}/${name}` });
        }
        return mapEnvironment(row);
      }),

    listEnvironments: (repoId) =>
      query("listEnvironments", async () => {
        const res = await db
          .prepare("SELECT * FROM environments WHERE repo_id = ? ORDER BY name ASC")
          .bind(repoId)
          .all();
        return res.results.map(mapEnvironment);
      }),

    createDeployment: (input) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const now = yield* nowIso;
        const deployment: Deployment = {
          id,
          repoId: input.repoId,
          environment: input.environment,
          commitOid: input.commitOid,
          ref: input.ref,
          status: input.status ?? "running",
          requestedBy: input.requestedBy,
          approvedBy: input.approvedBy ?? null,
          summary: input.summary ?? "",
          createdAt: now,
          updatedAt: now,
        };
        yield* query("createDeployment", () =>
          db
            .prepare(
              `INSERT INTO deployments (id, repo_id, environment, commit_oid, ref, status, requested_by, approved_by, summary, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              deployment.id,
              deployment.repoId,
              deployment.environment,
              deployment.commitOid,
              deployment.ref,
              deployment.status,
              deployment.requestedBy,
              deployment.approvedBy,
              deployment.summary,
              deployment.createdAt,
              deployment.updatedAt,
            )
            .run(),
        );
        return deployment;
      }),

    getDeployment: (repoId, deploymentId) =>
      Effect.gen(function* () {
        const row = yield* query("getDeployment", () =>
          db
            .prepare("SELECT * FROM deployments WHERE repo_id = ? AND id = ?")
            .bind(repoId, deploymentId)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({
            entity: "Deployment",
            key: `${repoId}/${deploymentId}`,
          });
        }
        return mapDeployment(row);
      }),

    updateDeployment: (repoId, deploymentId, patch) =>
      Effect.gen(function* () {
        const row = yield* query("getDeploymentForUpdate", () =>
          db
            .prepare("SELECT * FROM deployments WHERE repo_id = ? AND id = ?")
            .bind(repoId, deploymentId)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({
            entity: "Deployment",
            key: `${repoId}/${deploymentId}`,
          });
        }
        const existing = mapDeployment(row);
        const updatedAt = yield* nowIso;
        const updated: Deployment = {
          ...existing,
          status: patch.status ?? existing.status,
          approvedBy: patch.approvedBy !== undefined ? patch.approvedBy : existing.approvedBy,
          summary: patch.summary ?? existing.summary,
          updatedAt,
        };
        yield* query("updateDeployment", () =>
          db
            .prepare(
              "UPDATE deployments SET status = ?, approved_by = ?, summary = ?, updated_at = ? WHERE repo_id = ? AND id = ?",
            )
            .bind(
              updated.status,
              updated.approvedBy,
              updated.summary,
              updated.updatedAt,
              repoId,
              deploymentId,
            )
            .run(),
        );
        return updated;
      }),

    listDeployments: (repoId, environment) =>
      query("listDeployments", async () => {
        const res = environment
          ? await db
              .prepare(
                "SELECT * FROM deployments WHERE repo_id = ? AND environment = ? COLLATE NOCASE ORDER BY created_at DESC",
              )
              .bind(repoId, environment)
              .all()
          : await db
              .prepare("SELECT * FROM deployments WHERE repo_id = ? ORDER BY created_at DESC")
              .bind(repoId)
              .all();
        return res.results.map(mapDeployment);
      }),
  });
};

export const makeD1EnvironmentStoreLayer = makeSqliteEnvironmentStoreLayer;

export const makeSqliteAuditStoreLayer = (db: SqlDatabaseLike): Layer.Layer<AuditStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new ForgeStorageError({ message: `SQLite audit ${op} failed`, cause }),
    });

  return Layer.succeed(AuditStore, {
    record: (input) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const entry: AuditLogEntry = {
          id,
          repoId: input.repoId,
          actor: input.actor,
          actorType: input.actorType ?? "human",
          action: input.action,
          target: input.target,
          metadata: input.metadata ?? {},
          createdAt,
        };
        yield* query("record", () =>
          db
            .prepare(
              "INSERT INTO audit_logs (id, repo_id, actor, actor_type, action, target, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              entry.id,
              entry.repoId,
              entry.actor,
              entry.actorType,
              entry.action,
              entry.target,
              JSON.stringify(entry.metadata),
              entry.createdAt,
            )
            .run(),
        );
        return entry;
      }),

    listByRepo: (repoId, limit = 100) =>
      query("listByRepo", async () => {
        const res = await db
          .prepare("SELECT * FROM audit_logs WHERE repo_id = ? ORDER BY seq DESC LIMIT ?")
          .bind(repoId, limit)
          .all();
        return res.results.map(mapAuditLog);
      }),
  });
};

export const makeD1AuditStoreLayer = makeSqliteAuditStoreLayer;
