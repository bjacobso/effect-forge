import { ActionsService, type ActionsServiceShape } from "@effect-forge/actions";
import { type AgentError, AgentService } from "@effect-forge/agents";
import {
  type Actor,
  AuthService,
  type AuthServiceShape,
  type Check,
  commitStatusToCheck,
  type ForgeError,
  ForgeService,
  type ForgeServiceShape,
  factoryRoleToPermission,
  formatGateBlocker,
  MetadataStore,
  nowUnixSeconds,
  type PullRequest,
  pullRequestReviewToFactoryReview,
  type Repository,
  resolveDelegatedActor,
} from "@effect-forge/core";
import { diffTrees, GitBackend, type GitBackendShape, type GitCommit } from "@effect-forge/git";
import { Effect, Option } from "effect";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import {
  type BranchCommit,
  type ChangeDiff,
  type ChangeSummary,
  type FactoryApiError,
  FactoryHttpApi,
  type FactoryRepo,
} from "./Api.js";

const textDecoder = new TextDecoder("utf-8");

const mapForgeError = (err: ForgeError): FactoryApiError => {
  const message =
    "message" in err && typeof err.message === "string" ? err.message : JSON.stringify(err);
  switch (err._tag) {
    case "ForgeValidationError":
    case "GitProtocolError":
      return { _tag: "FactoryBadRequestError", message };
    case "ForgeUnauthorizedError":
      return { _tag: "FactoryUnauthorizedError", message };
    case "ForgeForbiddenError":
      return { _tag: "FactoryForbiddenError", message };
    case "ForgeNotFoundError":
    case "GitObjectNotFoundError":
    case "GitRefNotFoundError":
      return { _tag: "FactoryNotFoundError", message };
    case "ForgeConflictError":
    case "GitRefConflictError":
      return { _tag: "FactoryConflictError", message };
    default:
      return { _tag: "FactoryInternalError", message };
  }
};

const mapAgentOrForgeError = (err: AgentError | ForgeError): FactoryApiError => {
  switch (err._tag) {
    case "AgentNotFoundError":
      return { _tag: "FactoryNotFoundError", message: `${err.entity} not found: ${err.key}` };
    case "AgentValidationError":
      return { _tag: "FactoryBadRequestError", message: err.message };
    case "AgentStorageError":
    case "AgentRunnerError":
      return { _tag: "FactoryInternalError", message: err.message };
    default:
      return mapForgeError(err);
  }
};

const toFactoryRepo = (repo: Repository): FactoryRepo => ({
  id: repo.id,
  owner: repo.owner,
  name: repo.name,
  description: repo.description,
  defaultBranch: repo.defaultBranch,
  isPrivate: repo.isPrivate,
  createdAt: repo.createdAt,
});

const toBranchCommit = (commit: GitCommit): BranchCommit => ({
  oid: commit.oid,
  message: commit.message,
  author: {
    name: commit.author.name,
    email: commit.author.email,
    timestamp: commit.author.timestamp,
    timezone: commit.author.timezone,
  },
  parents: [...commit.parents],
});

const resolveRequestActor = (
  req: HttpServerRequest.HttpServerRequest,
  auth: AuthServiceShape | undefined,
): Effect.Effect<Actor, FactoryApiError> =>
  Effect.gen(function* () {
    const authHeader = req.headers["authorization"];
    const onBehalfOf = req.headers["x-forge-on-behalf-of"]?.trim() || undefined;

    if (!auth) {
      return {
        login: onBehalfOf ?? "system",
        isAdmin: onBehalfOf === undefined,
        isService: onBehalfOf === undefined,
      };
    }

    if (!authHeader) {
      return yield* Effect.fail<FactoryApiError>({
        _tag: "FactoryUnauthorizedError",
        message: "Missing Authorization header",
      });
    }

    const caller = yield* auth
      .authenticateActor(authHeader)
      .pipe(Effect.mapError((err) => mapForgeError(err)));

    return yield* resolveDelegatedActor(caller, onBehalfOf).pipe(
      Effect.mapError((err) => mapForgeError(err)),
    );
  });

