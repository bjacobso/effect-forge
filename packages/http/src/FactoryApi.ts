import {
  AuthService,
  type BranchProtectionRule,
  type ForgeError,
  ForgeForbiddenError,
  ForgeNotFoundError,
  ForgeService,
  ForgeUnauthorizedError,
  ForgeValidationError,
  hashPassword,
  nowUnixSeconds,
  type PullRequest,
  type PullRequestReview,
  type PullRequestReviewState,
  type Repository,
  type User,
  type Webhook,
} from "@effect-forge/core";
import {
  diffCommit,
  diffTrees,
  type FileDiff,
  GitBackend,
  type GitCommit,
  type GitSmartService,
  parseGitProtocolHeader,
} from "@effect-forge/git";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { decodeJsonBody, decodeOptionalJsonBody } from "./RequestSchemas.js";

/**
 * Optional public base URL used to construct `html_url` and `clone_url` fields
 * in API responses. Falls back to the incoming request origin when omitted.
 */
export interface ForgePublicUrlShape {
  readonly publicUrl: string;
}

export class ForgePublicUrl extends Context.Service<ForgePublicUrl, ForgePublicUrlShape>()(
  "@effect-forge/http/ForgePublicUrl",
) {}

export const makeForgePublicUrlLayer = (publicUrl: string): Layer.Layer<ForgePublicUrl> =>
  Layer.succeed(ForgePublicUrl, { publicUrl: publicUrl.replace(/\/+$/, "") });

/**
 * Structural lookup for `@effect-forge/actions`'s `ActionsService` using the
 * shared service key so `@effect-forge/http` stays decoupled from `@effect-forge/actions`.
 */
interface ActionsJobRunLike {
  readonly id?: string | undefined;
  readonly jobId: string;
  readonly name: string;
  readonly status: string;
}

interface ActionsRunLike {
  readonly id: string;
  readonly workflowName: string;
  readonly workflowId?: string | undefined;
  readonly event: string;
  readonly sha?: string | undefined;
  readonly status: string;
  readonly durationNs?: number | undefined;
  readonly jobs: ReadonlyArray<ActionsJobRunLike>;
}

interface ActionsStepLogLike {
  readonly timestamp: string;
  readonly stream: string;
  readonly message: string;
}

interface ActionsServiceLike {
  readonly listRuns: (
    owner: string,
    repo: string,
  ) => Effect.Effect<ReadonlyArray<ActionsRunLike>, unknown>;
  readonly listRunsByHeadSha?: (
    owner: string,
    repo: string,
    headSha: string,
  ) => Effect.Effect<ReadonlyArray<ActionsRunLike>, unknown>;
  readonly getRun: (runId: string) => Effect.Effect<ActionsRunLike, unknown>;
  readonly getJobLogs?: (
    jobId: string,
  ) => Effect.Effect<ReadonlyArray<ActionsStepLogLike>, unknown>;
}

class ActionsServiceLookup extends Context.Service<ActionsServiceLookup, ActionsServiceLike>()(
  "@effect-forge/actions/ActionsService",
) {}

const stripGitSuffix = (name: string): string => (name.endsWith(".git") ? name.slice(0, -4) : name);

const stripBranchPrefix = (ref: string): string =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;

const errorToFactoryResponse = (err: ForgeError): HttpServerResponse.HttpServerResponse => {
  switch (err._tag) {
    case "ForgeNotFoundError":
      return HttpServerResponse.jsonUnsafe(
        { message: `${err.entity} "${err.key}" not found` },
        { status: 404 },
      );
    case "GitObjectNotFoundError":
    case "GitRefNotFoundError":
      return HttpServerResponse.jsonUnsafe({ message: JSON.stringify(err) }, { status: 404 });
    case "ForgeConflictError":
      return HttpServerResponse.jsonUnsafe({ message: err.message }, { status: 409 });
    case "GitRefConflictError":
      return HttpServerResponse.jsonUnsafe({ message: JSON.stringify(err) }, { status: 409 });
    case "ForgeUnauthorizedError":
      return HttpServerResponse.jsonUnsafe(
        { message: err.message },
        {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="effect-forge"' },
        },
      );
    case "ForgeForbiddenError":
      return HttpServerResponse.jsonUnsafe({ message: err.message }, { status: 403 });
    case "ForgeValidationError":
    case "GitProtocolError":
      return HttpServerResponse.jsonUnsafe({ message: err.message }, { status: 400 });
    default:
      return HttpServerResponse.jsonUnsafe({ message: "Internal forge error" }, { status: 500 });
  }
};

