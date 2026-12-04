/**
 * Alchemy infrastructure definition for deploying effect-forge to Cloudflare:
 *   - Worker:        stateless HTTP + Forgejo REST API + Smart HTTP router
 *   - RepoDO:        per-repo SQLite Durable Object for linearizable Git refs
 *   - ForgeObjects:  R2 bucket for immutable Git objects, packs, LFS & releases
 *   - ForgeDB:       D1 database for users, repos, issues, PRs, tokens & hooks
 *
 * Run with:
 *   pnpm --filter @effect-forge/cloudflare-app deploy
 */
import alchemy from "alchemy";
import { D1Database, DurableObjectNamespace, R2Bucket, Worker } from "alchemy/cloudflare";

const stage = process.env.STAGE ?? "dev";

const app = await alchemy("effect-forge", {
  stage,
});

const repoDo = DurableObjectNamespace("repo-do", {
  className: "RepoDurableObject",
  sqlite: true,
});

const forgeObjects = await R2Bucket("forge-objects", {
  name: `effect-forge-objects-${stage}`,
});

const forgeDb = await D1Database("forge-db", {
  name: `effect-forge-db-${stage}`,
});

export const worker = await Worker("forge-worker", {
  name: stage === "prod" ? "effect-forge" : `effect-forge-${stage}`,
  entrypoint: "./src/worker.ts",
  bindings: {
    REPO_DO: repoDo,
    FORGE_OBJECTS: forgeObjects,
    FORGE_DB: forgeDb,
  },
});

console.log(`Deployed effect-forge (${stage}): ${worker.url}`);

await app.finalize();
