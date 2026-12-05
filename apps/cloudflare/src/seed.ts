import { ActionsService, makeActionsGitEventDispatcher } from "@effect-forge/actions";
import { AgentStore } from "@effect-forge/agents";
import { ForgeService, nowUnixSeconds } from "@effect-forge/core";
import { GitBackend } from "@effect-forge/git";
import { Effect } from "effect";

const DEMO_WORKFLOW_YAML = `name: Validate Repo
on: [push, pull_request]
jobs:
  check:
    runs-on: cloudflare-worker
    steps:
      - name: Validate JSON files
        uses: effect/validate-json
`;

const DEMO_README = [
  "# effect-forge (Live Demo)",
  "",
  "This repository is hosted live on **[effect-forge.dev](https://effect-forge.dev)** — backed by **Cloudflare Workers**, **D1**, **R2**, and **SQLite Durable Objects**.",
  "",
  "## Clone over Smart HTTP",
  "",
  "```bash",
  "git clone https://effect-forge.dev/demo/effect-forge.git",
  "```",
  "",
  "## What is running here",
  "",
  "- Pure-TypeScript Git storage (objects in R2, linearizable refs in a SQLite Durable Object)",
  "- Pull requests with side-by-side split diffs, reviews, and commit checks",
  "- In-isolate Effect Actions workflows (`.forge/workflows/validate.yml`)",
  "- Coding Agent sessions backed by D1 + Durable Objects",
  "",
].join("\n");

const DEMO_PACKAGE_JSON = JSON.stringify(
  {
    name: "@demo/effect-forge",
    version: "0.1.0",
    type: "module",
    dependencies: {
      effect: "^4.2.0",
    },
  },
  null,
  2,
);

const INITIAL_INDEX_TS = [
  'import { Effect } from "effect";',
  "",
  'export const main = Effect.succeed("Hello from effect-forge.dev on Cloudflare Workers!");',
  "",
].join("\n");

const UPDATED_INDEX_TS = [
  'import { Effect } from "effect";',
  'import { describeFactory } from "./factory.js";',
  "",
  "export const main = describeFactory({",
  '  runtime: "cloudflare-workers",',
  '  storage: "d1+r2+sqlite-do",',
  "});",
  "",
  "export { describeFactory };",
  "",
].join("\n");

const FACTORY_TS = [
  'import { Effect } from "effect";',
  "",
  "export interface FactoryConfig {",
  "  readonly runtime: string;",
  "  readonly storage: string;",
  "}",
  "",
  "export const describeFactory = (config: FactoryConfig): Effect.Effect<string> =>",
  "  Effect.succeed(`effect-forge running on ${config.runtime} (${config.storage})`);",
  "",
].join("\n");

const DEMO_AGENT_PROMPT =
  "Add a typed `FactoryConfig` helper module in `src/factory.ts`, wire it into `src/index.ts`, and open a PR for review.";

const DEMO_AGENT_RESPONSE_MD = [
  "## Added `FactoryConfig` helper module",
  "",
  "Implemented a typed runtime descriptor and wired it into the entrypoint on branch `feat/live-factory-demo`:",
  "",
  "- **`src/factory.ts`**: Exported `FactoryConfig` and `describeFactory(config)` returning a typed `Effect.Effect<string>`.",
  '- **`src/index.ts`**: Replaced the static greeting with `describeFactory({ runtime: "cloudflare-workers", storage: "d1+r2+sqlite-do" })` and re-exported `describeFactory`.',
  "",
  "```ts",
  'import { Effect } from "effect";',
  "",
  "export interface FactoryConfig {",
  "  readonly runtime: string;",
  "  readonly storage: string;",
  "}",
  "",
  "export const describeFactory = (config: FactoryConfig): Effect.Effect<string> =>",
  "  Effect.succeed(`effect-forge running on ${config.runtime} (${config.storage})`);",
  "```",
  "",
  "PR **#1** is open against `main` with `validate/check` passing and review approval from `@reviewer`.",
].join("\n");

