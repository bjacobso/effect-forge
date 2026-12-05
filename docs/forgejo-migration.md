# Replacing Forgejo in Account Factory with effect-forge

Status: plan, not started. Written 2026-12-04 against account-factory `main` @ `e0a02cc` and effect-forge `main` @ `698f563` (+ responsive PR #3).

## Goal

Account Factory (`../onboarded/account-factory`) runs Forgejo as its repository server: accounts are repos, agent changes are pull requests, CI gates merges. The goal is to run effect-forge in Forgejo's place without losing any behavior the dashboard relies on.

> Decision needed first: account-factory's README principle 4 says "Use a real forge, don't rebuild one." Replacing Forgejo reverses it. Agree that with whoever owns the product before starting.

## Approach

**Phase 1: a Forgejo-compatible API in effect-forge.** Implement exactly the subset of Forgejo's REST API that account-factory calls, with Forgejo's paths, field names and status codes, then point `FORGEJO_INTERNAL_URL` at effect-forge. Account Factory needs no code changes, both servers can run side by side, and `apps/forge/src/forgejo.ts` decodes every response with Schema, so it doubles as a conformance test: a wrong shape fails with the path that broke.

**Phase 2 (optional): native client.** Once Phase 1 works, replace `forgejo.ts` with a client for effect-forge's own API, or call `ForgeService` in-process (both are Effect v4), and drop the compatibility layer.

Put the compatibility routes in their own module (e.g. `packages/http/src/ForgejoCompat.ts`) that maps Forgejo shapes onto `ForgeService`, rather than reshaping the native `/api/v1` routes. Where paths collide with existing native routes, the compat versions win or the native ones move.

## Where account-factory touches Forgejo

| File | What it does |
| --- | --- |
| `apps/forge/src/forgejo.ts` | Every REST call (the contract to match) |
| `apps/forge/src/git.ts` | `git clone`/`push` with `-c http.extraHeader=Authorization: Basic <bot>` |
| `apps/forge/src/live.ts` | Registers a system webhook, verifies and handles deliveries at `POST /hooks/forgejo` |
| `apps/forge/src/users.ts` | Creates people's accounts, grants roles, protects `main` on every start |
| `apps/forge/src/config.ts` | `FORGEJO_INTERNAL_URL`, `FORGEJO_PUBLIC_URL`, `FORGEJO_ADMIN_USER/PASSWORD`, `FORGEJO_BOT_USER/PASSWORD`, `FORGEJO_WEBHOOK_SECRET` |
| `services/forgejo/start.sh`, `start-runner.sh` | Run Forgejo and a host-mode Actions runner |
| `.github/workflows/ci.yml` | Deploys `main` to the AWS box (`/forgejo/instance-id`, SSM document `forgejo-account-factory-deploy`) |

## The API contract

Everything below is under `/api/v1`. "Who" is how `forgejo.ts` authenticates: `admin` or `bot` token, or admin token plus `Sudo: <login>` to act as a person.

### Auth

| Method & path | Who | Notes |
| --- | --- | --- |
| `GET /users/{user}/tokens` | Basic (user's password) | `[{ id, name }]` |
| `DELETE /users/{user}/tokens/{id}` | Basic | |
| `POST /users/{user}/tokens` | Basic | body `{ name, scopes: ["all"] }` → `{ sha1 }` (the token) |

- Requests authenticate with `Authorization: token <sha1>` (also accept Basic).
- `Sudo: <login>` on an admin token makes the request act as that user: permission checks and recorded actor are that user's. Non-admin tokens with `Sudo` must be refused.
- On 401 the client re-mints the token once, so expired/unknown tokens must answer 401.
- Error bodies must be JSON with a `message` field; the dashboard shows it to people (e.g. protection refusals).

### Users and access

| Method & path | Who | Notes |
| --- | --- | --- |
| `GET /users/{login}` | admin | 404 when missing, else `{ login }` |
| `POST /admin/users` | admin | `{ username, full_name, email, password, must_change_password, visibility }` |
| `PATCH /admin/users/{login}` | admin | `{ login_name, source_id, full_name, email }` |
| `PUT /repos/{owner}/{repo}/collaborators/{login}` | admin | `{ permission: "read" \| "write" \| "admin" }` |
| `GET /repos/{owner}/{repo}/collaborators/{login}/permission` | admin | `{ permission }`: `owner`/`admin`/`write`/`read`/`none` |

### Repositories and content

| Method & path | Who | Notes |
| --- | --- | --- |
| `GET /user/repos?limit=50` | admin or Sudo | Repos the user owns **or collaborates on**. Shape is account-factory's `Repo` schema in `packages/forge-api/src/index.ts`; `html_url` uses the public URL |
| `POST /user/repos` | admin | `{ name, description, auto_init: true, default_branch: "main", readme: "Default", private: true }` → `Repo` |
| `POST /repos/{owner}/{repo}/contents` | admin or Sudo | Multi-file commit: `{ branch, message, files: [{ operation: "create", path, content: <base64> }] }`. Author is the acting user. Must obey branch protection, except account-factory relies on the admin committing to unprotected `main` before protection exists |
| `GET /repos/{owner}/{repo}/raw/{path}?ref=` | admin | Raw bytes; 404 when missing (used to probe for files) |
| `GET /repos/{owner}/{repo}/git/trees/{ref}?recursive=true&per_page=1000` | admin | `{ tree: [{ path, type: "blob" \| "tree", size }] }` |
| `GET /repos/{owner}/{repo}/commits?sha=main&limit=10&stat=false&files=false&verification=false` | admin | `[{ sha, html_url, commit: { message, author: { date } }, stats? }]` |
| `GET /repos/{owner}/{repo}/git/commits/{ref}?stat=false&files=false&verification=false` | admin | Resolves a ref to `{ sha }` |

### Pull requests and reviews

| Method & path | Who | Notes |
| --- | --- | --- |
| `POST /repos/{o}/{r}/pulls` | Sudo (the requester) | `{ head, base: "main", title, body }` → `PullRequest` |
| `GET /repos/{o}/{r}/pulls/{n}` | bot/admin | `PullRequestDetail` (below) |
| `GET /repos/{o}/{r}/pulls/{n}/commits?limit=50` | admin | Same shape as commit list, with `stats` |
| `GET /repos/{o}/{r}/pulls/{n}.diff` | admin | Unified diff text. Note the `.diff` suffix on the path |
| `GET /repos/{o}/{r}/pulls/{n}/reviews` | admin | `[{ id, user: { login } \| null, state, body, submitted_at, html_url, official, stale, dismissed }]` |
| `POST /repos/{o}/{r}/pulls/{n}/reviews` | Sudo | `{ event: "APPROVED" \| "REQUEST_CHANGES", body }`; body required for change requests; refuse the author approving their own PR |
| `POST /repos/{o}/{r}/pulls/{n}/merge` | Sudo | `{ Do: "merge" }`; merge commit; **keep** the head branch (agents reuse it) |
| `POST /repos/{o}/{r}/issues/{n}/comments` | bot or Sudo | `{ body }` on a PR |

`PullRequest` = `{ number, html_url, state: "open" | "closed", merged: boolean, head: { ref, sha } }`.
`PullRequestDetail` adds `{ title, mergeable, base: { ref }, merge_base, additions, deletions, changed_files, user: { login } | null, merged_by: { login } | null }`.

effect-forge's `PullRequestSchema` (`packages/core/src/Schema.ts`) uses `state: "open" | "closed" | "merged"` and lacks most of these; map merged → `state: "closed", merged: true` and compute the rest (head sha from the ref, merge base and stats from the git engine, `mergeable` from a trial merge).

Review semantics to implement:
- `official`: the reviewer had write access when reviewing.
- `stale`: a newer commit was pushed after the review.
- `dismissed`: set when protection dismisses stale approvals on push.

### Branch protection

| Method & path | Who | Notes |
| --- | --- | --- |
| `GET /repos/{o}/{r}/branch_protections/{branch}` | admin | 404 when none; else `{ required_approvals, enable_status_check, enable_merge_whitelist, merge_whitelist_usernames, block_on_rejected_reviews }` |
| `POST /repos/{o}/{r}/branch_protections` | admin | Body below |
| `PATCH /repos/{o}/{r}/branch_protections/{branch}` | admin | Partial update, e.g. `{ enable_merge_whitelist, merge_whitelist_usernames }` |

Create body: `{ rule_name: "main", enable_push: false, enable_status_check: true, status_check_contexts: ["ci / *"], required_approvals: 1, block_on_rejected_reviews: true, dismiss_stale_approvals: true, enable_merge_whitelist: true, merge_whitelist_usernames: [...] }`.

Enforcement (applies to everyone, the admin included):
- `enable_push: false`: reject pushes to the branch in `git-receive-pack` **and** commits via the contents API.
- Required status checks: every check matching the glob contexts must be `success` on the head commit before merge.
- `required_approvals`: count each reviewer's latest non-dismissed, official, non-stale approval.
- `block_on_rejected_reviews`: any outstanding change request blocks merge.
- `dismiss_stale_approvals`: a push to the head branch dismisses earlier approvals.
- Merge whitelist: only listed users may merge.
- Authors may not approve their own PR.

effect-forge today stores only `requireApprovals` and `allowForcePush` (`UpsertBranchProtectionInput` in `packages/core/src/Services.ts`) and enforces approvals and change requests at merge (`enforceBranchProtection` in `packages/core/src/ForgeService.ts`).

### Commit status and Actions

| Method & path | Who | Notes |
| --- | --- | --- |
| `GET /repos/{o}/{r}/commits/{sha}/status` | bot/admin | Combined: `{ state, statuses: [{ status, target_url, description }] \| null }`. `state` ∈ `success`/`pending`/`failure`/`error`, or empty when nothing reported. `target_url` is a path; the client prefixes the public URL |
| `GET /repos/{o}/{r}/actions/runs?head_sha=` | admin | `{ workflow_runs: [{ id, workflow_id: "ci.yml", event, duration /* nanoseconds */ }] }` |
| `GET /repos/{o}/{r}/actions/runs/{id}/jobs` | admin | `[{ id, name, status, html_url }]` |
| `GET /repos/{o}/{r}/actions/jobs/{id}/logs` | admin | Plain-text log (client keeps the last 1 MB) |

Status contexts must look like Forgejo's (`<workflow name> / <job name> (<event>)`) so the protection pattern `ci / *` matches. effect-forge currently writes `actions/<name>` (`packages/actions/src/GitTrigger.ts`).

### Webhooks

| Method & path | Who | Notes |
| --- | --- | --- |
| `GET /admin/hooks?limit=50` | admin | `[{ id, config: { url } }]` |
| `POST /admin/hooks` | admin | `{ type: "forgejo", active: true, events: [...], config: { url, content_type: "json", secret, is_system_webhook: "true" } }` |
| `PATCH /admin/hooks/{id}` | admin | Same body |

A system hook covers every repo, including ones created later. Deliveries:
- Headers: `X-Forgejo-Event: <event>`, `X-Forgejo-Signature: <hex HMAC-SHA256 of the raw body>`.
- Events used: `repository`, `push`, `create`, `pull_request`, `pull_request_sync`, `pull_request_comment`, `pull_request_review_approved`, `pull_request_review_rejected`, `pull_request_review_comment`, `issue_comment`, `action_run_success`, `action_run_failure`, `action_run_recover`.
- Payload fields read: `repository.name`, `ref`, `pull_request.head.ref`, `run.repository.name`, `run.event_payload` (the triggering event as a JSON **string**).
- Target is loopback (`http://127.0.0.1:<port>/hooks/forgejo`), so outbound delivery must allow it.

effect-forge has `WebhookDispatcher`, `makeHttpWebhookDispatcherLive` and `signWebhookPayload` in `packages/core/src/Webhooks.ts`, and a per-repo `webhooks` table in D1, but no registration API, no system scope, and its own event names and headers.

### Git over HTTP

- `GET /{owner}/{repo}.git/info/refs`, `POST .../git-upload-pack`, `POST .../git-receive-pack`. Note the `.git` suffix in `gitUrl()`; effect-forge routes are `/:owner/:repo/...`, so accept both.
- Basic auth with the bot's username and password (not a token).
- Private repos: clone requires read access; push requires write and must pass branch protection.
- Pushes must trigger Actions and webhooks (`push`, `pull_request_sync` when the branch has an open PR, plus dismissing stale approvals).

## CI runner requirements

The account workflow (`accountCi` in `forgejo.ts`, at `.forgejo/workflows/ci.yml`):

```yaml
name: ci
on: [pull_request]
jobs:
  validate:
    runs-on: host
    steps:
      - uses: actions/checkout@v4
      - name: account.json, if present, is valid JSON
        run: node -e "..."
      - name: Onboarded package, if present, is built, valid and type-checks
        run: |
          npm ci --ignore-scripts --no-audit --no-fund
          node build.ts --check
          npx onboarded package verify --dir snapshots
          npx tsc
```

What effect-forge needs:
- `runs-on: host` and `ubuntu-latest` both map to the host runner.
- `on: pull_request` runs against the PR head on open and on every push to its branch.
- `actions/checkout@v4` produces a real git checkout of the head commit (today `uses:` only logs, `packages/actions/src/Engine.ts`).
- One working directory per **job**, shared by its steps (today `NodeShellStepRunner` materializes files into a new temp dir per step).
- Network access (npm), Node ≥ 24.13 on PATH, git, python3.
- Job timeout 30 min, runner capacity 2 concurrent jobs.
- Jobs run as the deployment's Linux user (same trust level as today's Forgejo runner).

## Implementation checklist

Rough order. Each item should land with tests in effect-forge.

1. **Conformance harness.** A test (or script) in effect-forge that drives every call in the contract above, ideally by running account-factory's `Forgejo` service against a local effect-forge. Everything below is "make this pass".
2. **Auth.** `token` scheme, token list/delete, `Sudo` for admins, admin user create/update, JSON `message` errors.
3. **Repos & content.** `/user/repos` (owned + collaborator), create with `auto_init`, multi-file contents commit, raw, recursive tree, commit list, ref → commit, collaborator permission.
4. **PR shape.** Map PR state, add head sha, `mergeable`, `merge_base`, stats, author, `merged_by`, `html_url`; PR commits; `.diff`; keep branch on merge.
5. **Reviews.** `official`/`stale`/`dismissed`, `submitted_at`, self-approval refusal, required body on change requests.
6. **Branch protection.** Extend the rule model and store (in-memory, node:sqlite, D1) with the fields above; enforce on push, contents commits and merge; per-branch GET/POST/PATCH.
7. **Commit status & CI API.** Combined status endpoint, Forgejo-style contexts, runs by `head_sha`, jobs per run, per-job logs, duration in ns.
8. **Runner.** Real checkout, per-job workspace, network, timeout, concurrency, `pull_request` semantics.
9. **Webhooks.** System hook registration API, Forgejo event names, headers and payloads, delivery on the events listed, loopback allowed.
10. **Git HTTP.** `.git` suffix, bot Basic auth, read/write checks, protection on receive-pack, push side effects.
11. **Deploy.** A Node service for the AWS box built on `apps/local` (node:sqlite + filesystem) with env-driven admin and bot bootstrap (replacing `services/forgejo/start.sh`), plus the deploy hook in account-factory's CI.
12. **Data migration.** Script that reads every repo from Forgejo and `git push --mirror`s it into effect-forge, recreates collaborators and protection (`Users.sync` already redoes both on start). Decide whether to carry over open PRs, reviews and comments or start fresh with open drafts recreated.
13. **Cutover.** Run both, point a staging `agents` deployment at effect-forge, walk the full flow (create account → draft → CI → review → merge), then switch `FORGEJO_INTERNAL_URL`/`FORGEJO_PUBLIC_URL`. Keep Forgejo read-only for a while as a fallback.

## Open questions

- Carry PR/review history across, or start fresh?
- Phase 2: keep the compat layer long term, or move account-factory to a native client?
- `FORGEJO_PUBLIC_URL` / the dashboard's **Debug → Repository server** link: point it at effect-forge's UI, which then needs sign-in that matches account-factory's users.
- Identity: account-factory plans WorkOS sign-in; does effect-forge need it too, or does everything stay behind the forge's `Sudo`?
