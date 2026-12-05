import {
  type ArchiveFormat,
  type AuditActorType,
  type CommitStatusState,
  type ForgeError,
  ForgeService,
  ForgeValidationError,
  LfsService,
  type MergeStrategy,
  type PermissionLevel,
  type PullRequestReviewState,
} from "@effect-forge/core";
import {
  diffCommit,
  diffTrees,
  GitBackend,
  type GitSmartService,
  parseGitProtocolHeader,
} from "@effect-forge/git";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  authenticateRequest,
  enforceRepoReadAuth,
  enforceRepoWriteAuth,
  enforceWriteAuth,
  resolveAuthContext,
} from "./AuthMiddleware.js";

const errorToResponse = (err: ForgeError): HttpServerResponse.HttpServerResponse => {
  switch (err._tag) {
    case "ForgeNotFoundError":
    case "GitObjectNotFoundError":
    case "GitRefNotFoundError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: JSON.stringify(err) },
        { status: 404 },
      );
    case "ForgeConflictError":
    case "GitRefConflictError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: JSON.stringify(err) },
        { status: 409 },
      );
    case "ForgeUnauthorizedError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: err.message },
        {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="effect-forge"' },
        },
      );
    case "ForgeForbiddenError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: err.message },
        { status: 403 },
      );
    case "ForgeValidationError":
    case "GitProtocolError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: err.message },
        { status: 400 },
      );
    default:
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: "Internal forge error" },
        { status: 500 },
      );
  }
};

