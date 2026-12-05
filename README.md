# effect-forge

A **first-principles, Effect-first Git forge** built end-to-end on **Effect v4** (`effect@4.2.0`) with **pluggable backend layers** for Git storage, metadata databases, blob storage, Actions runners, HTTP/UI, and agent workflows — targeting **Cloudflare Workers + Durable Objects + R2 + D1** (via **Alchemy**) and **Node.js**.

Designed for **coding factories** and **programmable Git-backed workflows**: swap in-memory, local `node:sqlite` + filesystem, or Cloudflare D1/R2/Durable Objects layers without changing application code.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full layered architecture and design notes.

## UI Showcase (`effect/ui` + StyleX)

The web UI is server-rendered with **`effect/ui`** and compiled **StyleX** atomic CSS — every page is styled from one token set (obsidian dark + light themes that follow the OS preference, with a persisted toggle), zero runtime Babel/Node deps, 100% Cloudflare Workers safe. Visit **`GET /ui`** on any running instance to inspect the interactive **Design System Zoo**.

### Design System Zoo (`/ui`)

![Design System Zoo](./docs/screenshots/ui-zoo.png)

### Repository Browser (Floating Split-Pane + File Tree)

![Repository Browser](./docs/screenshots/repo-browser.png)

### Pull Request Workspace (Checks, Changed Files & Split / Unified Diffs)

![Pull Request Split Diff](./docs/screenshots/pr-split-diff.png)

### Coding Factory Actions Run (Jobs, Steps & Live SSE Logs)

![Actions Run & Logs](./docs/screenshots/actions-run.png)

### Coding Agent Workspace (Multi-Turn Thread, Live Checks & Split Diff)

![Coding Agent Workspace](./docs/screenshots/agent-workspace.png)

### Light Theme

![Pull Request in light theme](./docs/screenshots/pr-light.png)

## Packages & Apps