const collectFilesRecursive = (
  forge: ForgeServiceShape,
  owner: string,
  repo: string,
  ref: string,
  prefix = "",
): Effect.Effect<Record<string, string>, ForgeError> =>
  Effect.gen(function* () {
    const normalizedPrefix = prefix.replace(/^\/+/, "");
    const files: Record<string, string> = {};

    const walk = (subpath: string): Effect.Effect<void, ForgeError> =>
      Effect.gen(function* () {
        const entries = yield* forge.listTree(owner, repo, ref, subpath || undefined);
        for (const entry of entries) {
          const fullPath = subpath ? `${subpath}/${entry.name}` : entry.name;
          if (entry.mode === "040000") {
            yield* walk(fullPath);
          } else if (!normalizedPrefix || fullPath.startsWith(normalizedPrefix)) {
            const bytes = yield* forge.readFile(owner, repo, ref, fullPath);
            files[fullPath] = textDecoder.decode(bytes);
          }
        }
      });

    yield* walk("");
    return files;
  });

const computeDiffStats = (
  diff: ChangeDiff,
): { readonly additions: number; readonly deletions: number; readonly changedFiles: number } => {
  let additions = 0;
  let deletions = 0;
  for (const file of diff.files) {
    for (const line of file.unifiedDiff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions++;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    }
  }
  return { additions, deletions, changedFiles: diff.files.length };
};

const computeChangeDiff = (
  repo: Repository,
  baseRef: string,
  headRef: string,
  git: GitBackendShape | undefined,
): Effect.Effect<ChangeDiff> => {
  if (!git) {
    return Effect.succeed({ unifiedDiff: "", files: [] });
  }
  return diffTrees(repo.id, baseRef, headRef).pipe(
    Effect.provideService(GitBackend, git),
    Effect.map((fileDiffs) => ({
      unifiedDiff: fileDiffs.map((f) => f.unifiedDiff).join("\n"),
      files: fileDiffs.map((f) => ({
        path: f.path,
        status: f.status,
        unifiedDiff: f.unifiedDiff,
      })),
    })),
    Effect.catch(() => Effect.succeed({ unifiedDiff: "", files: [] })),
  );
};

const resolveHeadSha = (
  forge: ForgeServiceShape,
  owner: string,
  repoName: string,
  ref: string,
): Effect.Effect<string> =>
  forge.listCommits(owner, repoName, ref, 1).pipe(
    Effect.map((commits) => commits[0]?.oid ?? ""),
    Effect.catch(() => Effect.succeed("")),
  );

const buildChangeSummary = (
  forge: ForgeServiceShape,
  repo: Repository,
  pr: PullRequest,
  git: GitBackendShape | undefined,
): Effect.Effect<ChangeSummary> =>
  Effect.gen(function* () {
    const headSha = yield* resolveHeadSha(forge, repo.owner, repo.name, pr.headRef);
    const baseSha = yield* resolveHeadSha(forge, repo.owner, repo.name, pr.baseRef);
    const diff = yield* computeChangeDiff(repo, pr.baseRef, pr.headRef, git);
    const stats = computeDiffStats(diff);
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      author: pr.authorUsername,
      state: pr.state,
      head: { branch: pr.headRef, sha: headSha || pr.mergeCommitOid || "" },
      base: pr.baseRef,
      mergeBase: baseSha || null,
      stats,
      mergedBy: pr.state === "merged" ? pr.authorUsername : null,
      mergeable: pr.state === "open",
      createdAt: pr.createdAt,
      updatedAt: pr.updatedAt,
    };
  });