const handleForge = <R>(
  eff: Effect.Effect<HttpServerResponse.HttpServerResponse, ForgeError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  Effect.catch(eff, (err) => Effect.succeed(errorToResponse(err)));

const readJsonBody = <T extends Record<string, unknown>>(
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<T, never> =>
  req.json.pipe(
    Effect.map((v) => (typeof v === "object" && v !== null ? (v as T) : ({} as T))),
    Effect.catch(() => Effect.succeed({} as T)),
  );

const readBytesBody = (
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Uint8Array, never> =>
  req.arrayBuffer.pipe(
    Effect.map((buf) => new Uint8Array(buf)),
    Effect.catch(() => Effect.succeed(new Uint8Array(0))),
  );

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

/**
 * Registers all Forgejo-compatible REST API routes, Git Smart HTTP (v1 & v2) routes,
 * and Git LFS Batch API routes onto an Effect `HttpRouter`.
 */
export const ForgeRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const forge = yield* ForgeService;
    const authCtx = yield* resolveAuthContext;
    const maybeGit = yield* Effect.serviceOption(GitBackend);
    const maybeLfs = yield* Effect.serviceOption(LfsService);

    // Health & Version
    yield* router.add(
      "GET",
      "/healthz",
      Effect.sync(() =>
        HttpServerResponse.jsonUnsafe({
          status: "ok",
          service: "effect-forge",
          timestamp: new Date().toISOString(),
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/v1/version",
      HttpServerResponse.jsonUnsafe({ name: "effect-forge", version: "0.1.0" }),
    );

    // Users
    yield* router.add(
      "GET",
      "/api/v1/users",
      handleForge(Effect.map(forge.listUsers(), (users) => HttpServerResponse.jsonUnsafe(users))),
    );

    yield* router.add("POST", "/api/v1/users", (req) =>
      handleForge(
        Effect.gen(function* () {
          yield* enforceWriteAuth(req, authCtx);
          const body = yield* readJsonBody<{
            username: string;
            email: string;
            displayName?: string | undefined;
            isAdmin?: boolean | undefined;
          }>(req);
          const user = yield* forge.createUser({
            username: body.username,
            email: body.email,
            displayName: body.displayName,
            isAdmin: body.isAdmin,
          });
          return HttpServerResponse.jsonUnsafe(user, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/users/:username", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const user = yield* forge.getUser(params.username ?? "");
          return HttpServerResponse.jsonUnsafe(user);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/users/:username/tokens", (req) =>
      handleForge(
        Effect.gen(function* () {
          if (Option.isNone(authCtx.auth)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "AuthNotConfigured", message: "AuthService is not configured" },
              { status: 501 },
            );
          }
          yield* authenticateRequest(req, false, authCtx);
          const params = yield* HttpRouter.params;
          const user = yield* forge.getUser(params.username ?? "");
          const body = yield* readJsonBody<{
            name?: string | undefined;
            scopes?: ReadonlyArray<string> | undefined;
          }>(req);
          const minted = yield* authCtx.auth.value.createToken(
            user.id,
            body.name ?? "api-token",
            body.scopes,
          );
          return HttpServerResponse.jsonUnsafe(minted, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/users/:owner/repos", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const repos = yield* forge.listReposByOwner(params.owner ?? "");
          return HttpServerResponse.jsonUnsafe(repos);
        }),
      ),
    );

    // Organizations & Teams
    yield* router.add(
      "GET",
      "/api/v1/orgs",
      handleForge(Effect.map(forge.listOrgs(), (orgs) => HttpServerResponse.jsonUnsafe(orgs))),
    );

    yield* router.add("POST", "/api/v1/orgs", (req) =>
      handleForge(
        Effect.gen(function* () {
          yield* enforceWriteAuth(req, authCtx);
          const body = yield* readJsonBody<{
            name: string;
            displayName?: string | undefined;
            description?: string | undefined;
          }>(req);
          const org = yield* forge.createOrg({
            name: body.name,
            displayName: body.displayName,
            description: body.description,
          });
          return HttpServerResponse.jsonUnsafe(org, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/orgs/:org", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const org = yield* forge.getOrg(params.org ?? "");
          return HttpServerResponse.jsonUnsafe(org);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/orgs/:org/teams", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const teams = yield* forge.listTeams(params.org ?? "");
          return HttpServerResponse.jsonUnsafe(teams);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/orgs/:org/teams", (req) =>
      handleForge(
        Effect.gen(function* () {
          yield* enforceWriteAuth(req, authCtx);
          const params = yield* HttpRouter.params;
          const body = yield* readJsonBody<{
            name: string;
            description?: string | undefined;
            permission?: PermissionLevel | undefined;
          }>(req);
          const team = yield* forge.createTeam(params.org ?? "", {
            name: body.name,
            description: body.description,
            permission: body.permission,
          });
          return HttpServerResponse.jsonUnsafe(team, { status: 201 });
        }),
      ),
    );

    yield* router.add("PUT", "/api/v1/orgs/:org/teams/:team/members/:username", (req) =>
      handleForge(
        Effect.gen(function* () {
          yield* enforceWriteAuth(req, authCtx);
          const params = yield* HttpRouter.params;
          const team = yield* forge.addTeamMember(
            params.org ?? "",
            params.team ?? "",
            params.username ?? "",
          );
          return HttpServerResponse.jsonUnsafe(team);
        }),
      ),
    );

    // Repositories
    yield* router.add("POST", "/api/v1/repos/provision", (req) =>
      handleForge(
        Effect.gen(function* () {
          yield* enforceWriteAuth(req, authCtx);
          const body = yield* readJsonBody<{
            owner: string;
            name: string;
            description?: string | undefined;
            defaultBranch?: string | undefined;
            isPrivate?: boolean | undefined;
            files?: Readonly<Record<string, string>> | undefined;
            author?:
              | {
                  name: string;
                  email: string;
                  timestamp?: number | undefined;
                  timezone?: string | undefined;
                }
              | undefined;
            commitMessage?: string | undefined;
          }>(req);
          const result = yield* forge.provisionRepo({
            owner: body.owner,
            name: body.name,
            description: body.description,
            defaultBranch: body.defaultBranch,
            isPrivate: body.isPrivate,
            files: body.files ?? {},
            author: body.author
              ? {
                  name: body.author.name,
                  email: body.author.email,
                  timestamp: body.author.timestamp ?? Math.floor(Date.now() / 1000),
                  timezone: body.author.timezone ?? "+0000",
                }
              : undefined,
            commitMessage: body.commitMessage,
          });
          return HttpServerResponse.jsonUnsafe(result, { status: 201 });
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos", (req) =>
      handleForge(
        Effect.gen(function* () {
          yield* enforceWriteAuth(req, authCtx);
          const body = yield* readJsonBody<{
            owner: string;
            name: string;
            description?: string | undefined;
            defaultBranch?: string | undefined;
            isPrivate?: boolean | undefined;
            autoInit?: boolean | undefined;
          }>(req);
          const repo = yield* forge.createRepo(body);
          return HttpServerResponse.jsonUnsafe(repo, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const repo = yield* forge.getRepo(params.owner ?? "", params.repo ?? "");
          yield* enforceRepoReadAuth(req, repo, authCtx);
          return HttpServerResponse.jsonUnsafe(repo);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/branches", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const branches = yield* forge.listBranches(owner, repoName);
          return HttpServerResponse.jsonUnsafe(branches);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/commits/:oid/statuses", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const statuses = yield* forge.listCommitStatuses(owner, repoName, params.oid ?? "");
          return HttpServerResponse.jsonUnsafe(statuses);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/commits/:oid/statuses", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            context: string;
            state: CommitStatusState;
            description?: string | undefined;
            targetUrl?: string | null | undefined;
          }>(req);
          const status = yield* forge.setCommitStatus(owner, repoName, params.oid ?? "", body);
          return HttpServerResponse.jsonUnsafe(status, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/commits/:oid/diff", (req) =>
      handleForge(
        Effect.gen(function* () {
          if (Option.isNone(maybeGit)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "GitBackendNotConfigured", message: "GitBackend is required for diffs" },
              { status: 501 },
            );
          }
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const diffs = yield* diffCommit(repo.id, params.oid ?? "HEAD").pipe(
            Effect.provideService(GitBackend, maybeGit.value),
          );
          return HttpServerResponse.jsonUnsafe(diffs);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/commits/:ref", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const limitRaw = queryParam(req, "limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
          const commits = yield* forge.listCommits(
            owner,
            repoName,
            params.ref ?? "HEAD",
            Number.isNaN(limit) ? 50 : limit,
          );
          return HttpServerResponse.jsonUnsafe(commits);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/tree/:ref", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const subpath = queryParam(req, "path");
          const entries = yield* forge.listTree(owner, repoName, params.ref ?? "HEAD", subpath);
          return HttpServerResponse.jsonUnsafe(entries);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/blob/:ref", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const filePath = queryParam(req, "path") ?? "";
          const data = yield* forge.readFile(owner, repoName, params.ref ?? "HEAD", filePath);
          return HttpServerResponse.uint8Array(data, {
            contentType: "application/octet-stream",
          });
        }),
      ),
    );

    // Source Archive Download
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/archive/:ref", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);

          const rawRef = params.ref ?? "HEAD";
          const formatParam = queryParam(req, "format");
          let ref = rawRef;
          let format: ArchiveFormat = "tar.gz";

          if (rawRef.endsWith(".tar.gz")) {
            ref = rawRef.slice(0, -".tar.gz".length);
            format = "tar.gz";
          } else if (rawRef.endsWith(".zip")) {
            ref = rawRef.slice(0, -".zip".length);
            format = "zip";
          } else if (formatParam === "tar.gz" || formatParam === "zip") {
            format = formatParam;
          } else if (formatParam !== undefined) {
            return HttpServerResponse.jsonUnsafe(
              {
                error: "ForgeValidationError",
                message: `Unsupported archive format "${formatParam}"`,
              },
              { status: 400 },
            );
          }

          const archive = yield* forge.exportArchive(owner, repoName, ref, format);
          return HttpServerResponse.uint8Array(archive.data, {
            contentType: archive.contentType,
            headers: {
              "content-disposition": `attachment; filename="${archive.filename}"`,
            },
          });
        }),
      ),
    );

    // Branch Protections
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/branch_protections", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const rules = yield* forge.listBranchProtections(owner, repoName);
          return HttpServerResponse.jsonUnsafe(rules);
        }),
      ),
    );

    yield* router.add("PUT", "/api/v1/repos/:owner/:repo/branch_protections", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            branchPattern: string;
            requireApprovals?: number | undefined;
            allowForcePush?: boolean | undefined;
          }>(req);
          const rule = yield* forge.setBranchProtection(owner, repoName, body);
          return HttpServerResponse.jsonUnsafe(rule);
        }),
      ),
    );

    // Repository Collaborators
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/collaborators", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const collaborators = yield* forge.listCollaborators(owner, repoName);
          return HttpServerResponse.jsonUnsafe(collaborators);
        }),
      ),
    );

    yield* router.add("PUT", "/api/v1/repos/:owner/:repo/collaborators/:username", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            permission?: PermissionLevel | undefined;
          }>(req);
          const collaborator = yield* forge.addCollaborator(
            owner,
            repoName,
            params.username ?? "",
            body.permission,
          );
          return HttpServerResponse.jsonUnsafe(collaborator);
        }),
      ),
    );

    // Releases & Release Assets
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/releases", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const releases = yield* forge.listReleases(owner, repoName);
          return HttpServerResponse.jsonUnsafe(releases);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/releases", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            tagName: string;
            title: string;
            body?: string | undefined;
            draft?: boolean | undefined;
            prerelease?: boolean | undefined;
            authorUsername: string;
          }>(req);
          const release = yield* forge.createRelease(owner, repoName, body);
          return HttpServerResponse.jsonUnsafe(release, { status: 201 });
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/releases/:id/assets", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const releaseId = params.id ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);

          const assetName = queryParam(req, "name");
          if (assetName) {
            const data = yield* readBytesBody(req);
            const contentType = req.headers["content-type"] ?? "application/octet-stream";
            const asset = yield* forge.uploadReleaseAsset(owner, repoName, releaseId, {
              name: assetName,
              contentType,
              data,
            });
            return HttpServerResponse.jsonUnsafe(asset, { status: 201 });
          }

          const body = yield* readJsonBody<{
            name?: string | undefined;
            contentType?: string | undefined;
            content?: string | undefined;
          }>(req);
          if (!body.name) {
            return yield* new ForgeValidationError({
              message: "Release asset name is required (pass ?name=... query parameter)",
            });
          }
          const data = new TextEncoder().encode(body.content ?? "");
          const asset = yield* forge.uploadReleaseAsset(owner, repoName, releaseId, {
            name: body.name,
            contentType: body.contentType,
            data,
          });
          return HttpServerResponse.jsonUnsafe(asset, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/releases/:id/assets/:name", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const releaseId = params.id ?? "";
          const assetName = params.name ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const { asset, data } = yield* forge.downloadReleaseAsset(
            owner,
            repoName,
            releaseId,
            assetName,
          );
          return HttpServerResponse.uint8Array(data, {
            contentType: asset.contentType,
            headers: {
              "content-disposition": `attachment; filename="${asset.name}"`,
            },
          });
        }),
      ),
    );

    // Encrypted Secrets (metadata only on GET; plaintext values are never returned)
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/secrets", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const env = queryParam(req, "environment");
          const secrets = yield* forge.listSecretNames(owner, repoName, env);
          return HttpServerResponse.jsonUnsafe(secrets);
        }),
      ),
    );

    yield* router.add("PUT", "/api/v1/repos/:owner/:repo/secrets/:name", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const secretName = params.name ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          const maybeUser = yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            value?: string | undefined;
            environment?: string | null | undefined;
            actor?: string | undefined;
            actorType?: AuditActorType | undefined;
          }>(req);
          if (typeof body.value !== "string") {
            return yield* new ForgeValidationError({
              message: "Secret value must be a string",
            });
          }
          const meta = yield* forge.setSecret(owner, repoName, secretName, body.value, {
            environment: body.environment,
            actor:
              body.actor ?? Option.map(maybeUser, (u) => u.username).pipe(Option.getOrUndefined),
            actorType: body.actorType,
          });
          return HttpServerResponse.jsonUnsafe(meta);
        }),
      ),
    );

    yield* router.add("DELETE", "/api/v1/repos/:owner/:repo/secrets/:name", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const secretName = params.name ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const env = queryParam(req, "environment");
          yield* forge.deleteSecret(owner, repoName, secretName, env);
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
    );

    // Environments
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/environments", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const envs = yield* forge.listEnvironments(owner, repoName);
          return HttpServerResponse.jsonUnsafe(envs);
        }),
      ),
    );

    yield* router.add("PUT", "/api/v1/repos/:owner/:repo/environments/:envName", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const envName = params.envName ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            requireApproval?: boolean | undefined;
            reviewers?: ReadonlyArray<string> | undefined;
          }>(req);
          const env = yield* forge.upsertEnvironment(owner, repoName, {
            name: envName,
            requireApproval: body.requireApproval,
            reviewers: body.reviewers,
          });
          return HttpServerResponse.jsonUnsafe(env);
        }),
      ),
    );

    // Deployments
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/deployments", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const env = queryParam(req, "environment");
          const deployments = yield* forge.listDeployments(owner, repoName, env);
          return HttpServerResponse.jsonUnsafe(deployments);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/deployments", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          const maybeUser = yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            environment: string;
            ref?: string | undefined;
            commitOid?: string | undefined;
            requestedBy?: string | undefined;
            actorType?: AuditActorType | undefined;
            summary?: string | undefined;
          }>(req);
          const deployment = yield* forge.createDeployment(owner, repoName, {
            environment: body.environment,
            ref: body.ref,
            commitOid: body.commitOid,
            requestedBy:
              body.requestedBy ??
              Option.map(maybeUser, (u) => u.username).pipe(Option.getOrElse(() => "system")),
            actorType: body.actorType,
            summary: body.summary,
          });
          return HttpServerResponse.jsonUnsafe(deployment, { status: 201 });
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/deployments/:id/approve", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const id = params.id ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          const maybeUser = yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            approver?: string | undefined;
            summary?: string | undefined;
          }>(req);
          const approver =
            body.approver ??
            Option.map(maybeUser, (u) => u.username).pipe(Option.getOrElse(() => "admin"));
          const deployment = yield* forge.approveDeployment(
            owner,
            repoName,
            id,
            approver,
            body.summary !== undefined ? { summary: body.summary } : undefined,
          );
          return HttpServerResponse.jsonUnsafe(deployment);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/deployments/:id/rollback", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const id = params.id ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          const maybeUser = yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            actor?: string | undefined;
            summary?: string | undefined;
          }>(req);
          const actor =
            body.actor ??
            Option.map(maybeUser, (u) => u.username).pipe(Option.getOrElse(() => "admin"));
          const deployment = yield* forge.rollbackDeployment(
            owner,
            repoName,
            id,
            actor,
            body.summary !== undefined ? { summary: body.summary } : undefined,
          );
          return HttpServerResponse.jsonUnsafe(deployment);
        }),
      ),
    );

    // Immutable Audit Log
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/audit", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const limitRaw = queryParam(req, "limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
          const entries = yield* forge.listAuditLogs(
            owner,
            repoName,
            limit !== undefined && !Number.isNaN(limit) ? limit : undefined,
          );
          return HttpServerResponse.jsonUnsafe(entries);
        }),
      ),
    );

    // Issues
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/issues", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const state = queryParam(req, "state") as "open" | "closed" | undefined;
          const issues = yield* forge.listIssues(owner, repoName, state);
          return HttpServerResponse.jsonUnsafe(issues);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/issues", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            title: string;
            body?: string | undefined;
            authorUsername: string;
            labels?: ReadonlyArray<string> | undefined;
          }>(req);
          const issue = yield* forge.createIssue(owner, repoName, body);
          return HttpServerResponse.jsonUnsafe(issue, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/issues/:number", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const issue = yield* forge.getIssue(
            owner,
            repoName,
            Number.parseInt(params.number ?? "0", 10),
          );
          return HttpServerResponse.jsonUnsafe(issue);
        }),
      ),
    );

    yield* router.add("PATCH", "/api/v1/repos/:owner/:repo/issues/:number", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            title?: string | undefined;
            body?: string | undefined;
            state?: "open" | "closed" | undefined;
            labels?: ReadonlyArray<string> | undefined;
          }>(req);
          const issue = yield* forge.updateIssue(
            owner,
            repoName,
            Number.parseInt(params.number ?? "0", 10),
            body,
          );
          return HttpServerResponse.jsonUnsafe(issue);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/issues/:number/comments", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const comments = yield* forge.listComments(
            owner,
            repoName,
            "issue",
            Number.parseInt(params.number ?? "0", 10),
          );
          return HttpServerResponse.jsonUnsafe(comments);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/issues/:number/comments", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{ authorUsername: string; body: string }>(req);
          const comment = yield* forge.addComment(
            owner,
            repoName,
            "issue",
            Number.parseInt(params.number ?? "0", 10),
            body.authorUsername,
            body.body,
          );
          return HttpServerResponse.jsonUnsafe(comment, { status: 201 });
        }),
      ),
    );

    // Pull Requests
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/pulls", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const state = queryParam(req, "state") as "open" | "closed" | "merged" | undefined;
          const pulls = yield* forge.listPullRequests(owner, repoName, state);
          return HttpServerResponse.jsonUnsafe(pulls);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            title: string;
            body?: string | undefined;
            authorUsername: string;
            headRef: string;
            baseRef?: string | undefined;
          }>(req);
          const pr = yield* forge.createPullRequest(owner, repoName, body);
          return HttpServerResponse.jsonUnsafe(pr, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/pulls/:number", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const pr = yield* forge.getPullRequest(
            owner,
            repoName,
            Number.parseInt(params.number ?? "0", 10),
          );
          return HttpServerResponse.jsonUnsafe(pr);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/pulls/:number/diff", (req) =>
      handleForge(
        Effect.gen(function* () {
          if (Option.isNone(maybeGit)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "GitBackendNotConfigured", message: "GitBackend is required for diffs" },
              { status: 501 },
            );
          }
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const pr = yield* forge.getPullRequest(
            owner,
            repoName,
            Number.parseInt(params.number ?? "0", 10),
          );
          const diffs = yield* diffTrees(repo.id, pr.baseRef, pr.headRef).pipe(
            Effect.provideService(GitBackend, maybeGit.value),
          );
          return HttpServerResponse.jsonUnsafe(diffs);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/pulls/:number/reviews", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const reviews = yield* forge.listPullRequestReviews(
            owner,
            repoName,
            Number.parseInt(params.number ?? "0", 10),
          );
          return HttpServerResponse.jsonUnsafe(reviews);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls/:number/reviews", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            authorUsername: string;
            state: PullRequestReviewState;
            body?: string | undefined;
          }>(req);
          const review = yield* forge.addPullRequestReview(
            owner,
            repoName,
            Number.parseInt(params.number ?? "0", 10),
            body,
          );
          return HttpServerResponse.jsonUnsafe(review, { status: 201 });
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls/:number/merge", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const body = yield* readJsonBody<{
            name?: string | undefined;
            email?: string | undefined;
            strategy?: MergeStrategy | undefined;
          }>(req);
          const result = yield* forge.mergePullRequest(
            owner,
            repoName,
            Number.parseInt(params.number ?? "0", 10),
            {
              name: body.name ?? "effect-forge",
              email: body.email ?? "merge@effect-forge.local",
              timestamp: Math.floor(Date.now() / 1000),
              timezone: "+0000",
            },
            body.strategy ? { strategy: body.strategy } : undefined,
          );
          return HttpServerResponse.jsonUnsafe(result);
        }),
      ),
    );

    // Git LFS Batch API
    yield* router.add("POST", "/:owner/:repo/info/lfs/objects/batch", (req) =>
      handleForge(
        Effect.gen(function* () {
          if (Option.isNone(maybeLfs)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "LfsNotConfigured", message: "LfsService is not configured" },
              { status: 501 },
            );
          }
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          const body = yield* readJsonBody<{
            operation: "download" | "upload";
            objects?: ReadonlyArray<{ oid: string; size: number }> | undefined;
          }>(req);
          if (body.operation === "upload") {
            yield* enforceRepoWriteAuth(req, repo, authCtx);
          } else {
            yield* enforceRepoReadAuth(req, repo, authCtx);
          }
          const baseUrl = `${requestOrigin(req)}/${owner}/${repoName}/info/lfs/objects`;
          const batchRes = yield* maybeLfs.value.batch({
            repoId: repo.id,
            operation: body.operation,
            objects: body.objects ?? [],
            baseUrl,
          });
          return HttpServerResponse.jsonUnsafe(batchRes, {
            contentType: "application/vnd.git-lfs+json",
          });
        }),
      ),
    );

    yield* router.add("PUT", "/:owner/:repo/info/lfs/objects/:oid", (req) =>
      handleForge(
        Effect.gen(function* () {
          if (Option.isNone(maybeLfs)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "LfsNotConfigured", message: "LfsService is not configured" },
              { status: 501 },
            );
          }
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
          const bytes = yield* readBytesBody(req);
          yield* maybeLfs.value.putObject(repo.id, params.oid ?? "", bytes);
          return HttpServerResponse.empty({ status: 200 });
        }),
      ),
    );

    yield* router.add("GET", "/:owner/:repo/info/lfs/objects/:oid", (req) =>
      handleForge(
        Effect.gen(function* () {
          if (Option.isNone(maybeLfs)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "LfsNotConfigured", message: "LfsService is not configured" },
              { status: 501 },
            );
          }
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
          const bytes = yield* maybeLfs.value.getObject(repo.id, params.oid ?? "");
          return HttpServerResponse.uint8Array(bytes, {
            contentType: "application/octet-stream",
          });
        }),
      ),
    );

    // Git Smart HTTP Protocol (v1 & v2)
    yield* router.add("GET", "/:owner/:repo/info/refs", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const service = queryParam(req, "service");
          if (service !== "git-upload-pack" && service !== "git-receive-pack") {
            return HttpServerResponse.text("Unsupported or missing git service", { status: 400 });
          }
          const repo = yield* forge.getRepo(owner, repoName);
          if (service === "git-receive-pack") {
            yield* enforceRepoWriteAuth(req, repo, authCtx);
          } else {
            yield* enforceRepoReadAuth(req, repo, authCtx);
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
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoReadAuth(req, repo, authCtx);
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
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";
          const repo = yield* forge.getRepo(owner, repoName);
          yield* enforceRepoWriteAuth(req, repo, authCtx);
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

export const makeForgeWebHandler = <E>(
  forgeLayer: Layer.Layer<ForgeService, E>,
  extraRoutes?: Layer.Layer<never, E, HttpRouter.HttpRouter | ForgeService>,
) => {
  const routes = extraRoutes ? Layer.merge(ForgeRoutesLive, extraRoutes) : ForgeRoutesLive;
  return HttpRouter.toWebHandler(routes.pipe(Layer.provide(forgeLayer)));
};