const handleFactory = <R>(
  eff: Effect.Effect<HttpServerResponse.HttpServerResponse, ForgeError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  Effect.catch(eff, (err) => Effect.succeed(errorToFactoryResponse(err)));

const queryParam = (req: HttpServerRequest.HttpServerRequest, key: string): string | undefined => {
  const url = new URL(req.url, "http://localhost");
  return url.searchParams.get(key) ?? undefined;
};

const requestOrigin = (req: HttpServerRequest.HttpServerRequest): string => {
  const host = req.headers["host"] ?? "localhost";
  const proto = req.headers["x-forwarded-proto"] ?? "http";
  try {
    return new URL(req.url, `${proto}://${host}`).origin;
  } catch {
    return `${proto}://${host}`;
  }
};

const readBytesBody = (
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Uint8Array, never> =>
  req.arrayBuffer.pipe(
    Effect.map((buf) => new Uint8Array(buf)),
    Effect.catch(() => Effect.succeed(new Uint8Array(0))),
  );

const decodeBase64Bytes = (encoded: string): Uint8Array => {
  const clean = encoded.replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
};

const parseBasicAuthHeader = (
  header: string | undefined,
): { readonly username: string; readonly password: string } | undefined => {
  if (!header || !header.startsWith("Basic ")) {
    return undefined;
  }
  try {
    const decoded = atob(header.slice(6).trim());
    const colon = decoded.indexOf(":");
    if (colon < 0) {
      return undefined;
    }
    return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
  } catch {
    return undefined;
  }
};

const countDiffStats = (
  diffs: ReadonlyArray<FileDiff>,
): { readonly additions: number; readonly deletions: number; readonly changedFiles: number } => {
  let additions = 0;
  let deletions = 0;
  for (const d of diffs) {
    for (const line of d.unifiedDiff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        additions++;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        deletions++;
      }
    }
  }
  return { additions, deletions, changedFiles: diffs.length };
};

// Request body schemas
const CreateFactoryTokenSchema = Schema.Struct({
  name: Schema.String,
  scopes: Schema.optional(Schema.Array(Schema.String)),
});

const AdminCreateUserSchema = Schema.Struct({
  username: Schema.String,
  email: Schema.String,
  full_name: Schema.optional(Schema.String),
  password: Schema.optional(Schema.String),
  must_change_password: Schema.optional(Schema.Boolean),
  visibility: Schema.optional(Schema.String),
  is_admin: Schema.optional(Schema.Boolean),
});

const AdminPatchUserSchema = Schema.Struct({
  login_name: Schema.optional(Schema.String),
  source_id: Schema.optional(Schema.Number),
  full_name: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  password: Schema.optional(Schema.String),
  visibility: Schema.optional(Schema.String),
});

const PutCollaboratorSchema = Schema.Struct({
  permission: Schema.optional(Schema.Literals(["read", "write", "admin"])),
});

const CreateUserRepoSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  auto_init: Schema.optional(Schema.Boolean),
  default_branch: Schema.optional(Schema.String),
  readme: Schema.optional(Schema.String),
  private: Schema.optional(Schema.Boolean),
});

const CommitContentsSchema = Schema.Struct({
  branch: Schema.optional(Schema.String),
  message: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      operation: Schema.Literals(["create", "update", "delete"]),
      path: Schema.String,
      content: Schema.optional(Schema.String),
    }),
  ),
});

const CreatePullBodySchema = Schema.Struct({
  head: Schema.String,
  base: Schema.optional(Schema.String),
  title: Schema.String,
  body: Schema.optional(Schema.String),
});

const CreateReviewBodySchema = Schema.Struct({
  event: Schema.Literals([
    "APPROVED",
    "REQUEST_CHANGES",
    "COMMENT",
    "approved",
    "changes_requested",
    "commented",
  ]),
  body: Schema.optional(Schema.String),
});

const MergePullBodySchema = Schema.Struct({
  Do: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
  strategy: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
});

const IssueCommentBodySchema = Schema.Struct({
  body: Schema.String,
});

const CreateBranchProtectionSchema = Schema.Struct({
  rule_name: Schema.optional(Schema.String),
  branch_name: Schema.optional(Schema.String),
  enable_push: Schema.optional(Schema.Boolean),
  enable_status_check: Schema.optional(Schema.Boolean),
  status_check_contexts: Schema.optional(Schema.Array(Schema.String)),
  required_approvals: Schema.optional(Schema.Number),
  block_on_rejected_reviews: Schema.optional(Schema.Boolean),
  dismiss_stale_approvals: Schema.optional(Schema.Boolean),
  enable_merge_whitelist: Schema.optional(Schema.Boolean),
  merge_whitelist_usernames: Schema.optional(Schema.Array(Schema.String)),
});

const PatchBranchProtectionSchema = Schema.Struct({
  enable_push: Schema.optional(Schema.Boolean),
  enable_status_check: Schema.optional(Schema.Boolean),
  status_check_contexts: Schema.optional(Schema.Array(Schema.String)),
  required_approvals: Schema.optional(Schema.Number),
  block_on_rejected_reviews: Schema.optional(Schema.Boolean),
  dismiss_stale_approvals: Schema.optional(Schema.Boolean),
  enable_merge_whitelist: Schema.optional(Schema.Boolean),
  merge_whitelist_usernames: Schema.optional(Schema.Array(Schema.String)),
});

const SystemHookConfigSchema = Schema.Struct({
  url: Schema.String,
  content_type: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.String),
  is_system_webhook: Schema.optional(Schema.Union([Schema.String, Schema.Boolean])),
});

const CreateSystemHookSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  active: Schema.optional(Schema.Boolean),
  events: Schema.optional(Schema.Array(Schema.String)),
  config: SystemHookConfigSchema,
});

const PatchSystemHookSchema = Schema.Struct({
  active: Schema.optional(Schema.Boolean),
  events: Schema.optional(Schema.Array(Schema.String)),
  config: Schema.optional(
    Schema.Struct({
      url: Schema.optional(Schema.String),
      content_type: Schema.optional(Schema.String),
      secret: Schema.optional(Schema.String),
      is_system_webhook: Schema.optional(Schema.Union([Schema.String, Schema.Boolean])),
    }),
  ),
});

const formatUser = (user: User) => ({
  id: user.id,
  login: user.username,
  username: user.username,
  full_name: user.displayName,
  email: user.email,
  is_admin: user.isAdmin,
  visibility: user.visibility ?? "public",
});

const formatRepo = (repo: Repository, publicUrl: string) => ({
  id: repo.id,
  name: repo.name,
  full_name: `${repo.owner}/${repo.name}`,
  description: repo.description,
  private: repo.isPrivate,
  default_branch: repo.defaultBranch,
  html_url: `${publicUrl}/${repo.owner}/${repo.name}`,
  clone_url: `${publicUrl}/${repo.owner}/${repo.name}.git`,
  owner: { login: repo.owner, username: repo.owner },
  created_at: repo.createdAt,
  updated_at: repo.updatedAt,
});

const formatBranchProtection = (rule: BranchProtectionRule) => ({
  rule_name: rule.branchPattern,
  branch_name: rule.branchPattern,
  enable_push: rule.enablePush ?? true,
  enable_status_check: rule.enableStatusCheck ?? false,
  status_check_contexts: rule.statusCheckContexts ?? [],
  required_approvals: rule.requireApprovals,
  block_on_rejected_reviews: rule.blockOnRejectedReviews ?? true,
  dismiss_stale_approvals: rule.dismissStaleApprovals ?? false,
  enable_merge_whitelist: rule.enableMergeWhitelist ?? false,
  merge_whitelist_usernames: rule.mergeWhitelistUsernames ?? [],
});

