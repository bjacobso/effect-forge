import type { ForgeStorageError } from "@effect-forge/core";
import { Effect } from "effect";
import type { SqlDatabaseLike } from "./SqlDatabase.js";
import { migrateSqliteActionsSchema } from "./SqliteActionsStore.js";
import { migrateSqliteAgentSchema } from "./SqliteAgentStore.js";
import { migrateSqliteCollabSchema } from "./SqliteCollaborationStore.js";
import { migrateSqliteFactoryEventsSchema } from "./SqliteFactoryEventStore.js";
import { migrateSqliteFactorySchema } from "./SqliteFactoryStore.js";
import { migrateSqliteFederationSchema } from "./SqliteFederationStore.js";
import { migrateSqliteMetadataSchema } from "./SqliteMetadataStore.js";
import { migrateSqliteMultiTenantSchema } from "./SqliteMultiTenantStore.js";
import { migrateSqlitePackageIndexSchema } from "./SqlitePackageIndexStore.js";

export * from "./SqlDatabase.js";
export * from "./SqliteActionsStore.js";
export * from "./SqliteAgentStore.js";
export * from "./SqliteCollaborationStore.js";
export * from "./SqliteFactoryEventStore.js";
export * from "./SqliteFactoryStore.js";
export * from "./SqliteFederationStore.js";
export * from "./SqliteGitRefStore.js";
export * from "./SqliteMetadataStore.js";
export * from "./SqliteMultiTenantStore.js";
export * from "./SqlitePackageIndexStore.js";

export const migrateAllSqliteSchemas = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.asVoid(
    Effect.all([
      migrateSqliteMetadataSchema(db),
      migrateSqliteCollabSchema(db),
      migrateSqliteMultiTenantSchema(db),
      migrateSqlitePackageIndexSchema(db),
      migrateSqliteFederationSchema(db),
      migrateSqliteActionsSchema(db),
      migrateSqliteFactorySchema(db),
      migrateSqliteFactoryEventsSchema(db),
      migrateSqliteAgentSchema(db),
    ]),
  );

export const migrateAllD1Schemas = migrateAllSqliteSchemas;
