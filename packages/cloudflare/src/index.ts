import type { ForgeStorageError } from "@effect-forge/core";
import { Effect } from "effect";
import type { D1DatabaseLike } from "./Bindings.js";
import { migrateD1ActionsSchema } from "./D1ActionsStore.js";
import { migrateD1CollabSchema } from "./D1CollaborationStore.js";
import { migrateD1FactorySchema } from "./D1FactoryStore.js";
import { migrateD1FederationSchema } from "./D1FederationStore.js";
import { migrateD1Schema } from "./D1MetadataStore.js";
import { migrateD1MultiTenantSchema } from "./D1MultiTenantStore.js";
import { migrateD1PackageIndexSchema } from "./D1PackageIndexStore.js";

export * from "./AsyncActions.js";
export * from "./Bindings.js";
export * from "./D1ActionsStore.js";
export * from "./D1CollaborationStore.js";
export * from "./D1FactoryStore.js";
export * from "./D1FederationStore.js";
export * from "./D1MetadataStore.js";
export * from "./D1MultiTenantStore.js";
export * from "./D1PackageIndexStore.js";
export * from "./R2Storage.js";
export * from "./RepoDurableObject.js";

export const migrateAllD1Schemas = (db: D1DatabaseLike): Effect.Effect<void, ForgeStorageError> =>
  Effect.asVoid(
    Effect.all([
      migrateD1Schema(db),
      migrateD1CollabSchema(db),
      migrateD1MultiTenantSchema(db),
      migrateD1PackageIndexSchema(db),
      migrateD1FederationSchema(db),
      migrateD1ActionsSchema(db),
      migrateD1FactorySchema(db),
    ]),
  );