const formatSystemHook = (hook: Webhook) => ({
  id: hook.id,
  active: hook.active,
  events: hook.events,
  config: {
    url: hook.url,
    content_type: "json",
    is_system_webhook: "true",
  },
});

const formatReviewState = (state: PullRequestReviewState): string => {
  switch (state) {
    case "approved":
      return "APPROVED";
    case "changes_requested":
      return "REQUEST_CHANGES";
    case "commented":
      return "COMMENT";
  }
};

const parseReviewEvent = (event: string): PullRequestReviewState => {
  switch (event) {
    case "APPROVED":
    case "approved":
      return "approved";
    case "REQUEST_CHANGES":
    case "changes_requested":
      return "changes_requested";
    default:
      return "commented";
  }
};

const formatReview = (
  owner: string,
  repoName: string,
  prNumber: number,
  review: PullRequestReview,
  headSha: string,
  publicUrl: string,
) => ({
  id: review.id,
  user: { login: review.authorUsername },
  state: formatReviewState(review.state),
  body: review.body,
  submitted_at: review.createdAt,
  html_url: `${publicUrl}/${owner}/${repoName}/pulls/${prNumber}#review-${review.id}`,
  official: review.official ?? false,
  stale: Boolean(review.commitOid && headSha && review.commitOid !== headSha),
  dismissed: review.dismissed ?? false,
});

const formatCommitItem = (
  owner: string,
  repoName: string,
  commit: GitCommit,
  publicUrl: string,
  stats?: { readonly total: number; readonly additions: number; readonly deletions: number },
) => ({
  sha: commit.oid,
  html_url: `${publicUrl}/${owner}/${repoName}/commit/${commit.oid}`,
  commit: {
    message: commit.message,
    author: {
      name: commit.author.name,
      email: commit.author.email,
      date: new Date(commit.author.timestamp * 1000).toISOString(),
    },
  },
  ...(stats ? { stats } : {}),
});

/**
 * Registers the full account-factory REST API and Git Smart HTTP routes
 * onto an Effect `HttpRouter`.
 */
