/**
 * Alchemy infrastructure definition for deploying effect-forge to Cloudflare:
 *   - Worker:        stateless HTTP + Forgejo REST API + Smart HTTP + UI + Actions + Registry + Federation
 *   - RepoDO:        per-repo SQLite Durable Object for linearizable Git refs
 *   - ForgeObjects:  R2 bucket for immutable Git objects, packs, LFS, packages & releases
 *   - ForgeDB:       D1 database for users, repos, issues, PRs, reviews, orgs, releases, packages & federation
 *
 * Local dev (Miniflare / workerd, no Cloudflare credentials required):
 *   pnpm --filter @effect-forge/cloudflare-app dev
 *
 * Remote deploy:
 *   pnpm --filter @effect-forge/cloudflare-app deploy
 */
import alchemy from "alchemy";
import { D1Database, DurableObjectNamespace, R2Bucket, Worker } from "alchemy/cloudflare";

const stage = process.env.STAGE ?? "dev";

const app = await alchemy("effect-forge", {
  stage,
});

const isLocal = app.local;
if (isLocal) {
  process.env.CLOUDFLARE_API_TOKEN ??= "local-dev-token";
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "local-dev-account";
}

const repoDo = DurableObjectNamespace("repo-do", {
  className: "RepoDurableObject",
  sqlite: true,
});

const actionRunnerDo = DurableObjectNamespace("action-runner-do", {
  className: "ActionRunnerDurableObject",
});

const agentSessionDo = DurableObjectNamespace("agent-session-do", {
  className: "AgentSessionDurableObject",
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
  compatibilityDate: "2025-05-01",
  compatibilityFlags: ["nodejs_compat"],
  bindings: {
    REPO_DO: repoDo,
    ACTION_RUNNER_DO: actionRunnerDo,
    AGENT_SESSION_DO: agentSessionDo,
    FORGE_OBJECTS: forgeObjects,
    FORGE_DB: forgeDb,
  },
  ...(isLocal
    ? {
        dev: {
          port: Number.parseInt(process.env.PORT ?? "8787", 10),
        },
      }
    : {}),
});

console.log(`Deployed effect-forge (${stage}): ${worker.url}`);

await app.finalize();