const ensureDemoAgentSession = (repoId: string, headOid: string | null) =>
  Effect.gen(function* () {
    const agentStore = yield* AgentStore;
    const existingSessions = yield* agentStore
      .listSessions(repoId)
      .pipe(Effect.orElseSucceed(() => []));

    if (existingSessions.some((s) => s.branch === "feat/live-factory-demo")) {
      return;
    }

    const session = yield* agentStore.createSession({
      repoId,
      owner: "demo",
      repo: "effect-forge",
      branch: "feat/live-factory-demo",
      baseBranch: "main",
      title: "Add typed FactoryConfig helper module",
      status: "completed",
      runner: "effect-ai",
      model: "anthropic/claude-sonnet-4",
      changeNumber: 1,
      headSha: headOid,
      createdBy: "demo",
    });

    yield* agentStore.appendEvent(session.id, "user_message", {
      actor: "demo",
      content: DEMO_AGENT_PROMPT,
    });
    yield* agentStore.appendEvent(session.id, "tool_call", {
      tool: "read_file",
      args: { path: "src/index.ts" },
    });
    yield* agentStore.appendEvent(session.id, "tool_result", {
      tool: "read_file",
      path: "src/index.ts",
      found: true,
      content: INITIAL_INDEX_TS,
    });
    yield* agentStore.appendEvent(session.id, "tool_call", {
      tool: "write_file",
      args: { path: "src/factory.ts" },
    });
    yield* agentStore.appendEvent(session.id, "tool_result", {
      tool: "write_file",
      path: "src/factory.ts",
      ok: true,
      bytes: FACTORY_TS.length,
    });
    yield* agentStore.appendEvent(session.id, "tool_call", {
      tool: "write_file",
      args: { path: "src/index.ts" },
    });
    yield* agentStore.appendEvent(session.id, "tool_result", {
      tool: "write_file",
      path: "src/index.ts",
      ok: true,
      bytes: UPDATED_INDEX_TS.length,
    });
    yield* agentStore.appendEvent(session.id, "commit_created", {
      sha: headOid ?? "",
      branch: "feat/live-factory-demo",
      message: "feat: add typed FactoryConfig helper module",
      files: ["src/factory.ts", "src/index.ts"],
    });
    yield* agentStore.appendEvent(session.id, "change_opened", {
      number: 1,
      title: "Add typed FactoryConfig helper module",
    });
    yield* agentStore.appendEvent(session.id, "assistant_message", {
      content: DEMO_AGENT_RESPONSE_MD,
    });
  }).pipe(Effect.ignore);

/**
 * Idempotently seeds the live `demo/effect-forge` repository on first boot:
 *   - Users `demo` and `reviewer`
 *   - Public repo `demo/effect-forge` with README, package.json, src/index.ts, and Actions workflow
 *   - Feature branch `feat/live-factory-demo` + PR #1 with green `validate/check` status & review
 *   - `sandbox` and `production` deployment environments
 *   - Real completed Actions workflow run + rich Coding Agent session linked to PR #1
 */
