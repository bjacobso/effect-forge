# Account Factory on effect-forge

Status: plan. Rewritten 2026-12-04. Replaces an earlier version of this doc that proposed copying the subset of Forgejo's REST API that Account Factory calls. Don't do that.

## Principle

Support Account Factory's use cases from first principles. Don't copy Forgejo.

Account Factory talks to Forgejo through one file (`apps/forge/src/forgejo.ts` in `../onboarded/account-factory`). It makes about 30 Forgejo calls and then rebuilds domain answers from them, such as "can this person merge?" or "what does this change look like?". It re-implements Forgejo's merge rules client-side (`gateFor`) just to tell people what is missing. That indirection is the cost of building on a general-purpose forge. effect-forge can answer those questions directly.

So:

- Model the domain Account Factory needs: accounts, changes, checks, a merge policy, a gate, events. Use effect-forge's own names. No `Sudo`, `merge_whitelist`, `enable_push`, `official`, `/admin/hooks` or nanosecond durations.
- Expose it as a small typed API: an Effect `HttpApi` with Schemas in a package Account Factory imports. Account Factory already does this for its own dashboard (`@onboarded/forge-api`).
- Change Account Factory's `forgejo.ts` into a thin client of that API. Most of it gets deleted.
- Git over HTTP stays standard. That is the one protocol worth being compatible with, since agents and CI use plain `git`.

## Use cases

What Account Factory does, stated without Forgejo:

1. **Create an account.** A private repo named for the account ID, created by a person. Its first commit holds `account.json`, the CI workflow and the DSL template, authored as that person. People get roles on it, and `main` gets the merge policy.
2. **Agents work on branches.** The agent clones, commits as the bot with a `Requested-by:` trailer, and pushes to `agent/<id>-<task>`.
3. **Propose a change.** Open a change from the agent's branch into `main`, attributed to the person who asked, so they can't approve it themselves. Later turns push more commits, and the forge comments on the change.
4. **Check it.** CI runs the repo's workflow on each new head commit and reports pass or fail per check, with logs.
5. **Decide.** People approve or request changes. An approval counts for the commit it was given on.
6. **Gate and merge.** The forge evaluates the merge policy for a given viewer and says whether they can merge and, if not, why. Merging keeps the branch, because the agent's next turn reuses it.
7. **Read.** Main (profile, files, recent commits). A change (commits, checks, reviews, gate, stats, diff). Files under a path at a commit (the compiled package in `snapshots/`). A job's log.
8. **React.** The dashboard learns when a change, its checks, `main` or the account list changes.
9. **Act as people.** The Account Factory server is trusted to act on behalf of a signed-in person, and the forge records that person as the actor.

## Domain model

All of this lives in `@effect-forge/core`.

**Actor and delegation.** Each request has an actor. A trusted service credential, such as the Account Factory server's, can name the person it acts for (`onBehalfOf: login`). The forge checks the person's role and records the person, plus the service that acted for them. This replaces Forgejo's `Sudo`.

**Roles.** `admin | writer | reader` per repo. Org or team defaults can come later.

**Merge policy, per protected branch.** One record, named for what it means:

```ts
interface MergePolicy {
  branch: string;                          // "main"
  directPush: "nobody" | "writers";        // nobody = changes only
  requiredChecks: ReadonlyArray<string>;   // check-name patterns, e.g. "ci/*"
  requiredApprovals: number;               // from writers, never the author
  changesRequestedBlocks: boolean;
  approvalsResetOnPush: boolean;           // an approval binds to the head it was given on
  mergers: "writers" | "admins" | ReadonlyArray<string>;
}
```

**Gate.** A pure function `evaluateGate(policy, change, checks, reviews, viewer) => Gate`. It is the single source of truth, used both to refuse a merge and to explain it in the UI:

```ts
interface Gate {
  canMerge: boolean;
  canReview: boolean;                // false for the author or a reader, with reason
  approvals: { have: number; need: number };
  checks: { required: ReadonlyArray<string>; passing: boolean; pending: boolean };
  blockers: ReadonlyArray<Blocker>;  // typed: NeedsApproval | ChecksFailing | ChecksPending | ChangesRequested | NotAMerger | Conflicts
}
```

**Change.** A pull request with what its head is, in one shape: `{ number, title, author, state: "open" | "merged" | "closed", head: { branch, sha }, base, mergeBase, stats, mergedBy, mergeable }`.

**Review.** `{ author, verdict: "approve" | "request_changes" | "comment", body, onCommit: sha, at }`. "Stale" is derived (`onCommit !== head.sha`) rather than stored. "Counts" is derived from the reviewer's role at evaluation time.

**Check.** `{ name: "<workflow>/<job>", status, conclusion, startedAt, durationMs, runId, jobId }` per head commit. Commit statuses from outside CI use the same shape.

**Event.** A typed union published on one stream:

```ts
type FactoryEvent =
  | { type: "repo.created"; repo }
  | { type: "branch.updated"; repo; branch; sha }       // includes main
  | { type: "change.updated"; repo; number; reason }    // opened, pushed, reviewed, merged, commented
  | { type: "checks.updated"; repo; sha; conclusion }
```

## API

A small `HttpApi`, for example `@effect-forge/factory-api`, under `/api/factory/v1`:

| Endpoint | Use case |
| --- | --- |
| `POST /repos` with `{ name, description, private, initialCommit: { message, files }, roles, policy }` | 1, in one call and atomic |
| `PUT /repos/:repo/roles/:login`, `PUT /repos/:repo/policy/:branch` | 1, and keeping policy current on start |
| `GET /repos` | Account list for the actor |
| `GET /repos/:repo/branches/:branch` → `{ sha, files, commits, file(path)? }` | 7, Main |
| `GET /repos/:repo/files?ref=&prefix=snapshots/` → `{ sha, files: { path: text } }` | 7, the package at a commit |
| `POST /repos/:repo/changes`, `GET /repos/:repo/changes/:n` → `Change & { commits, checks, reviews, gate }` | 3 and 7: the whole change view in one call |
| `GET /repos/:repo/changes/:n/diff` | 7 |
| `POST /repos/:repo/changes/:n/reviews`, `/comments`, `/merge` | 3, 5, 6. Merge refuses with the gate's blockers |
| `GET /repos/:repo/jobs/:id/log` (plus the existing SSE log stream) | 4 and 7 |
| `GET /events` (SSE), or a signed webhook carrying the same `FactoryEvent` JSON | 8 |
| Git Smart HTTP, standard | 2 |

Auth: bearer tokens for services and people. `onBehalfOf` comes as a header or claim and is only honored for service credentials. Agents push with a bot token scoped to the repo.

Events: Account Factory currently has a webhook handler plus its own SSE stream to the browser. With effect-forge it can either subscribe to `GET /events` server-to-server, or receive webhooks with the same payload. Prefer the SSE subscription: no inbound route, no signature, and resuming from a `Last-Event-ID` gives at-least-once delivery.

## CI

Requirements stay as they were, without Forgejo naming:

- `runs-on: host` (and `ubuntu-latest`) run on the host runner.
- `on: pull_request` runs on the change's head when it opens and on every push.
- `actions/checkout` gives a real checkout of the head commit. Steps in a job share one workspace.
- Network access, Node ≥ 24.13, git, python3. 30-minute job timeout, capacity 2.
- Check names are `<workflow>/<job>`, and `requiredChecks` patterns match those.

## Account Factory changes

- Replace `apps/forge/src/forgejo.ts` with a client of the factory API. `gateFor`, token minting and Sudo handling, run → job fan-out and package-tree walking are all deleted. They become single calls.
- `live.ts`: subscribe to forge events instead of registering a webhook.
- `users.ts`: roles and policy through `PUT .../roles` and `PUT .../policy` on start.
- `git.ts`: unchanged apart from the credential (bot token).
- Workflow file: `.forge/workflows/ci.yml`. effect-forge also reads `.forgejo/workflows`, which helps with migrated repos.
- Config: `FORGE_URL`, `FORGE_SERVICE_TOKEN` and `FORGE_BOT_TOKEN` replace the `FORGEJO_*` variables.

## What to keep from the Phase 10 commit (`9c24357`)

Phase 10 built the earlier version of this plan, a Forgejo-shaped API (`packages/http/src/FactoryApi.ts`). Much of it is worth keeping. The rest should be reshaped.

Keep as is:

- `@effect-forge/sqlite` extraction, Clock/IdGenerator, `GitEventBus`, Schema-decoded request bodies, HttpClient webhooks (Phase 9).
- Runner: real `actions/checkout`, per-job shared workspace, concurrency limit, `pull_request` sync triggers.
- Enforcement behavior: push protection, required checks where a pattern with no matching check blocks, approvals tied to the commit they were given on, self-approval refusal, password hashing.
- Conformance-style tests, retargeted at the new API.

Reshape:

- Core schema fields named after Forgejo (`enablePush`, `enableStatusCheck`, `statusCheckContexts`, `enableMergeWhitelist`, `mergeWhitelistUsernames`, `official`, stored `dismissed`) become the `MergePolicy` and `Review` above.
- Enforcement in `ForgeService` becomes the one `evaluateGate` function, used for both merge refusal and the API's `gate`.
- `FactoryApi.ts` (Sudo, `/admin/hooks`, `branch_protections`, `/user/repos`, `Do: merge`, `.diff`, nanosecond durations) becomes the factory `HttpApi` above.
- Check contexts formatted as `<workflow> / <job> (<event>)` revert to `<workflow>/<job>`.
- Optional store methods (`updateUser?`, `listAllRepos?`, `dismissStaleReviews?`, `authenticateBasic?`, …) become required. Today a backend without one silently skips the behavior: `if (!collab.dismissStaleReviews) return;` means stale approvals are never dismissed there.

## Steps

1. Domain: `MergePolicy`, `Review.onCommit`, `Check`, `FactoryEvent`, `evaluateGate`, with unit tests on the gate.
2. Delegation: service credentials with `onBehalfOf`.
3. Factory `HttpApi` and server implementation. Replace `FactoryApi.ts`.
4. Event stream with resume.
5. Account Factory client (in that repo), behind a flag so Forgejo and effect-forge can run side by side.
6. Deploy effect-forge on the AWS box (`apps/local`: node:sqlite + filesystem, env bootstrap for the service and bot tokens).
7. Migrate repos with `git push --mirror`. Re-apply roles and policy, which `Users.sync` already does on start. Decide whether to carry open changes over or recreate drafts.
8. Cut over a staging `agents` deployment, walk the full flow (create → draft → CI → review → merge), then production. Keep Forgejo read-only for a while.

## Open questions

- Does account-factory's README principle 4 ("Use a real forge, don't rebuild one") get rewritten? This plan replaces it with: a forge built for this domain.
- Carry over PR and review history, or start fresh?
- The dashboard's **Debug → Repository server** link: effect-forge's UI, with sign-in matching Account Factory's users.
- Identity: when Account Factory moves to WorkOS, does effect-forge trust its tokens directly, or keep delegation through the service credential?