- **`@effect-forge/git`** — Pure-TS Effect-native Git engine: SHA-1 objects (`blob`, `tree`, `commit`, `tag`), packfile v2 reader/writer (with `OFS_DELTA` & `REF_DELTA`), pkt-line framing, Smart HTTP v1 & **Protocol v2** (`ls-refs`, `fetch`), tree/commit diffing, pluggable `GitPackCache`, and `GitObjectStore` / `GitRefStore` / `GitBackend` layers.
- **`@effect-forge/core`** — Forge domain schemas, typed errors, pluggable stores (`MetadataStore`, `CollaborationStore`, `MultiTenantStore`, `CommitStatusStore`, `BlobStore`, `AuthService`, `WebhookDispatcher`, `GitEventDispatcher`), `LfsService`, `tar.gz`/`zip` archive builders, RBAC (`checkRepoAccess`), and `ForgeService` workflows (including 1-call `provisionRepo`).
- **`@effect-forge/actions`** — Pure-TS `.forge/workflows/*.yml` parser, durable workflow engine on `effect/workflow`, pluggable `ActionsStore`, in-isolate `makeEffectStepRunnerLayer` (with built-in `effect/validate-json`), remote `makeHttpSandboxStepRunnerLayer`, Git -> Workflow -> Commit Status auto-trigger loop, and live SSE log streaming (`/logs/stream`).
- **`@effect-forge/agents`** — Pluggable Coding Agent workspace runtime: `AgentService`, `AgentStore`, `makeEffectAiAgentRunnerLayer` (Effect 4.2 `effect/ai` `LanguageModel` + `Toolkit`), `makeHttpAgentRunnerLayer`, and `makeScriptedAgentRunnerLayer` for multi-turn branch-isolated agent sessions.
- **`@effect-forge/factory-api`** — Typed Effect `HttpApi` (`/api/factory/v1`) for coding factories & agents: atomic repo creation, roles, `MergePolicy` / `evaluateGate`, single-call change workspace, Coding Agent session routes, `X-Forge-On-Behalf-Of` service delegation, and resumable `Last-Event-ID` SSE streams.
- **`@effect-forge/sqlite`** — Runtime-agnostic SQLite/D1 persistence layers (metadata, collaboration, multi-tenant, package index, federation, actions, secrets/environments/audit, factory events, agent sessions, and Git refs) shared by Node `node:sqlite` and Cloudflare D1.
- **`@effect-forge/ui`** — Server-rendered **`effect/ui` + StyleX** web UI (`ForgeUiRoutesLive`): Explore, Split-Pane Repo & Blob Viewer, In-Browser File Editor, Commits & Commit Statuses, Issues, Split-Diff Pull Requests, Actions & DAG/SSE Log Viewer, HMAC cookie sessions, and `/ui` Design System Zoo.
- **`@effect-forge/http`** — Effect `HttpRouter` serving Git Smart HTTP (v1 & v2), Git LFS Batch API, and `/api/v1` REST endpoints (repos, `provision`, diffs, archives, issues, PRs, reviews, branch protections, orgs, teams, collaborators, releases, commit statuses, tokens) with pluggable `AuthPolicy`.
- **`@effect-forge/registry`** — npm package registry (`/api/packages/:owner/npm/...`) and OCI Distribution v2 container registry (`/v2/...`) backed by `BlobStore` + pluggable `PackageIndexStore`.
- **`@effect-forge/federation`** — Web Crypto HTTP Signatures (RSA-SHA256 & HMAC-SHA256) and ActivityPub / ForgeFed (`/.well-known/webfinger`, Person/Repo actors, Inbox, Outbox) backed by `FederationStore`.
- **`@effect-forge/mcp`** — Coding Factory Agent SDK (`ForgeClient`) and JSON-RPC 2.0 **MCP Server** (HTTP `POST /mcp` + stdio) exposing 11 tools (`forge_provision_repo`, `forge_commit_files`, `forge_list_action_runs`, `forge_get_action_logs`, `forge_list_commit_statuses`, `forge_create_pr`, `forge_merge_pr`, etc.).
- **`@effect-forge/cloudflare`** — Cloudflare Workers adapters: `RepoDurableObject` (SQLite refs), `ActionRunnerDurableObject`, Cloudflare Queue async action dispatcher/consumer, `R2GitObjectStore`, `R2BlobStore`, and D1 persistence layers (`D1MetadataStore`, `D1CollaborationStore`, `D1MultiTenantStore`, `D1PackageIndexStore`, `D1FederationStore`, `D1ActionsStore`, `D1CommitStatusStore`, `migrateAllD1Schemas`).
- **`@effect-forge/node`** — Node.js adapters: `node:sqlite` D1/SqlStorage adapters, `NodeFsGitObjectStore`, `NodeFsBlobStore`, `NodeShellStepRunner`, `NodeGitCliBackend`, and Node HTTP server runner.
- **`apps/local`** — Turnkey persistent local dev server (`FORGE_DATA_DIR=.effect-forge`) running the full suite (UI, REST, Smart HTTP, Actions, Registry, Federation) on `http://127.0.0.1:3000`.
- **`apps/cloudflare`** — Full-stack Cloudflare Worker + `RepoDurableObject` + `ActionRunnerDurableObject` + D1 + R2 wired with `alchemy.run.ts` (supports local `alchemy dev` in Miniflare/`workerd` with zero remote credentials).

## Quickstart

```bash
# Install dependencies & build all packages
pnpm install
pnpm build

# Run full verification (typecheck, lint, format:check, unit/E2E tests)
pnpm check

# Run Playwright visual E2E tests (generates screenshots in e2e/screenshots/)
pnpm test:e2e

# Start the persistent local dev server (Web UI + /ui Zoo + Smart HTTP)
pnpm --filter @effect-forge/local-app dev

# Or run the Cloudflare Worker locally in Miniflare / workerd via Alchemy
pnpm --filter @effect-forge/cloudflare-app dev
```
