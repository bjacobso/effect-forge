/**
 * Alchemy infrastructure definition for deploying effect-forge.dev to Cloudflare:
 *   - Worker:        Unified pitch site + live Git forge + Smart HTTP + UI + Actions + Agents + Registry + Federation
 *   - Assets:        ./public (static screenshots served at /screenshots/*.png)
 *   - RepoDO:        per-repo SQLite Durable Object for linearizable Git refs
 *   - ActionRunnerDO: dedicated Durable Object for asynchronous workflow execution
 *   - AgentSessionDO: actor-per-session Durable Object for Coding Agent sessions
 *   - ForgeObjects:  R2 bucket for immutable Git objects, packs, LFS, packages & releases
 *   - ForgeDB:       D1 database for users, repos, issues, PRs, reviews, actions, agents & federation
 *   - Domains:       effect-forge.dev, www.effect-forge.dev
 *
 * Local dev (Miniflare / workerd, no Cloudflare credentials required):
 *   pnpm --filter @effect-forge/cloudflare-app dev
 *
 * Remote deploy:
 *   pnpm --filter @effect-forge/cloudflare-app deploy
 */
import alchemy from "alchemy";
import { Assets, D1Database, DurableObjectNamespace, R2Bucket, Worker } from "alchemy/cloudflare";

const stage = process.env.STAGE ?? "prod";

const app = await alchemy("effect-forge", {
  stage,
});

const isLocal = app.local;
if (isLocal) {
  process.env.CLOUDFLARE_API_TOKEN ??= "local-dev-token";
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "local-dev-account";
}

const staticAssets = await Assets({
  path: "./public",
});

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
  adopt: true,
});

const forgeDb = await D1Database("forge-db", {
  name: `effect-forge-db-${stage}`,
  adopt: true,
});

export const worker = await Worker("forge-worker", {
  name: stage === "prod" ? "effect-forge" : `effect-forge-${stage}`,
  entrypoint: "./src/worker.ts",
  compatibilityDate: "2025-05-01",
  compatibilityFlags: ["nodejs_compat"],
  adopt: true,
  bindings: {
    ASSETS: staticAssets,
    REPO_DO: repoDo,
    ACTION_RUNNER_DO: actionRunnerDo,
    AGENT_SESSION_DO: agentSessionDo,
    FORGE_OBJECTS: forgeObjects,
    FORGE_DB: forgeDb,
    CLOUDFLARE_AI_MODEL: process.env.CLOUDFLARE_AI_MODEL ?? "anthropic/claude-sonnet-4-5",
    ...(process.env.CLOUDFLARE_ACCOUNT_ID
      ? { CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID }
      : {}),
    ...(process.env.CLOUDFLARE_AI_GATEWAY_ID
      ? { CLOUDFLARE_AI_GATEWAY_ID: process.env.CLOUDFLARE_AI_GATEWAY_ID }
      : {}),
    ...(process.env.CLOUDFLARE_AI_API_TOKEN
      ? { CLOUDFLARE_AI_API_TOKEN: alchemy.secret(process.env.CLOUDFLARE_AI_API_TOKEN) }
      : {}),
  },
  assets: {
    not_found_handling: "none",
  },
  ...(!isLocal
    ? {
        domains: [
          { domainName: "effect-forge.dev", adopt: true },
          { domainName: "www.effect-forge.dev", adopt: true },
        ],
      }
    : {
        dev: {
          port: Number.parseInt(process.env.PORT ?? "8787", 10),
        },
      }),
});

console.log(`Deployed effect-forge (${stage}): ${worker.url}`);

await app.finalize();
