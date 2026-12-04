import { type ForgeError, ForgeService } from "@effect-forge/core";
import type { GitSmartService } from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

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
        { status: 401 },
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

/**
 * Registers all Forgejo-compatible REST API routes and Git Smart HTTP routes
 * onto an Effect `HttpRouter`.
 */
export const ForgeRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const forge = yield* ForgeService;

    // Health & Version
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
          const body = yield* readJsonBody<{
            username: string;
            email: string;
            displayName?: string;
            isAdmin?: boolean;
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

    yield* router.add("GET", "/api/v1/users/:owner/repos", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const repos = yield* forge.listReposByOwner(params.owner ?? "");
          return HttpServerResponse.jsonUnsafe(repos);
        }),
      ),
    );

    // Repositories
    yield* router.add("POST", "/api/v1/repos", (req) =>
      handleForge(
        Effect.gen(function* () {
          const body = yield* readJsonBody<{
            owner: string;
            name: string;
            description?: string;
            defaultBranch?: string;
            isPrivate?: boolean;
            autoInit?: boolean;
          }>(req);
          const repo = yield* forge.createRepo(body);
          return HttpServerResponse.jsonUnsafe(repo, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const repo = yield* forge.getRepo(params.owner ?? "", params.repo ?? "");
          return HttpServerResponse.jsonUnsafe(repo);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/branches", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const branches = yield* forge.listBranches(params.owner ?? "", params.repo ?? "");
          return HttpServerResponse.jsonUnsafe(branches);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/commits/:ref", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const limitRaw = queryParam(req, "limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
          const commits = yield* forge.listCommits(
            params.owner ?? "",
            params.repo ?? "",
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
          const subpath = queryParam(req, "path");
          const entries = yield* forge.listTree(
            params.owner ?? "",
            params.repo ?? "",
            params.ref ?? "HEAD",
            subpath,
          );
          return HttpServerResponse.jsonUnsafe(entries);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/blob/:ref", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const filePath = queryParam(req, "path") ?? "";
          const data = yield* forge.readFile(
            params.owner ?? "",
            params.repo ?? "",
            params.ref ?? "HEAD",
            filePath,
          );
          return HttpServerResponse.uint8Array(data, {
            contentType: "application/octet-stream",
          });
        }),
      ),
    );

    // Issues
    yield* router.add("GET", "/api/v1/repos/:owner/:repo/issues", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const state = queryParam(req, "state") as "open" | "closed" | undefined;
          const issues = yield* forge.listIssues(params.owner ?? "", params.repo ?? "", state);
          return HttpServerResponse.jsonUnsafe(issues);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/issues", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const body = yield* readJsonBody<{
            title: string;
            body?: string;
            authorUsername: string;
            labels?: ReadonlyArray<string>;
          }>(req);
          const issue = yield* forge.createIssue(params.owner ?? "", params.repo ?? "", body);
          return HttpServerResponse.jsonUnsafe(issue, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/issues/:number", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const issue = yield* forge.getIssue(
            params.owner ?? "",
            params.repo ?? "",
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
          const body = yield* readJsonBody<{
            title?: string;
            body?: string;
            state?: "open" | "closed";
            labels?: ReadonlyArray<string>;
          }>(req);
          const issue = yield* forge.updateIssue(
            params.owner ?? "",
            params.repo ?? "",
            Number.parseInt(params.number ?? "0", 10),
            body,
          );
          return HttpServerResponse.jsonUnsafe(issue);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/issues/:number/comments", () =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const comments = yield* forge.listComments(
            params.owner ?? "",
            params.repo ?? "",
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
          const body = yield* readJsonBody<{ authorUsername: string; body: string }>(req);
          const comment = yield* forge.addComment(
            params.owner ?? "",
            params.repo ?? "",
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
          const state = queryParam(req, "state") as "open" | "closed" | "merged" | undefined;
          const pulls = yield* forge.listPullRequests(params.owner ?? "", params.repo ?? "", state);
          return HttpServerResponse.jsonUnsafe(pulls);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const body = yield* readJsonBody<{
            title: string;
            body?: string;
            authorUsername: string;
            headRef: string;
            baseRef?: string;
          }>(req);
          const pr = yield* forge.createPullRequest(params.owner ?? "", params.repo ?? "", body);
          return HttpServerResponse.jsonUnsafe(pr, { status: 201 });
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/pulls/:number/merge", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const body = yield* readJsonBody<{ name?: string; email?: string }>(req);
          const result = yield* forge.mergePullRequest(
            params.owner ?? "",
            params.repo ?? "",
            Number.parseInt(params.number ?? "0", 10),
            {
              name: body.name ?? "effect-forge",
              email: body.email ?? "merge@effect-forge.local",
              timestamp: Math.floor(Date.now() / 1000),
              timezone: "+0000",
            },
          );
          return HttpServerResponse.jsonUnsafe(result);
        }),
      ),
    );

    // Git Smart HTTP Protocol
    yield* router.add("GET", "/:owner/:repo/info/refs", (req) =>
      handleForge(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const service = queryParam(req, "service");
          if (service !== "git-upload-pack" && service !== "git-receive-pack") {
            return HttpServerResponse.text("Unsupported or missing git service", { status: 400 });
          }
          const res = yield* forge.gitInfoRefs(
            params.owner ?? "",
            params.repo ?? "",
            service as GitSmartService,
          );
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
          const body = yield* readBytesBody(req);
          const res = yield* forge.gitUploadPack(params.owner ?? "", params.repo ?? "", body);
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
          const body = yield* readBytesBody(req);
          const res = yield* forge.gitReceivePack(params.owner ?? "", params.repo ?? "", body);
          return HttpServerResponse.uint8Array(res.body, {
            contentType: res.contentType,
            headers: { "cache-control": "no-cache" },
          });
        }),
      ),
    );
  }),
);

export const makeForgeWebHandler = <E>(forgeLayer: Layer.Layer<ForgeService, E>) =>
  HttpRouter.toWebHandler(ForgeRoutesLive.pipe(Layer.provide(forgeLayer)));