const buildChecksForSha = (
  forge: ForgeServiceShape,
  actions: ActionsServiceShape | undefined,
  owner: string,
  repo: string,
  sha: string,
): Effect.Effect<ReadonlyArray<Check>, ForgeError> =>
  Effect.gen(function* () {
    const statuses = sha ? yield* forge.listCommitStatuses(owner, repo, sha) : [];
    const byName = new Map<string, Check>();
    for (const st of statuses) {
      byName.set(st.context, commitStatusToCheck(st));
    }

    if (actions && sha) {
      const runs = yield* actions
        .listRunsByHeadSha(owner, repo, sha)
        .pipe(Effect.catch(() => Effect.succeed([])));
      for (const run of runs) {
        for (const job of run.jobs) {
          const name = `${run.workflowName}/${job.name}`;
          const status =
            job.status === "queued" ? "queued" : job.status === "running" ? "running" : "completed";
          const conclusion =
            job.status === "success" ? "success" : job.status === "failure" ? "failure" : null;
          const durationMs =
            job.startedAt && job.completedAt
              ? Math.max(0, Date.parse(job.completedAt) - Date.parse(job.startedAt))
              : null;
          byName.set(name, {
            name,
            status,
            conclusion,
            startedAt: job.startedAt ?? run.startedAt ?? null,
            durationMs,
            runId: run.id,
            jobId: job.id ?? null,
          });
        }
      }
    }

    return Array.from(byName.values());
  });