export const FactoryApiRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const forge = yield* ForgeService;
    const maybeAuth = yield* Effect.serviceOption(AuthService);
    const maybeGit = yield* Effect.serviceOption(GitBackend);
    const maybePublicUrl = yield* Effect.serviceOption(ForgePublicUrl);
    const maybeActions = yield* Effect.serviceOption(ActionsServiceLookup);

    const resolvePublicUrl = (req: HttpServerRequest.HttpServerRequest): string =>
      Option.isSome(maybePublicUrl) ? maybePublicUrl.value.publicUrl : requestOrigin(req);

    const authenticateCaller = (
      req: HttpServerRequest.HttpServerRequest,
    ): Effect.Effect<User, ForgeError> =>
      Effect.gen(function* () {
        const authHeader = req.headers["authorization"];
        if (!authHeader) {
          return yield* new ForgeUnauthorizedError({ message: "Missing Authorization header" });
        }
        if (Option.isSome(maybeAuth)) {
          return yield* maybeAuth.value.authenticate(authHeader);
        }
        const basic = parseBasicAuthHeader(authHeader);
        if (basic) {
          return yield* forge.authenticateBasic(basic.username, basic.password);
        }
        return yield* new ForgeUnauthorizedError({ message: "Authentication failed" });
      });

    const authenticateBasicCaller = (
      req: HttpServerRequest.HttpServerRequest,
    ): Effect.Effect<User, ForgeError> =>
      Effect.gen(function* () {
        const basic = parseBasicAuthHeader(req.headers["authorization"]);
        if (!basic) {
          return yield* new ForgeUnauthorizedError({ message: "Basic authentication required" });
        }
        return yield* forge.authenticateBasic(basic.username, basic.password);
      });

    const authenticateActor = (
      req: HttpServerRequest.HttpServerRequest,
      options?: { readonly requireAdmin?: boolean; readonly allowSudo?: boolean },
    ): Effect.Effect<{ readonly caller: User; readonly actor: User }, ForgeError> =>
      Effect.gen(function* () {
        const caller = yield* authenticateCaller(req);
        const sudoLogin = req.headers["sudo"]?.trim();
        if (sudoLogin) {
          if (!caller.isAdmin) {
            return yield* new ForgeForbiddenError({
              message: "Only administrators may use the Sudo header",
            });
          }
          if (options?.allowSudo === false) {
            return yield* new ForgeForbiddenError({
              message: "Sudo is not allowed on this endpoint",
            });
          }
          const target = yield* forge.getUser(sudoLogin);
          return { caller, actor: target };
        }
        if (options?.requireAdmin && !caller.isAdmin) {
          return yield* new ForgeForbiddenError({ message: "Administrator privileges required" });
        }
        return { caller, actor: caller };
      });

    const resolveRefSha = (
      owner: string,
      repoName: string,
      ref: string,
    ): Effect.Effect<string, ForgeError> =>
      forge.listCommits(owner, repoName, ref, 1).pipe(
        Effect.map((commits) => commits[0]?.oid ?? ""),
        Effect.catch(() => Effect.succeed("")),
      );

    const buildPullSummary = (
      owner: string,
      repoName: string,
      pr: PullRequest,
      publicUrl: string,
    ) =>
      Effect.gen(function* () {
        const headSha = yield* resolveRefSha(owner, repoName, pr.headRef);
        return {
          number: pr.number,
          html_url: `${publicUrl}/${owner}/${repoName}/pulls/${pr.number}`,
          state: pr.state === "merged" ? ("closed" as const) : pr.state,
          merged: pr.state === "merged",
          head: {
            ref: stripBranchPrefix(pr.headRef),
            sha: headSha,
          },
        };
      });

    const buildPullDetail = (
      owner: string,
      repoName: string,
      repo: Repository,
      pr: PullRequest,
      publicUrl: string,
    ) =>
      Effect.gen(function* () {
        const summary = yield* buildPullSummary(owner, repoName, pr, publicUrl);
        const baseSha = yield* resolveRefSha(owner, repoName, pr.baseRef);
        let additions = 0;
        let deletions = 0;
        let changedFiles = 0;
        if (Option.isSome(maybeGit)) {
          const diffs = yield* diffTrees(repo.id, pr.baseRef, pr.headRef).pipe(
            Effect.provideService(GitBackend, maybeGit.value),
            Effect.catch(() => Effect.succeed([] as ReadonlyArray<FileDiff>)),
          );
          const stats = countDiffStats(diffs);
          additions = stats.additions;
          deletions = stats.deletions;
          changedFiles = stats.changedFiles;
        }
        return {
          ...summary,
          title: pr.title,
          body: pr.body,
          mergeable: pr.state === "open",
          base: {
            ref: stripBranchPrefix(pr.baseRef),
            sha: baseSha,
          },
          merge_base: baseSha,
          additions,
          deletions,
          changed_files: changedFiles,
          user: { login: pr.authorUsername },
          merged_by: pr.mergedBy ? { login: pr.mergedBy } : null,
        };
      });

    // -------------------------------------------------------------------------
    // Auth: Personal Access Tokens (Basic Auth)
    // -------------------------------------------------------------------------
    yield* router.add("GET", "/api/v1/users/:user/tokens", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const caller = yield* authenticateBasicCaller(req);
          const params = yield* HttpRouter.params;
          const targetUser = params.user ?? "";
          if (!caller.isAdmin && caller.username.toLowerCase() !== targetUser.toLowerCase()) {
            return yield* new ForgeForbiddenError({
              message: "Cannot list tokens for another user",
            });
          }
          const tokens = yield* forge.listAccessTokens(targetUser);
          return HttpServerResponse.jsonUnsafe(tokens.map((t) => ({ id: t.id, name: t.name })));
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/users/:user/tokens", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const caller = yield* authenticateBasicCaller(req);
          const params = yield* HttpRouter.params;
          const targetUser = params.user ?? "";
          if (!caller.isAdmin && caller.username.toLowerCase() !== targetUser.toLowerCase()) {
            return yield* new ForgeForbiddenError({
              message: "Cannot create tokens for another user",
            });
          }
          const body = yield* decodeJsonBody(req, CreateFactoryTokenSchema);
          const { token, record } = yield* forge.createAccessToken(
            targetUser,
            body.name,
            body.scopes,
          );
          return HttpServerResponse.jsonUnsafe(
            { id: record.id, name: record.name, sha1: token, scopes: record.scopes },
            { status: 201 },
          );
        }),
      ),
    );

    yield* router.add("DELETE", "/api/v1/users/:user/tokens/:id", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const caller = yield* authenticateBasicCaller(req);
          const params = yield* HttpRouter.params;
          const targetUser = params.user ?? "";
          if (!caller.isAdmin && caller.username.toLowerCase() !== targetUser.toLowerCase()) {
            return yield* new ForgeForbiddenError({
              message: "Cannot delete tokens for another user",
            });
          }
          yield* forge.deleteAccessToken(targetUser, params.id ?? "");
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
    );

    // -------------------------------------------------------------------------
    // Users & Access
    // -------------------------------------------------------------------------
    yield* router.add("GET", "/api/v1/users/:login", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const user = yield* forge.getUser(params.login ?? "");
          return HttpServerResponse.jsonUnsafe(formatUser(user));
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/admin/users", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req, { requireAdmin: true, allowSudo: false });
          const body = yield* decodeJsonBody(req, AdminCreateUserSchema);
          const passwordHash = body.password ? yield* hashPassword(body.password) : undefined;
          const user = yield* forge.createUser({
            username: body.username,
            email: body.email,
            displayName: body.full_name,
            isAdmin: body.is_admin ?? false,
            passwordHash,
            visibility: body.visibility,
          });
          return HttpServerResponse.jsonUnsafe(formatUser(user), { status: 201 });
        }),
      ),
    );

    yield* router.add("PATCH", "/api/v1/admin/users/:login", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req, { requireAdmin: true, allowSudo: false });
          const params = yield* HttpRouter.params;
          const body = yield* decodeOptionalJsonBody(req, AdminPatchUserSchema);
          const passwordHash = body.password ? yield* hashPassword(body.password) : undefined;
          const user = yield* forge.updateUser(params.login ?? "", {
            displayName: body.full_name,
            email: body.email,
            passwordHash,
            visibility: body.visibility,
          });
          return HttpServerResponse.jsonUnsafe(formatUser(user));
        }),
      ),
    );

    yield* router.add("PUT", "/api/v1/repos/:owner/:repo/collaborators/:login", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const hasAdmin = yield* forge.checkRepoAccess(owner, repoName, actor.username, "admin");
          if (!hasAdmin) {
            return yield* new ForgeForbiddenError({
              message: "Admin access required to manage collaborators",
            });
          }
          const body = yield* decodeOptionalJsonBody(req, PutCollaboratorSchema);
          yield* forge.addCollaborator(
            owner,
            repoName,
            params.login ?? "",
            body.permission ?? "write",
          );
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/collaborators/:login/permission", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const login = params.login ?? "";
          const repo = yield* forge.getRepo(owner, repoName);

          let permission: "owner" | "admin" | "write" | "read" | "none" = "none";
          if (repo.owner.toLowerCase() === login.toLowerCase()) {
            permission = "owner";
          } else {
            const collabs = yield* forge.listCollaborators(owner, repoName);
            const direct = collabs.find((c) => c.username.toLowerCase() === login.toLowerCase());
            if (direct) {
              permission = direct.permission;
            } else if (yield* forge.checkRepoAccess(owner, repoName, login, "admin")) {
              permission = "admin";
            } else if (yield* forge.checkRepoAccess(owner, repoName, login, "write")) {
              permission = "write";
            } else if (
              !repo.isPrivate ||
              (yield* forge.checkRepoAccess(owner, repoName, login, "read"))
            ) {
              permission = "read";
            }
          }
          return HttpServerResponse.jsonUnsafe({ permission });
        }),
      ),
    );

    // -------------------------------------------------------------------------
    // Repositories & Content
    // -------------------------------------------------------------------------
    yield* router.add("GET", "/api/v1/user/repos", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const publicUrl = resolvePublicUrl(req);
          const limitRaw = queryParam(req, "limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
          const repos = yield* forge.listAccessibleRepos(actor.username);
          const sliced = Number.isNaN(limit) ? repos : repos.slice(0, limit);
          return HttpServerResponse.jsonUnsafe(sliced.map((r) => formatRepo(r, publicUrl)));
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/user/repos", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const publicUrl = resolvePublicUrl(req);
          const body = yield* decodeJsonBody(req, CreateUserRepoSchema);
          const repo = yield* forge.createRepo({
            owner: actor.username,
            name: body.name,
            description: body.description,
            defaultBranch: body.default_branch ?? "main",
            isPrivate: body.private ?? false,
            autoInit: body.auto_init ?? false,
          });
          return HttpServerResponse.jsonUnsafe(formatRepo(repo, publicUrl), { status: 201 });
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/contents", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const repo = yield* forge.getRepo(owner, repoName);
          const canWrite = yield* forge.checkRepoAccess(owner, repoName, actor.username, "write");
          if (!canWrite) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have write access to "${owner}/${repoName}"`,
            });
          }
          const body = yield* decodeJsonBody(req, CommitContentsSchema);
          const branch = body.branch ?? repo.defaultBranch;
          const files: Record<string, Uint8Array | string> = {};
          for (const f of body.files) {
            if (f.operation !== "delete") {
              files[f.path] = f.content !== undefined ? decodeBase64Bytes(f.content) : "";
            }
          }
          const timestamp = yield* nowUnixSeconds;
          const oid = yield* forge.commitFiles(owner, repoName, {
            branch,
            files,
            author: {
              name: actor.displayName || actor.username,
              email: actor.email,
              timestamp,
              timezone: "+0000",
            },
            message: body.message,
          });
          return HttpServerResponse.jsonUnsafe(
            {
              commit: { sha: oid },
              files: body.files.map((f) => ({ path: f.path })),
            },
            { status: 201 },
          );
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/raw/*", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const repo = yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          const pathname = new URL(req.url, "http://localhost").pathname;
          const marker = `/raw/`;
          const idx = pathname.indexOf(marker);
          const rawPath = idx >= 0 ? decodeURIComponent(pathname.slice(idx + marker.length)) : "";
          const ref = queryParam(req, "ref") ?? repo.defaultBranch;
          const bytes = yield* forge.readFile(owner, repoName, ref, rawPath);
          return HttpServerResponse.uint8Array(bytes, {
            contentType: "application/octet-stream",
          });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/git/trees/*", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          const pathname = new URL(req.url, "http://localhost").pathname;
          const marker = `/git/trees/`;
          const idx = pathname.indexOf(marker);
          const ref =
            idx >= 0 ? decodeURIComponent(pathname.slice(idx + marker.length)) || "HEAD" : "HEAD";
          const recursive = queryParam(req, "recursive") === "true";
          const perPageRaw = queryParam(req, "per_page");
          const perPage = perPageRaw ? Number.parseInt(perPageRaw, 10) : 1000;

          const collected: Array<{
            readonly path: string;
            readonly type: "blob" | "tree";
            readonly size: number;
          }> = [];

          const walk = (subpath?: string): Effect.Effect<void, ForgeError> =>
            Effect.gen(function* () {
              const entries = yield* forge.listTree(owner, repoName, ref, subpath);
              for (const entry of entries) {
                const fullPath = subpath ? `${subpath}/${entry.name}` : entry.name;
                const isTree = entry.mode === "40000" || entry.mode === "040000";
                if (isTree) {
                  collected.push({ path: fullPath, type: "tree", size: 0 });
                  if (recursive) {
                    yield* walk(fullPath);
                  }
                } else {
                  const data = yield* forge
                    .readFile(owner, repoName, ref, fullPath)
                    .pipe(Effect.catch(() => Effect.succeed(new Uint8Array(0))));
                  collected.push({ path: fullPath, type: "blob", size: data.byteLength });
                }
              }
            });

          yield* walk(undefined);
          const limit = Number.isNaN(perPage) ? 1000 : perPage;
          const truncated = collected.length > limit;
          return HttpServerResponse.jsonUnsafe({
            sha: ref,
            tree: collected.slice(0, limit),
            truncated,
          });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/commits", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const repo = yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          const publicUrl = resolvePublicUrl(req);
          const sha = queryParam(req, "sha") ?? repo.defaultBranch;
          const limitRaw = queryParam(req, "limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 30;
          const includeStat = queryParam(req, "stat") !== "false";
          const commits = yield* forge.listCommits(
            owner,
            repoName,
            sha,
            Number.isNaN(limit) ? 30 : limit,
          );
          const items = [];
          for (const c of commits) {
            let stats:
              | { readonly total: number; readonly additions: number; readonly deletions: number }
              | undefined;
            if (includeStat && Option.isSome(maybeGit)) {
              const diffs = yield* diffCommit(repo.id, c.oid).pipe(
                Effect.provideService(GitBackend, maybeGit.value),
                Effect.catch(() => Effect.succeed([] as ReadonlyArray<FileDiff>)),
              );
              const counted = countDiffStats(diffs);
              stats = {
                total: counted.additions + counted.deletions,
                additions: counted.additions,
                deletions: counted.deletions,
              };
            }
            items.push(formatCommitItem(owner, repoName, c, publicUrl, stats));
          }
          return HttpServerResponse.jsonUnsafe(items);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/git/commits/*", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          const pathname = new URL(req.url, "http://localhost").pathname;
          const marker = `/git/commits/`;
          const idx = pathname.indexOf(marker);
          const ref =
            idx >= 0 ? decodeURIComponent(pathname.slice(idx + marker.length)) || "HEAD" : "HEAD";
          const commits = yield* forge.listCommits(owner, repoName, ref, 1);
          const first = commits[0];
          if (!first) {
            return yield* new ForgeNotFoundError({ entity: "Commit", key: ref });
          }
          return HttpServerResponse.jsonUnsafe({ sha: first.oid });
        }),
      ),
    );

    // -------------------------------------------------------------------------
    // Pull Requests, Reviews & Issue Comments
    // -------------------------------------------------------------------------
    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const publicUrl = resolvePublicUrl(req);
          const body = yield* decodeJsonBody(req, CreatePullBodySchema);
          const pr = yield* forge.createPullRequest(owner, repoName, {
            title: body.title,
            body: body.body,
            authorUsername: actor.username,
            headRef: body.head,
            baseRef: body.base,
          });
          const summary = yield* buildPullSummary(owner, repoName, pr, publicUrl);
          return HttpServerResponse.jsonUnsafe(summary, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/pulls/:number", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const rawNumber = params.number ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }

          if (rawNumber.endsWith(".diff")) {
            const num = Number.parseInt(rawNumber.slice(0, -".diff".length), 10);
            const pr = yield* forge.getPullRequest(owner, repoName, num);
            if (Option.isNone(maybeGit)) {
              return HttpServerResponse.text("", { contentType: "text/plain; charset=utf-8" });
            }
            const diffs = yield* diffTrees(repo.id, pr.baseRef, pr.headRef).pipe(
              Effect.provideService(GitBackend, maybeGit.value),
            );
            const text = diffs.map((d) => d.unifiedDiff).join("\n");
            return HttpServerResponse.text(text, { contentType: "text/plain; charset=utf-8" });
          }

          const num = Number.parseInt(rawNumber, 10);
          const pr = yield* forge.getPullRequest(owner, repoName, num);
          const detail = yield* buildPullDetail(owner, repoName, repo, pr, resolvePublicUrl(req));
          return HttpServerResponse.jsonUnsafe(detail);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/pulls/:number/commits", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const repo = yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          const num = Number.parseInt(params.number ?? "0", 10);
          const limitRaw = queryParam(req, "limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
          const pr = yield* forge.getPullRequest(owner, repoName, num);
          const headCommits = yield* forge.listCommits(
            owner,
            repoName,
            pr.headRef,
            Number.isNaN(limit) ? 50 : limit,
          );
          const baseCommits = yield* forge
            .listCommits(owner, repoName, pr.baseRef, 200)
            .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<GitCommit>)));
          const baseSet = new Set(baseCommits.map((c) => c.oid));
          const prCommits = headCommits.filter((c) => !baseSet.has(c.oid));
          const publicUrl = resolvePublicUrl(req);
          const items = [];
          for (const c of prCommits) {
            let stats = { total: 0, additions: 0, deletions: 0 };
            if (Option.isSome(maybeGit)) {
              const diffs = yield* diffCommit(repo.id, c.oid).pipe(
                Effect.provideService(GitBackend, maybeGit.value),
                Effect.catch(() => Effect.succeed([] as ReadonlyArray<FileDiff>)),
              );
              const counted = countDiffStats(diffs);
              stats = {
                total: counted.additions + counted.deletions,
                additions: counted.additions,
                deletions: counted.deletions,
              };
            }
            items.push(formatCommitItem(owner, repoName, c, publicUrl, stats));
          }
          return HttpServerResponse.jsonUnsafe(items);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/pulls/:number/reviews", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          const num = Number.parseInt(params.number ?? "0", 10);
          const pr = yield* forge.getPullRequest(owner, repoName, num);
          const headSha = yield* resolveRefSha(owner, repoName, pr.headRef);
          const reviews = yield* forge.listPullRequestReviews(owner, repoName, num);
          const publicUrl = resolvePublicUrl(req);
          return HttpServerResponse.jsonUnsafe(
            reviews.map((r) => formatReview(owner, repoName, num, r, headSha, publicUrl)),
          );
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls/:number/reviews", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const num = Number.parseInt(params.number ?? "0", 10);
          const body = yield* decodeJsonBody(req, CreateReviewBodySchema);
          const review = yield* forge.addPullRequestReview(owner, repoName, num, {
            authorUsername: actor.username,
            state: parseReviewEvent(body.event),
            body: body.body,
          });
          const pr = yield* forge.getPullRequest(owner, repoName, num);
          const headSha = yield* resolveRefSha(owner, repoName, pr.headRef);
          return HttpServerResponse.jsonUnsafe(
            formatReview(owner, repoName, num, review, headSha, resolvePublicUrl(req)),
            { status: 201 },
          );
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls/:number/merge", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const num = Number.parseInt(params.number ?? "0", 10);
          const body = yield* decodeOptionalJsonBody(req, MergePullBodySchema);
          const timestamp = yield* nowUnixSeconds;
          const result = yield* forge.mergePullRequest(
            owner,
            repoName,
            num,
            {
              name: actor.displayName || actor.username,
              email: actor.email,
              timestamp,
              timezone: "+0000",
            },
            {
              strategy: body.Do ?? body.strategy ?? "merge",
              mergedBy: actor.username,
            },
          );
          return HttpServerResponse.jsonUnsafe({
            sha: result.merge.commitOid,
            merged: true,
          });
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/issues/:number/comments", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const num = Number.parseInt(params.number ?? "0", 10);
          const body = yield* decodeJsonBody(req, IssueCommentBodySchema);
          const comment = yield* forge.addComment(
            owner,
            repoName,
            "issue",
            num,
            actor.username,
            body.body,
          );
          return HttpServerResponse.jsonUnsafe(
            {
              id: comment.id,
              body: comment.body,
              user: { login: comment.authorUsername },
              created_at: comment.createdAt,
            },
            { status: 201 },
          );
        }),
      ),
    );

    // -------------------------------------------------------------------------
    // Branch Protection
    // -------------------------------------------------------------------------
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/branch_protections/:branch", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const branch = params.branch ?? "";
          const rules = yield* forge.listBranchProtections(owner, repoName);
          const rule = rules.find((r) => r.branchPattern === branch);
          if (!rule) {
            return yield* new ForgeNotFoundError({ entity: "BranchProtection", key: branch });
          }
          return HttpServerResponse.jsonUnsafe(formatBranchProtection(rule));
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/branch_protections", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const hasAdmin = yield* forge.checkRepoAccess(owner, repoName, actor.username, "admin");
          if (!hasAdmin) {
            return yield* new ForgeForbiddenError({
              message: "Admin access required to configure branch protection",
            });
          }
          const body = yield* decodeJsonBody(req, CreateBranchProtectionSchema);
          const branchPattern = body.rule_name ?? body.branch_name;
          if (!branchPattern) {
            return yield* new ForgeValidationError({
              message: "rule_name or branch_name is required",
            });
          }
          const rule = yield* forge.setBranchProtection(owner, repoName, {
            branchPattern,
            requireApprovals: body.required_approvals,
            enablePush: body.enable_push,
            enableStatusCheck: body.enable_status_check,
            statusCheckContexts: body.status_check_contexts,
            blockOnRejectedReviews: body.block_on_rejected_reviews,
            dismissStaleApprovals: body.dismiss_stale_approvals,
            enableMergeWhitelist: body.enable_merge_whitelist,
            mergeWhitelistUsernames: body.merge_whitelist_usernames,
          });
          return HttpServerResponse.jsonUnsafe(formatBranchProtection(rule), { status: 201 });
        }),
      ),
    );

    yield* router.add("PATCH", "/api/v1/repos/:owner/:repo/branch_protections/:branch", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const branch = params.branch ?? "";
          const hasAdmin = yield* forge.checkRepoAccess(owner, repoName, actor.username, "admin");
          if (!hasAdmin) {
            return yield* new ForgeForbiddenError({
              message: "Admin access required to update branch protection",
            });
          }
          const rules = yield* forge.listBranchProtections(owner, repoName);
          const existing = rules.find((r) => r.branchPattern === branch);
          if (!existing) {
            return yield* new ForgeNotFoundError({ entity: "BranchProtection", key: branch });
          }
          const body = yield* decodeOptionalJsonBody(req, PatchBranchProtectionSchema);
          const updated = yield* forge.setBranchProtection(owner, repoName, {
            branchPattern: branch,
            requireApprovals: body.required_approvals ?? existing.requireApprovals,
            allowForcePush: existing.allowForcePush,
            enablePush: body.enable_push ?? existing.enablePush,
            enableStatusCheck: body.enable_status_check ?? existing.enableStatusCheck,
            statusCheckContexts: body.status_check_contexts ?? existing.statusCheckContexts,
            blockOnRejectedReviews:
              body.block_on_rejected_reviews ?? existing.blockOnRejectedReviews,
            dismissStaleApprovals: body.dismiss_stale_approvals ?? existing.dismissStaleApprovals,
            enableMergeWhitelist: body.enable_merge_whitelist ?? existing.enableMergeWhitelist,
            mergeWhitelistUsernames:
              body.merge_whitelist_usernames ?? existing.mergeWhitelistUsernames,
          });
          return HttpServerResponse.jsonUnsafe(formatBranchProtection(updated));
        }),
      ),
    );

    // -------------------------------------------------------------------------
    // Commit Status & Actions
    // -------------------------------------------------------------------------
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/commits/:sha/status", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          const sha = params.sha ?? "";
          const list = yield* forge.listCommitStatuses(owner, repoName, sha);
          if (list.length === 0) {
            return HttpServerResponse.jsonUnsafe({ state: "", statuses: null });
          }
          let state: "success" | "pending" | "failure" | "error" = "success";
          if (list.some((s) => s.state === "failure")) {
            state = "failure";
          } else if (list.some((s) => s.state === "error")) {
            state = "error";
          } else if (list.some((s) => s.state === "pending")) {
            state = "pending";
          }
          return HttpServerResponse.jsonUnsafe({
            state,
            statuses: list.map((s) => ({
              status: s.state,
              context: s.context,
              target_url: s.targetUrl ?? "",
              description: s.description,
            })),
          });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/actions/runs", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          if (Option.isNone(maybeActions)) {
            return HttpServerResponse.jsonUnsafe({ total_count: 0, workflow_runs: [] });
          }
          const headSha = queryParam(req, "head_sha");
          const runs =
            headSha && maybeActions.value.listRunsByHeadSha
              ? yield* maybeActions.value
                  .listRunsByHeadSha(owner, repoName, headSha)
                  .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<ActionsRunLike>)))
              : yield* maybeActions.value
                  .listRuns(owner, repoName)
                  .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<ActionsRunLike>)));
          const filtered =
            headSha && !maybeActions.value.listRunsByHeadSha
              ? runs.filter((r) => r.sha === headSha)
              : runs;
          return HttpServerResponse.jsonUnsafe({
            total_count: filtered.length,
            workflow_runs: filtered.map((r) => ({
              id: r.id,
              workflow_id: r.workflowId ?? `${r.workflowName}.yml`,
              name: r.workflowName,
              event: r.event,
              status: r.status,
              head_sha: r.sha ?? "",
              duration: r.durationNs ?? 0,
            })),
          });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/actions/runs/:id/jobs", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const runId = params.id ?? "";
          yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          if (Option.isNone(maybeActions)) {
            return yield* new ForgeNotFoundError({ entity: "WorkflowRun", key: runId });
          }
          const run = yield* maybeActions.value
            .getRun(runId)
            .pipe(
              Effect.mapError(() => new ForgeNotFoundError({ entity: "WorkflowRun", key: runId })),
            );
          const publicUrl = resolvePublicUrl(req);
          return HttpServerResponse.jsonUnsafe(
            run.jobs.map((j) => ({
              id: j.id ?? j.jobId,
              name: j.name,
              status: j.status,
              html_url: `${publicUrl}/${owner}/${repoName}/actions/runs/${run.id}`,
            })),
          );
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/actions/jobs/:id/logs", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const { actor } = yield* authenticateActor(req);
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const jobId = params.id ?? "";
          yield* forge.getRepo(owner, repoName);
          const canRead = yield* forge.checkRepoAccess(owner, repoName, actor.username, "read");
          if (!canRead) {
            return yield* new ForgeForbiddenError({
              message: `User "${actor.username}" does not have read access to "${owner}/${repoName}"`,
            });
          }
          if (Option.isNone(maybeActions) || !maybeActions.value.getJobLogs) {
            return yield* new ForgeNotFoundError({ entity: "JobLogs", key: jobId });
          }
          const logs = yield* maybeActions.value
            .getJobLogs(jobId)
            .pipe(Effect.mapError(() => new ForgeNotFoundError({ entity: "JobLogs", key: jobId })));
          const text = logs.map((l) => `${l.timestamp} [${l.stream}] ${l.message}`).join("\n");
          return HttpServerResponse.text(text, { contentType: "text/plain; charset=utf-8" });
        }),
      ),
    );

    // -------------------------------------------------------------------------
    // System Webhooks
    // -------------------------------------------------------------------------
    yield* router.add("GET", "/api/v1/admin/hooks", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req, { requireAdmin: true, allowSudo: false });
          const limitRaw = queryParam(req, "limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
          const hooks = yield* forge.listSystemWebhooks();
          const sliced = Number.isNaN(limit) ? hooks : hooks.slice(0, limit);
          return HttpServerResponse.jsonUnsafe(sliced.map(formatSystemHook));
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/admin/hooks", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req, { requireAdmin: true, allowSudo: false });
          const body = yield* decodeJsonBody(req, CreateSystemHookSchema);
          const hook = yield* forge.createSystemWebhook({
            url: body.config.url,
            events: body.events ?? [],
            secret: body.config.secret,
            active: body.active ?? true,
          });
          return HttpServerResponse.jsonUnsafe(formatSystemHook(hook), { status: 201 });
        }),
      ),
    );

    yield* router.add("PATCH", "/api/v1/admin/hooks/:id", (req) =>
      handleFactory(
        Effect.gen(function* () {
          yield* authenticateActor(req, { requireAdmin: true, allowSudo: false });
          const params = yield* HttpRouter.params;
          const body = yield* decodeOptionalJsonBody(req, PatchSystemHookSchema);
          const hook = yield* forge.updateSystemWebhook(params.id ?? "", {
            url: body.config?.url,
            events: body.events,
            secret: body.config?.secret,
            active: body.active,
          });
          return HttpServerResponse.jsonUnsafe(formatSystemHook(hook));
        }),
      ),
    );

    // -------------------------------------------------------------------------
    // Git over HTTP (supports .git suffix, Basic auth, private repos & protection)
    // -------------------------------------------------------------------------
    yield* router.add("GET", "/:owner/:repo/info/refs", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const service = queryParam(req, "service");
          if (service !== "git-upload-pack" && service !== "git-receive-pack") {
            return HttpServerResponse.text("Unsupported or missing git service", { status: 400 });
          }
          const repo = yield* forge.getRepo(owner, repoName);
          const requiredPerm = service === "git-receive-pack" ? "write" : "read";
          if (service === "git-receive-pack" || repo.isPrivate) {
            const caller = yield* authenticateCaller(req);
            const allowed = yield* forge.checkRepoAccess(
              owner,
              repoName,
              caller.username,
              requiredPerm,
            );
            if (!allowed) {
              return yield* new ForgeForbiddenError({
                message: `User "${caller.username}" lacks ${requiredPerm} access to "${owner}/${repoName}"`,
              });
            }
          }
          const protocolVersion = parseGitProtocolHeader(req.headers["git-protocol"]);
          const res = yield* forge.gitInfoRefs(owner, repoName, service as GitSmartService, {
            protocolVersion,
          });
          return HttpServerResponse.uint8Array(res.body, {
            contentType: res.contentType,
            headers: { "cache-control": "no-cache" },
          });
        }),
      ),
    );

    yield* router.add("POST", "/:owner/:repo/git-upload-pack", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          const repo = yield* forge.getRepo(owner, repoName);
          if (repo.isPrivate) {
            const caller = yield* authenticateCaller(req);
            const allowed = yield* forge.checkRepoAccess(owner, repoName, caller.username, "read");
            if (!allowed) {
              return yield* new ForgeForbiddenError({
                message: `User "${caller.username}" lacks read access to "${owner}/${repoName}"`,
              });
            }
          }
          const body = yield* readBytesBody(req);
          const protocolVersion = parseGitProtocolHeader(req.headers["git-protocol"]);
          const res = yield* forge.gitUploadPack(owner, repoName, body, { protocolVersion });
          return HttpServerResponse.uint8Array(res.body, {
            contentType: res.contentType,
            headers: { "cache-control": "no-cache" },
          });
        }),
      ),
    );

    yield* router.add("POST", "/:owner/:repo/git-receive-pack", (req) =>
      handleFactory(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = stripGitSuffix(params.repo ?? "");
          yield* forge.getRepo(owner, repoName);
          const caller = yield* authenticateCaller(req);
          const allowed = yield* forge.checkRepoAccess(owner, repoName, caller.username, "write");
          if (!allowed) {
            return yield* new ForgeForbiddenError({
              message: `User "${caller.username}" lacks write access to "${owner}/${repoName}"`,
            });
          }
          const body = yield* readBytesBody(req);
          const res = yield* forge.gitReceivePack(owner, repoName, body);
          return HttpServerResponse.uint8Array(res.body, {
            contentType: res.contentType,
            headers: { "cache-control": "no-cache" },
          });
        }),
      ),
    );
  }),
);

export const makeFactoryWebHandler = <E>(
  forgeLayer: Layer.Layer<ForgeService, E>,
  extraRoutes?: Layer.Layer<never, E, HttpRouter.HttpRouter | ForgeService>,
) => {
  const routes = extraRoutes
    ? Layer.merge(FactoryApiRoutesLive, extraRoutes)
    : FactoryApiRoutesLive;
  return HttpRouter.toWebHandler(routes.pipe(Layer.provide(forgeLayer)));
};