export const seedDemoForge = Effect.gen(function* () {
  const forge = yield* ForgeService;
  const git = yield* GitBackend;
  const actions = yield* ActionsService;

  const existing = yield* forge.getRepo("demo", "effect-forge").pipe(Effect.result);
  if (existing._tag === "Success") {
    const refs = yield* git
      .listRefs(existing.success.id)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ name: string; oid: string }>));
    const headOid = refs.find((r) => r.name === "refs/heads/feat/live-factory-demo")?.oid ?? null;
    yield* ensureDemoAgentSession(existing.success.id, headOid);
    return;
  }

  const nowSec = yield* nowUnixSeconds;
  const demoAuthor = {
    name: "Effect Forge Demo",
    email: "demo@effect-forge.dev",
    timestamp: nowSec,
    timezone: "+0000",
  };

  yield* forge
    .createUser({
      username: "demo",
      email: "demo@effect-forge.dev",
      displayName: "Effect Forge Demo",
      isAdmin: true,
    })
    .pipe(Effect.ignore);

  yield* forge
    .createUser({
      username: "reviewer",
      email: "reviewer@effect-forge.dev",
      displayName: "Code Reviewer",
      isAdmin: false,
    })
    .pipe(Effect.ignore);

  const provisioned = yield* forge
    .provisionRepo({
      owner: "demo",
      name: "effect-forge",
      description:
        "Live effect-forge demo repository running on Cloudflare Workers, D1, R2, and SQLite Durable Objects.",
      defaultBranch: "main",
      author: demoAuthor,
      commitMessage: "Initial commit: README, Effect program, and Actions workflow",
      files: {
        "README.md": DEMO_README,
        "package.json": DEMO_PACKAGE_JSON,
        "src/index.ts": INITIAL_INDEX_TS,
        ".forge/workflows/validate.yml": DEMO_WORKFLOW_YAML,
      },
    })
    .pipe(Effect.result);

  if (provisioned._tag !== "Success") {
    // Another isolate may have raced to seed first
    return;
  }

  const { repo, commitOid: mainOid } = provisioned.success;

  const headOid = yield* git.createCommit(repo.id, {
    ref: "refs/heads/feat/live-factory-demo",
    parents: [mainOid],
    author: { ...demoAuthor, timestamp: nowSec + 10 },
    message: "feat: add typed FactoryConfig helper module",
    files: {
      "README.md": DEMO_README,
      "package.json": DEMO_PACKAGE_JSON,
      "src/index.ts": UPDATED_INDEX_TS,
      "src/factory.ts": FACTORY_TS,
      ".forge/workflows/validate.yml": DEMO_WORKFLOW_YAML,
    },
  });

  const pr = yield* forge
    .createPullRequest("demo", "effect-forge", {
      title: "Add typed FactoryConfig helper module",
      body: "Introduces `src/factory.ts` and updates `src/index.ts` to compose a typed Cloudflare Workers runtime descriptor.",
      authorUsername: "demo",
      headRef: "feat/live-factory-demo",
      baseRef: "main",
    })
    .pipe(Effect.result);

  yield* forge
    .setCommitStatus("demo", "effect-forge", headOid, {
      context: "validate/check",
      state: "success",
      description: "All JSON and Effect schema checks passed",
    })
    .pipe(Effect.ignore);

  if (pr._tag === "Success") {
    yield* forge
      .addPullRequestReview("demo", "effect-forge", pr.success.number, {
        authorUsername: "reviewer",
        state: "approved",
        body: "Clean Effect v4 composition! Split diff looks sharp and `validate/check` is green.",
      })
      .pipe(Effect.ignore);
  }

  yield* forge
    .upsertEnvironment("demo", "effect-forge", {
      name: "sandbox",
      requireApproval: false,
    })
    .pipe(Effect.ignore);

  yield* forge
    .upsertEnvironment("demo", "effect-forge", {
      name: "production",
      requireApproval: true,
      reviewers: ["reviewer"],
    })
    .pipe(Effect.ignore);

  // Execute the in-isolate Actions workflow once so /demo/effect-forge/actions has a real run
  const dispatcher = makeActionsGitEventDispatcher(actions, forge);
  yield* dispatcher
    .emit({
      _tag: "Push",
      repoId: repo.id,
      owner: "demo",
      name: "effect-forge",
      ref: "refs/heads/feat/live-factory-demo",
      commitOid: headOid,
    })
    .pipe(Effect.ignore);

  // Seed a rich Coding Agent session linked to PR #1 & feat/live-factory-demo
  yield* ensureDemoAgentSession(repo.id, headOid);
});
