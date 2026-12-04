# effect-forge

First-principles rewrite of [Forgejo](https://forgejo.org/) built end-to-end with **Effect v4** and pluggable service layers for Git, metadata storage, blob/file storage, and HTTP — targeting **Cloudflare Workers + Durable Objects + R2 + D1** (via **Alchemy**) and **Node.js**.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full architectural design and Forgejo parity roadmap.

## Packages

- **`@effect-forge/git`** — Pure-TS Effect-native Git engine: SHA-1 objects (`blob`, `tree`, `commit`, `tag`), packfile v2 reader/writer (with `OFS_DELTA` & `REF_DELTA`), pkt-line framing, Smart HTTP (`info/refs`, `git-upload-pack`, `git-receive-pack`), tree/commit traversal, and pluggable `GitObjectStore` / `GitRefStore` / `GitBackend` layers.
- **`@effect-forge/core`** — Forge domain schemas, typed errors, pluggable service interfaces (`MetadataStore`, `BlobStore`, `AuthService`, `WebhookService`), in-memory layers, and `ForgeService` workflows (users, orgs, repos, branches, tree/blob browsing, issues, pull requests, merges).
- **`@effect-forge/http`** — Effect `HttpRouter` serving both Git Smart HTTP (`/:owner/:repo.git/...`) and Forgejo-compatible REST endpoints (`/api/v1/...`), compiled to a standard Web Fetch handler via `HttpRouter.toWebHandler`.
- **`@effect-forge/cloudflare`** — Cloudflare Workers adapters: `RepoDurableObject` (SQLite refs + object cache), `R2GitObjectStore`, `R2BlobStore`, `D1MetadataStore` (+ SQL schema), and `DurableObjectGitBackend`.
- **`@effect-forge/node`** — Node.js adapters: `NodeFsBlobStore`, `NodeGitCliBackend`, and Node HTTP server runner.
- **`apps/cloudflare`** — Deployable Cloudflare Worker + `RepoDurableObject` wired with `alchemy.run.ts`.

## Development

```bash
pnpm install
pnpm check   # typecheck, lint, format:check, test
pnpm build   # build all packages
```
