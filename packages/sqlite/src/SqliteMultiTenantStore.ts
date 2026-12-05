import {
  ForgeConflictError,
  ForgeNotFoundError,
  ForgeStorageError,
  MultiTenantStore,
  nextId,
  nowIso,
  type Organization,
  type PermissionLevel,
  type Release,
  type ReleaseAsset,
  type RepoCollaborator,
  type Team,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_MULTITENANT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL DEFAULT 'read',
  created_at TEXT NOT NULL,
  UNIQUE(org_id, name)
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL,
  username TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (team_id, username)
);

CREATE TABLE IF NOT EXISTS repo_collaborators (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  username TEXT NOT NULL COLLATE NOCASE,
  permission TEXT NOT NULL DEFAULT 'read',
  created_at TEXT NOT NULL,
  UNIQUE(repo_id, username)
);

CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  tag_name TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  draft INTEGER NOT NULL DEFAULT 0,
  prerelease INTEGER NOT NULL DEFAULT 0,
  author_username TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(repo_id, tag_name)
);

CREATE TABLE IF NOT EXISTS release_assets (
  id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL,
  name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(release_id, name)
);
`;

export const D1_MULTITENANT_SCHEMA_SQL = SQLITE_MULTITENANT_SCHEMA_SQL;

const isUniqueConstraintError = (cause: unknown): boolean =>
  String(cause).toLowerCase().includes("unique");

const mapOrg = (row: Record<string, unknown>): Organization => ({
  id: String(row.id),
  name: String(row.name),
  displayName: String(row.display_name),
  description: String(row.description),
  createdAt: String(row.created_at),
});

const mapCollaborator = (row: Record<string, unknown>): RepoCollaborator => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  username: String(row.username),
  permission: String(row.permission) as PermissionLevel,
  createdAt: String(row.created_at),
});

const mapReleaseAsset = (row: Record<string, unknown>): ReleaseAsset => ({
  id: String(row.id),
  releaseId: String(row.release_id),
  name: String(row.name),
  contentType: String(row.content_type),
  size: Number(row.size),
  blobKey: String(row.blob_key),
  createdAt: String(row.created_at),
});

export const migrateSqliteMultiTenantSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execSqlStatements(db, SQLITE_MULTITENANT_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite multi-tenant schema", cause }),
  });

export const migrateD1MultiTenantSchema = migrateSqliteMultiTenantSchema;

export const makeSqliteMultiTenantStoreLayer = (
  db: SqlDatabaseLike,
): Layer.Layer<MultiTenantStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) =>
        new ForgeStorageError({ message: `SQLite multi-tenant ${op} failed`, cause }),
    });

  const loadTeamMembers = async (teamId: string): Promise<Array<string>> => {
    const res = await db
      .prepare("SELECT username FROM team_members WHERE team_id = ? ORDER BY created_at ASC")
      .bind(teamId)
      .all();
    return res.results.map((r) => String(r.username));
  };

  const mapTeam = async (row: Record<string, unknown>): Promise<Team> => {
    const id = String(row.id);
    const members = await loadTeamMembers(id);
    return {
      id,
      orgId: String(row.org_id),
      name: String(row.name),
      description: String(row.description),
      permission: String(row.permission) as PermissionLevel,
      members,
      createdAt: String(row.created_at),
    };
  };

  const loadReleaseAssets = async (releaseId: string): Promise<Array<ReleaseAsset>> => {
    const res = await db
      .prepare("SELECT * FROM release_assets WHERE release_id = ? ORDER BY created_at ASC")
      .bind(releaseId)
      .all();
    return res.results.map(mapReleaseAsset);
  };

  const mapRelease = async (row: Record<string, unknown>): Promise<Release> => {
    const id = String(row.id);
    const assets = await loadReleaseAssets(id);
    return {
      id,
      repoId: String(row.repo_id),
      tagName: String(row.tag_name),
      title: String(row.title),
      body: String(row.body),
      draft: Number(row.draft) === 1,
      prerelease: Number(row.prerelease) === 1,
      authorUsername: String(row.author_username),
      assets,
      createdAt: String(row.created_at),
    };
  };

  return Layer.succeed(MultiTenantStore, {
    createOrg: (input) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const org: Organization = {
          id,
          name: input.name,
          displayName: input.displayName ?? input.name,
          description: input.description ?? "",
          createdAt,
        };
        yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "INSERT INTO organizations (id, name, display_name, description, created_at) VALUES (?, ?, ?, ?, ?)",
              )
              .bind(org.id, org.name, org.displayName, org.description, org.createdAt)
              .run(),
          catch: (cause) =>
            isUniqueConstraintError(cause)
              ? new ForgeConflictError({
                  entity: "Organization",
                  message: `Organization "${input.name}" already exists`,
                })
              : new ForgeStorageError({ message: "SQLite createOrg failed", cause }),
        });
        return org;
      }),

    getOrgByName: (name) =>
      Effect.gen(function* () {
        const row = yield* query("getOrgByName", () =>
          db
            .prepare("SELECT * FROM organizations WHERE name = ? COLLATE NOCASE")
            .bind(name)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({ entity: "Organization", key: name });
        }
        return mapOrg(row);
      }),

    listOrgs: () =>
      query("listOrgs", async () => {
        const res = await db.prepare("SELECT * FROM organizations ORDER BY created_at ASC").all();
        return res.results.map(mapOrg);
      }),

    createTeam: (input) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const team: Team = {
          id,
          orgId: input.orgId,
          name: input.name,
          description: input.description ?? "",
          permission: input.permission ?? "read",
          members: [],
          createdAt,
        };
        yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "INSERT INTO teams (id, org_id, name, description, permission, created_at) VALUES (?, ?, ?, ?, ?, ?)",
              )
              .bind(
                team.id,
                team.orgId,
                team.name,
                team.description,
                team.permission,
                team.createdAt,
              )
              .run(),
          catch: (cause) =>
            isUniqueConstraintError(cause)
              ? new ForgeConflictError({
                  entity: "Team",
                  message: `Team "${input.name}" already exists in organization`,
                })
              : new ForgeStorageError({ message: "SQLite createTeam failed", cause }),
        });
        return team;
      }),

    listTeams: (orgId) =>
      query("listTeams", async () => {
        const res = await db
          .prepare("SELECT * FROM teams WHERE org_id = ? ORDER BY created_at ASC")
          .bind(orgId)
          .all();
        return Promise.all(res.results.map(mapTeam));
      }),

    addTeamMember: (orgId, teamName, username) =>
      Effect.gen(function* () {
        const row = yield* query("getTeamForMember", () =>
          db
            .prepare("SELECT * FROM teams WHERE org_id = ? AND name = ? COLLATE NOCASE")
            .bind(orgId, teamName)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({ entity: "Team", key: `${orgId}/${teamName}` });
        }
        const teamId = String(row.id);
        const createdAt = yield* nowIso;
        yield* query("addTeamMember", () =>
          db
            .prepare(
              "INSERT OR IGNORE INTO team_members (team_id, username, created_at) VALUES (?, ?, ?)",
            )
            .bind(teamId, username, createdAt)
            .run(),
        );
        return yield* query("loadUpdatedTeam", () => mapTeam(row));
      }),

    upsertCollaborator: (repoId, username, permission) =>
      Effect.gen(function* () {
        const existingRow = yield* query("getCollaboratorForUpsert", () =>
          db
            .prepare(
              "SELECT * FROM repo_collaborators WHERE repo_id = ? AND username = ? COLLATE NOCASE",
            )
            .bind(repoId, username)
            .first(),
        );
        const existing = existingRow ? mapCollaborator(existingRow) : undefined;
        const id = existing?.id ?? (yield* nextId);
        const createdAt = existing?.createdAt ?? (yield* nowIso);
        const collab: RepoCollaborator = {
          id,
          repoId,
          username: existing?.username ?? username,
          permission,
          createdAt,
        };
        yield* query("upsertCollaborator", () =>
          db
            .prepare(
              `INSERT INTO repo_collaborators (id, repo_id, username, permission, created_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(repo_id, username) DO UPDATE SET permission = excluded.permission`,
            )
            .bind(collab.id, collab.repoId, collab.username, collab.permission, collab.createdAt)
            .run(),
        );
        return collab;
      }),

    listCollaborators: (repoId) =>
      query("listCollaborators", async () => {
        const res = await db
          .prepare("SELECT * FROM repo_collaborators WHERE repo_id = ? ORDER BY created_at ASC")
          .bind(repoId)
          .all();
        return res.results.map(mapCollaborator);
      }),

    createRelease: (input) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const release: Release = {
          id,
          repoId: input.repoId,
          tagName: input.tagName,
          title: input.title,
          body: input.body ?? "",
          draft: input.draft ?? false,
          prerelease: input.prerelease ?? false,
          authorUsername: input.authorUsername,
          assets: [],
          createdAt,
        };
        yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "INSERT INTO releases (id, repo_id, tag_name, title, body, draft, prerelease, author_username, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
              )
              .bind(
                release.id,
                release.repoId,
                release.tagName,
                release.title,
                release.body,
                release.draft ? 1 : 0,
                release.prerelease ? 1 : 0,
                release.authorUsername,
                release.createdAt,
              )
              .run(),
          catch: (cause) =>
            isUniqueConstraintError(cause)
              ? new ForgeConflictError({
                  entity: "Release",
                  message: `Release for tag "${input.tagName}" already exists`,
                })
              : new ForgeStorageError({ message: "SQLite createRelease failed", cause }),
        });
        return release;
      }),

    getRelease: (repoId, releaseId) =>
      Effect.gen(function* () {
        const row = yield* query("getRelease", () =>
          db
            .prepare("SELECT * FROM releases WHERE repo_id = ? AND id = ?")
            .bind(repoId, releaseId)
            .first(),
        );
        if (!row) {
          return yield* new ForgeNotFoundError({
            entity: "Release",
            key: `${repoId}/${releaseId}`,
          });
        }
        return yield* query("mapRelease", () => mapRelease(row));
      }),

    listReleases: (repoId) =>
      query("listReleases", async () => {
        const res = await db
          .prepare("SELECT * FROM releases WHERE repo_id = ? ORDER BY created_at DESC")
          .bind(repoId)
          .all();
        return Promise.all(res.results.map(mapRelease));
      }),

    addReleaseAsset: (repoId, input) =>
      Effect.gen(function* () {
        const relRow = yield* query("checkReleaseForAsset", () =>
          db
            .prepare("SELECT id FROM releases WHERE repo_id = ? AND id = ?")
            .bind(repoId, input.releaseId)
            .first(),
        );
        if (!relRow) {
          return yield* new ForgeNotFoundError({
            entity: "Release",
            key: `${repoId}/${input.releaseId}`,
          });
        }
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const asset: ReleaseAsset = {
          id,
          releaseId: input.releaseId,
          name: input.name,
          contentType: input.contentType,
          size: input.size,
          blobKey: input.blobKey,
          createdAt,
        };
        yield* query("addReleaseAsset", () =>
          db
            .prepare(
              `INSERT INTO release_assets (id, release_id, name, content_type, size, blob_key, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(release_id, name) DO UPDATE SET
                 id = excluded.id,
                 content_type = excluded.content_type,
                 size = excluded.size,
                 blob_key = excluded.blob_key,
                 created_at = excluded.created_at`,
            )
            .bind(
              asset.id,
              asset.releaseId,
              asset.name,
              asset.contentType,
              asset.size,
              asset.blobKey,
              asset.createdAt,
            )
            .run(),
        );
        return asset;
      }),
  });
};

export const makeD1MultiTenantStoreLayer = makeSqliteMultiTenantStoreLayer;