export const FactoryApiHandlersLive = HttpApiBuilder.group(FactoryHttpApi, "factory", (handlers) =>
  Effect.gen(function* () {
    const forge = yield* ForgeService;
    const maybeAuth = yield* Effect.serviceOption(AuthService);
    const auth = Option.isSome(maybeAuth) ? maybeAuth.value : undefined;
    const maybeActions = yield* Effect.serviceOption(ActionsService);
    const actions = Option.isSome(maybeActions) ? maybeActions.value : undefined;
    const maybeAgents = yield* Effect.serviceOption(AgentService);
    const agents = Option.isSome(maybeAgents) ? maybeAgents.value : undefined;
    const maybeGit = yield* Effect.serviceOption(GitBackend);
    const git = Option.isSome(maybeGit) ? maybeGit.value : undefined;
    const maybeMetadata = yield* Effect.serviceOption(MetadataStore);
    const metadata = Option.isSome(maybeMetadata) ? maybeMetadata.value : undefined;

    const requireAccess = (
      owner: string,
      repo: string,
      actor: Actor,
      level: "read" | "write" | "admin",
    ): Effect.Effect<void, FactoryApiError> =>
      Effect.gen(function* () {
        if (actor.isAdmin) return;
        const allowed = yield* forge
          .checkRepoAccess(owner, repo, actor.login, level)
          .pipe(Effect.mapError(mapForgeError));
        if (!allowed) {
          return yield* Effect.fail<FactoryApiError>({
            _tag: "FactoryForbiddenError",
            message: `User '${actor.login}' lacks ${level} access to ${owner}/${repo}`,
          });
        }
      });

    return handlers
      .handle("createRepo", ({ payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          const owner = payload.owner ?? actor.login;
          const nowSec = yield* nowUnixSeconds;

          let repo: Repository;
          let commitOid: string | null = null;

          if (payload.initialCommit) {
            const provisioned = yield* forge
              .provisionRepo({
                owner,
                name: payload.name,
                ...(payload.description !== undefined ? { description: payload.description } : {}),
                ...(payload.defaultBranch !== undefined
                  ? { defaultBranch: payload.defaultBranch }
                  : {}),
                ...(payload.private !== undefined ? { isPrivate: payload.private } : {}),
                files: payload.initialCommit.files,
                commitMessage: payload.initialCommit.message,
                author: {
                  name: actor.login,
                  email: `${actor.login}@effect-forge.local`,
                  timestamp: nowSec,
                  timezone: "+0000",
                },
              })
              .pipe(Effect.mapError(mapForgeError));
            repo = provisioned.repo;
            commitOid = provisioned.commitOid;
          } else {
            repo = yield* forge
              .createRepo({
                owner,
                name: payload.name,
                ...(payload.description !== undefined ? { description: payload.description } : {}),
                ...(payload.defaultBranch !== undefined
                  ? { defaultBranch: payload.defaultBranch }
                  : {}),
                ...(payload.private !== undefined ? { isPrivate: payload.private } : {}),
                autoInit: true,
              })
              .pipe(Effect.mapError(mapForgeError));
          }

          if (payload.roles) {
            for (const [login, role] of Object.entries(payload.roles)) {
              yield* forge
                .addCollaborator(owner, repo.name, login, factoryRoleToPermission(role))
                .pipe(Effect.mapError(mapForgeError));
            }
          }

          if (payload.policy) {
            yield* forge
              .setMergePolicy(owner, repo.name, payload.policy)
              .pipe(Effect.mapError(mapForgeError));
          }

          return { repo: toFactoryRepo(repo), commitOid };
        }),
      )
      .handle("setRole", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "admin");
          yield* forge
            .addCollaborator(
              params.owner,
              params.repo,
              params.login,
              factoryRoleToPermission(payload.role),
            )
            .pipe(Effect.mapError(mapForgeError));
          return {
            owner: params.owner,
            repo: params.repo,
            login: params.login,
            role: payload.role,
          };
        }),
      )
      .handle("setPolicy", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "admin");
          const policy = { ...payload, branch: params.branch };
          return yield* forge
            .setMergePolicy(params.owner, params.repo, policy)
            .pipe(Effect.mapError(mapForgeError));
        }),
      )
      .handle("listRepos", ({ request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          let allRepos: ReadonlyArray<Repository>;
          if (metadata) {
            allRepos = yield* metadata.listAllRepos().pipe(Effect.mapError(mapForgeError));
          } else {
            const users = yield* forge.listUsers().pipe(Effect.mapError(mapForgeError));
            const collected: Array<Repository> = [];
            for (const u of users) {
              const owned = yield* forge
                .listReposByOwner(u.username)
                .pipe(Effect.mapError(mapForgeError));
              collected.push(...owned);
            }
            allRepos = collected;
          }

          const accessible: Array<FactoryRepo> = [];
          for (const r of allRepos) {
            const ok =
              actor.isAdmin ||
              (yield* forge
                .checkRepoAccess(r.owner, r.name, actor.login, "read")
                .pipe(Effect.catch(() => Effect.succeed(false))));
            if (ok) {
              accessible.push(toFactoryRepo(r));
            }
          }
          return accessible;
        }),
      )
      .handle("getBranch", ({ params, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          const commits = yield* forge
            .listCommits(params.owner, params.repo, params.branch, 25)
            .pipe(Effect.mapError(mapForgeError));
          const sha = commits[0]?.oid ?? "";
          const files = yield* collectFilesRecursive(
            forge,
            params.owner,
            params.repo,
            params.branch,
          ).pipe(Effect.mapError(mapForgeError));
          return {
            branch: params.branch,
            sha,
            files,
            commits: commits.map(toBranchCommit),
          };
        }),
      )
      .handle("getFiles", ({ params, query, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          const ref = query.ref ?? "HEAD";
          const sha = yield* resolveHeadSha(forge, params.owner, params.repo, ref);
          const files = yield* collectFilesRecursive(
            forge,
            params.owner,
            params.repo,
            ref,
            query.prefix ?? "",
          ).pipe(Effect.mapError(mapForgeError));
          return { sha, files };
        }),
      )
      .handle("createChange", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "write");
          const repo = yield* forge
            .getRepo(params.owner, params.repo)
            .pipe(Effect.mapError(mapForgeError));
          const pr = yield* forge
            .createPullRequest(params.owner, params.repo, {
              title: payload.title,
              ...(payload.body !== undefined ? { body: payload.body } : {}),
              headRef: payload.head,
              ...(payload.base !== undefined ? { baseRef: payload.base } : {}),
              authorUsername: actor.login,
            })
            .pipe(Effect.mapError(mapForgeError));
          return yield* buildChangeSummary(forge, repo, pr, git);
        }),
      )
      .handle("getChange", ({ params, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          const repo = yield* forge
            .getRepo(params.owner, params.repo)
            .pipe(Effect.mapError(mapForgeError));
          const pr = yield* forge
            .getPullRequest(params.owner, params.repo, params.number)
            .pipe(Effect.mapError(mapForgeError));
          const change = yield* buildChangeSummary(forge, repo, pr, git);
          const commits = yield* forge.listCommits(params.owner, params.repo, pr.headRef, 50).pipe(
            Effect.map((c) => c.map(toBranchCommit)),
            Effect.catch(() => Effect.succeed([] as Array<BranchCommit>)),
          );
          const checks = yield* buildChecksForSha(
            forge,
            actions,
            params.owner,
            params.repo,
            change.head.sha,
          ).pipe(Effect.mapError(mapForgeError));
          const rawReviews = yield* forge
            .listPullRequestReviews(params.owner, params.repo, params.number)
            .pipe(Effect.mapError(mapForgeError));
          const reviews = rawReviews.map(pullRequestReviewToFactoryReview);
          const gate = yield* forge
            .evaluateChangeGate(params.owner, params.repo, params.number, actor.login)
            .pipe(Effect.mapError(mapForgeError));

          return { change, commits, checks, reviews, gate };
        }),
      )
      .handle("getChangeDiff", ({ params, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          const repo = yield* forge
            .getRepo(params.owner, params.repo)
            .pipe(Effect.mapError(mapForgeError));
          const pr = yield* forge
            .getPullRequest(params.owner, params.repo, params.number)
            .pipe(Effect.mapError(mapForgeError));
          return yield* computeChangeDiff(repo, pr.baseRef, pr.headRef, git);
        }),
      )
      .handle("createReview", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "write");
          const state =
            payload.verdict === "approve"
              ? "approved"
              : payload.verdict === "request_changes"
                ? "changes_requested"
                : "commented";
          const review = yield* forge
            .addPullRequestReview(params.owner, params.repo, params.number, {
              authorUsername: actor.login,
              state,
              ...(payload.body !== undefined ? { body: payload.body } : {}),
            })
            .pipe(Effect.mapError(mapForgeError));
          return pullRequestReviewToFactoryReview(review);
        }),
      )
      .handle("createComment", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          const comment = yield* forge
            .addComment(params.owner, params.repo, "pull", params.number, actor.login, payload.body)
            .pipe(Effect.mapError(mapForgeError));
          return {
            id: comment.id,
            author: comment.authorUsername,
            body: comment.body,
            createdAt: comment.createdAt,
          };
        }),
      )
      .handle("mergeChange", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "write");
          const repo = yield* forge
            .getRepo(params.owner, params.repo)
            .pipe(Effect.mapError(mapForgeError));
          const gate = yield* forge
            .evaluateChangeGate(params.owner, params.repo, params.number, actor.login)
            .pipe(Effect.mapError(mapForgeError));

          if (!gate.canMerge) {
            const reason =
              gate.blockers.map(formatGateBlocker).join("; ") || "Merge blocked by policy";
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryConflictError",
              message: reason,
              gate,
            });
          }

          const nowSec = yield* nowUnixSeconds;
          const merged = yield* forge
            .mergePullRequest(
              params.owner,
              params.repo,
              params.number,
              {
                name: actor.login,
                email: `${actor.login}@effect-forge.local`,
                timestamp: nowSec,
                timezone: "+0000",
              },
              payload?.strategy ? { strategy: payload.strategy } : undefined,
            )
            .pipe(Effect.mapError(mapForgeError));

          const change = yield* buildChangeSummary(forge, repo, merged.pullRequest, git);
          return {
            change: { ...change, mergedBy: actor.login },
            mergeCommitOid: merged.merge.commitOid,
            strategy: payload?.strategy ?? "merge",
          };
        }),
      )
      .handle("getJobLog", ({ params, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          if (!actions) {
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryNotFoundError",
              message: "ActionsService is not configured",
            });
          }
          const logs = yield* actions.getJobLogs(params.id).pipe(
            Effect.mapError((err): FactoryApiError => ({
              _tag:
                err._tag === "ActionsNotFoundError"
                  ? "FactoryNotFoundError"
                  : "FactoryInternalError",
              message:
                "message" in err && typeof err.message === "string" ? err.message : `${err._tag}`,
            })),
          );
          return logs
            .map(
              (entry) =>
                `${entry.timestamp} [${entry.jobId}/${entry.stepName}] (${entry.stream}) ${entry.message}`,
            )
            .join("\n");
        }),
      )
      .handle("listAgentRunners", ({ request }) =>
        Effect.gen(function* () {
          yield* resolveRequestActor(request, auth);
          if (!agents) {
            return { runners: [] };
          }
          const runners = yield* agents.listRunners();
          return { runners: [...runners] };
        }),
      )
      .handle("startAgentSession", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "write");
          if (!agents) {
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryNotFoundError",
              message: "AgentService is not configured",
            });
          }
          const result = yield* agents
            .startSession({
              owner: params.owner,
              repo: params.repo,
              prompt: payload.prompt,
              ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
              ...(payload.baseBranch !== undefined ? { baseBranch: payload.baseBranch } : {}),
              ...(payload.title !== undefined ? { title: payload.title } : {}),
              ...(payload.autoOpenChange !== undefined
                ? { autoOpenChange: payload.autoOpenChange }
                : {}),
              ...(payload.runner !== undefined ? { runner: payload.runner } : {}),
              ...(payload.model !== undefined ? { model: payload.model } : {}),
              actor: actor.login,
            })
            .pipe(Effect.mapError(mapAgentOrForgeError));
          return { session: result.session, events: [...result.events] };
        }),
      )
      .handle("listAgentSessions", ({ params, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          if (!agents) {
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryNotFoundError",
              message: "AgentService is not configured",
            });
          }
          const sessions = yield* agents
            .listSessions(params.owner, params.repo)
            .pipe(Effect.mapError(mapAgentOrForgeError));
          return { sessions: [...sessions] };
        }),
      )
      .handle("getAgentSession", ({ params, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "read");
          if (!agents) {
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryNotFoundError",
              message: "AgentService is not configured",
            });
          }
          const repo = yield* forge
            .getRepo(params.owner, params.repo)
            .pipe(Effect.mapError(mapForgeError));
          const session = yield* agents
            .getSession(params.id)
            .pipe(Effect.mapError(mapAgentOrForgeError));
          if (session.owner !== params.owner || session.repo !== params.repo) {
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryNotFoundError",
              message: `Agent session ${params.id} not found in ${params.owner}/${params.repo}`,
            });
          }
          const events = yield* agents
            .getEvents(params.id)
            .pipe(Effect.mapError(mapAgentOrForgeError));
          const commits = yield* forge
            .listCommits(params.owner, params.repo, session.branch, 50)
            .pipe(
              Effect.map((c) => c.map(toBranchCommit)),
              Effect.catch(() => Effect.succeed([] as Array<BranchCommit>)),
            );
          const headSha = session.headSha ?? commits[0]?.oid ?? "";
          const checks = yield* buildChecksForSha(
            forge,
            actions,
            params.owner,
            params.repo,
            headSha,
          ).pipe(Effect.mapError(mapForgeError));
          const diff = yield* computeChangeDiff(repo, session.baseBranch, session.branch, git);
          const gate =
            session.changeNumber !== null
              ? yield* forge
                  .evaluateChangeGate(params.owner, params.repo, session.changeNumber, actor.login)
                  .pipe(Effect.catch(() => Effect.succeed(null)))
              : null;
          return {
            session,
            events: [...events],
            commits,
            checks: [...checks],
            diff,
            gate,
          };
        }),
      )
      .handle("sendAgentMessage", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "write");
          if (!agents) {
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryNotFoundError",
              message: "AgentService is not configured",
            });
          }
          const result = yield* agents
            .sendMessage(params.id, payload.prompt, actor.login)
            .pipe(Effect.mapError(mapAgentOrForgeError));
          return { session: result.session, events: [...result.events] };
        }),
      )
      .handle("cancelAgentSession", ({ params, request }) =>
        Effect.gen(function* () {
          const actor = yield* resolveRequestActor(request, auth);
          yield* requireAccess(params.owner, params.repo, actor, "write");
          if (!agents) {
            return yield* Effect.fail<FactoryApiError>({
              _tag: "FactoryNotFoundError",
              message: "AgentService is not configured",
            });
          }
          const session = yield* agents
            .cancelSession(params.id)
            .pipe(Effect.mapError(mapAgentOrForgeError));
          return { session };
        }),
      );
  }),
);
