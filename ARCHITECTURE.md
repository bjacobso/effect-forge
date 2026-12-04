# effect-forge Architecture

A first-principles rewrite of [Forgejo](https://forgejo.org/) built end-to-end on **Effect v4**, with pluggable service layers for Git storage, metadata databases, blob/file storage, authentication, and webhooks — targeting **Cloudflare Workers + Durable Objects + R2 + D1** (provisioned via **Alchemy**) as well as local **Node.js** and **in-memory** runtimes.

---

## 1. Design Principles

1. **Zero ambient I/O**: Every side effect — Git object I/O, ref CAS updates, SQL queries, blob storage, auth token verification, webhook delivery, and clock/ID generation — is modeled as an Effect `Context.Service` with typed `Data.TaggedError` failures.
2. **Runtime-agnostic core**: `@effect-forge/git`, `@effect-forge/core`, and `@effect-forge/http` use only standard Web APIs (`crypto.subtle`, `CompressionStream`/`DecompressionStream`, `Request`/`Response`) and `effect` v4. They run identically in Cloudflare Workers, Durable Objects, Node.js, and Vitest without native binaries.
3. **Linearizable per-repo Git state**: Git ref updates (`git-receive-pack`, branch creation, PR merges) require atomic Compare-And-Swap (CAS) semantics. On Cloudflare, each repository maps to a dedicated **SQLite Durable Object** (`RepoDurableObject`) that serializes ref updates and indexes pack/loose objects, while large immutable object payloads, packfiles, LFS blobs, and release assets live in **R2**.
4. **Global metadata in SQL (D1 / SQLite / Postgres)**: Cross-repository queries (users, organizations, repository directory, issues, pull requests, comments, tokens, webhooks) live behind `MetadataStore`, backed by **D1** on Cloudflare or SQLite/in-memory locally.
5. **Composable with the `effect-*` suite**: Archive downloads (`/archive/:ref.tar.gz`, `/archive/:ref.zip`) are designed to plug directly into `effect-tar` and `effect-zip`, and text diffs leverage `effect/TextDiff`.

---

## 2. Workspace Topology

```
effect-forge/
├── ARCHITECTURE.md
├── packages/
│   ├── git/          # @effect-forge/git — Pure-TS Effect Git engine + Smart HTTP
│   ├── core/         # @effect-forge/core — Forge domain, schemas, services, in-memory layers
│   ├── http/         # @effect-forge/http — Forgejo-compatible REST API + Git Smart HTTP router
│   ├── cloudflare/   # @effect-forge/cloudflare — DO (SQLite), R2, D1 layers + SQL migrations
│   └── node/         # @effect-forge/node — Node FS, git CLI backend, Node HTTP server adapter
└── apps/
    └── cloudflare/   # Worker + RepoDurableObject + alchemy.run.ts deployment
```

---

## 3. Pluggable Service Layer Architecture

```
┌────────────────────────────────────────────────────────────────────────┐
│                       @effect-forge/http                               │
│  Effect HttpRouter -> Web Fetch Handler (Workers / DO / Node / Test)   │
│   • Git Smart HTTP: /:owner/:repo(.git)/info/refs                      │
│                     /:owner/:repo(.git)/git-upload-pack                │
│                     /:owner/:repo(.git)/git-receive-pack               │
│   • Forgejo REST v1: /api/v1/users, /api/v1/repos, issues, pulls, git  │
└───────────────────────────────┬────────────────────────────────────────┘
                                │ requires
                                ▼
┌────────────────────────────────────────────────────────────────────────┐
│                       @effect-forge/core                               │
│  ForgeService (orchestrates domain workflows across layers)            │
│   • MetadataStore   (Users, Orgs, Repos, Issues, PRs, Comments, Hooks) │
│   • BlobStore       (Release assets, attachments, LFS objects)         │
│   • AuthService     (Bearer / Basic token auth & password hashing)     │
│   • WebhookService  (Signed event delivery)                            │
└───────────────┬───────────────────────────────┬────────────────────────┘
                │                               │
                ▼                               ▼
┌──────────────────────────────┐  ┌──────────────────────────────────────┐
│      @effect-forge/git       │  │       Runtime Layer Adapters         │
│  GitBackend                  │  │                                      │
│   ├── PureTsGitBackend       │  │  @effect-forge/cloudflare            │
│   │    • GitObjectStore      │  │   • D1MetadataStore                  │
│   │    • GitRefStore (CAS)   │  │   • RepoDurableObject (SQLite refs)  │
│   │    • Pack v2 (OFS/REF)   │  │   • R2GitObjectStore / R2BlobStore   │
│   │    • Pkt-line Smart HTTP │  │   • DurableObjectGitBackend          │
│   └── NodeGitCliBackend      │  │                                      │
│        (delegates to `git`)  │  │  @effect-forge/node                  │
│                              │  │   • NodeFsBlobStore                  │
│                              │  │   • NodeGitCliBackend                │
│                              │  │   • NodeHttpServer                   │
└──────────────────────────────┘  └──────────────────────────────────────┘
```

---

## 4. Cloudflare + Alchemy Topology

```
                     ┌───────────────────────────┐
   git clone/push ──▶│   Cloudflare Worker       │◀── REST API / Web UI
                     │   (@effect-forge/http)    │
                     └──┬──────────┬──────────┬──┘
                        │          │          │
          Metadata      │          │ Per-repo │ Large blobs /
          (users, orgs, │          │ Git ops  │ packs / LFS /
          repos, PRs)   │          │          │ releases
                        ▼          ▼          ▼
                  ┌──────────┐ ┌──────────┐ ┌──────────┐
                  │    D1    │ │ Repo DO  │ │    R2    │
                  │ Database │ │ (SQLite) │ │  Bucket  │
                  └──────────┘ └────┬─────┘ └──────────┘
                                    │ reads/writes immutable
                                    │ git objects by OID
                                    └────────────▲
```

### Why Per-Repo Durable Object + R2 + D1?
- **Atomic Ref Updates**: Git's `receive-pack` sends `(oldOid, newOid, refName)` triples. A Durable Object's single-threaded actor model + embedded SQLite gives true linearizable CAS on refs without distributed locks.
- **Content-Addressed Immutability in R2**: Git objects are immutable and keyed by SHA-1 OID (`repos/{repoId}/objects/{oid[0..2]}/{oid[2..]}`). R2 provides cheap, unbounded object storage with zero egress fees; hot small objects (commits/trees) can optionally be cached in the DO's SQLite `git_objects` table.
- **Global Relational Index in D1**: Users, organizations, repo listings, issue/PR search, and access control span repositories and fit D1's relational SQL model cleanly.
- **Alchemy IaC (`apps/cloudflare/alchemy.run.ts`)**: Provisions the Worker, `DurableObjectNamespace("repo-do", { sqlite: true })`, `R2Bucket("forge-objects")`, and `D1Database("forge-db")` in a single TypeScript file with stage isolation.

---

## 5. Forgejo Parity Roadmap

| Phase | Domain | Status |
|-------|--------|--------|
| **Phase 1 (MVP)** | Pure-TS Git engine (objects, pack v2 + deltas, pkt-line, Smart HTTP `clone`/`push`), Core domain (Users, Orgs, Repos, Issues, PRs, Comments, Branches, Tree/Blob browsing, PR Merge), Forgejo-compatible `/api/v1` REST API, In-memory + Cloudflare (DO/R2/D1) + Node layers, Alchemy config | **Implemented in this exploration** |
| **Phase 2** | Git protocol v2 (`ls-refs`, `fetch`), shallow clones, multi-pack indexes, `effect-tar`/`effect-zip` source archives, Git LFS batch API (backed by R2 presigned URLs), SSH transport (via Node/sidecar) | Planned |
| **Phase 3** | Full PR review workflow (line comments, review states, merge strategies: merge/squash/rebase, branch protection rules), Actions/CI runner orchestration (`effect/workflow`), Webhooks with retry queue | Planned |
| **Phase 4** | SSR Web UI (HTML + Datastar/HTMX or React), ActivityPub/ForgeFed federation (Forgejo's signature differentiator!), Package registries (npm, OCI, Cargo) backed by R2 | Planned |
