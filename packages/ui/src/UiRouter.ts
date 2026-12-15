import { ActionsService, type ActionsStorageError, type WorkflowRun } from "@effect-forge/actions";
import { type AgentError, AgentService } from "@effect-forge/agents";
import {
  evaluateGate,
  type ForgeError,
  ForgeService,
  type ForgeServiceShape,
  formatGateBlocker,
  type PullRequestReviewState,
} from "@effect-forge/core";
import { Clock, Effect } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  ActionRunDetailPageComponent,
  ActionsListPageComponent,
  type WorkflowRunView,
} from "./ActionsPage.js";
import { AgentSessionPageComponent, AgentsListPageComponent } from "./AgentsPage.js";
import {
  CommitsPageComponent,
  type CommitView,
  computeUnifiedDiff,
  type DiffFileView,
} from "./CommitsPage.js";
import { DeploymentsPageComponent } from "./DeploymentsPage.js";
import {
  EditFilePageComponent,
  LoginPageComponent,
  NewIssuePageComponent,
  NewRepoPageComponent,
} from "./FormsPage.js";
import { HomePageComponent } from "./HomePage.js";
import { IssueDetailPageComponent, IssuesListPageComponent } from "./IssuesPage.js";
import { ErrorPageComponent, renderPage } from "./Layout.js";
import { PullDetailPageComponent, PullsListPageComponent } from "./PullsPage.js";
import { BlobPageComponent, RepoPageComponent } from "./RepoPage.js";
import { ZooPageComponent } from "./ZooPage.js";
import {
  clearSessionCookie,
  createSessionCookie,
  readSessionUsername,
  resolveSessionSecret,
} from "./Session.js";

const textDecoder = new TextDecoder("utf-8", { fatal: false });

const queryParam = (req: HttpServerRequest.HttpServerRequest, key: string): string | undefined => {
  const url = new URL(req.url, "http://localhost");
  return url.searchParams.get(key) ?? undefined;
};

const readFormBody = (
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Record<string, string>> =>
  req.text.pipe(
    Effect.map((raw) => {
      const result: Record<string, string> = {};
      const params = new URLSearchParams(raw);
      for (const [k, v] of params.entries()) {
        result[k] = v;
      }
      return result;
    }),
    Effect.catch(() => Effect.succeed({} as Record<string, string>)),
  );

const htmlResponse = (html: string, status = 200): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(html, { status, contentType: "text/html; charset=utf-8" });

const redirectResponse = (
  location: string,
  headers?: Readonly<Record<string, string>>,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 303,
    headers: { location, ...headers },
  });

const isBinaryBytes = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const shortBranchName = (refName: string): string =>
  refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : refName;

const hasFormaJson = (
  forge: ForgeServiceShape,
  owner: string,
  repo: string,
  ref: string,
): Effect.Effect<boolean> =>
  forge.readFile(owner, repo, ref, "forma.json").pipe(
    Effect.map(() => true),
    Effect.catch(() => Effect.succeed(false)),
  );

const defaultFormaTemplateFiles = (
  repoName: string,
  template: "forma-starter" | "forma-forms",
): Record<string, string> => {
  const workflow = `name: Forma Check
on: [push, pull_request, workflow_dispatch]
jobs:
  check:
    runs-on: forma
    steps:
      - name: Check Forma project
        uses: forma/check
`;
  if (template === "forma-forms") {
    return {
      "forma.json": JSON.stringify(
        {
          name: repoName,
          version: "0.1.0",
          entry: "src/forms.lisp",
          template: "forma-forms",
        },
        null,
        2,
      ),
      "src/forms.lisp": `; ${repoName} — Forma Forms starter\n(define greeting "Hello from Forma Forms")\ngreeting\n`,
      ".forge/workflows/forma.yml": workflow,
    };
  }
  return {
    "forma.json": JSON.stringify(
      {
        name: repoName,
        version: "0.1.0",
        entry: "src/main.lisp",
        template: "forma-starter",
      },
      null,
      2,
    ),
    "src/main.lisp": `; ${repoName} — Forma Starter\n(define greeting "Hello from Forma")\ngreeting\n`,
    ".forge/workflows/forma.yml": workflow,
  };
};

type UiRouteError = ForgeError | ActionsStorageError | AgentError;

const errorStatus = (err: UiRouteError): { readonly status: number; readonly title: string } => {
  switch (err._tag) {
    case "ForgeNotFoundError":
    case "GitObjectNotFoundError":
    case "GitRefNotFoundError":
    case "AgentNotFoundError":
      return { status: 404, title: "Not Found" };
    case "ForgeConflictError":
    case "GitRefConflictError":
      return { status: 409, title: "Conflict" };
    case "ForgeUnauthorizedError":
      return { status: 401, title: "Unauthorized" };
    case "ForgeForbiddenError":
      return { status: 403, title: "Forbidden" };
    case "ForgeValidationError":
    case "GitProtocolError":
    case "AgentValidationError":
      return { status: 400, title: "Bad Request" };
    default:
      return { status: 500, title: "Internal Server Error" };
  }
};

const errorMessage = (err: UiRouteError): string => {
  if ("message" in err && typeof err.message === "string") {
    return err.message;
  }
  return err._tag;
};

const handleUi = <R>(
  eff: Effect.Effect<HttpServerResponse.HttpServerResponse, UiRouteError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  Effect.catch(eff, (err) => {
    const { status, title } = errorStatus(err);
    return renderPage(ErrorPageComponent, {
      status,
      title,
      message: errorMessage(err),
    }).pipe(Effect.map((html) => htmlResponse(html, status)));
  });

const collectTreeFiles = (
  forge: ForgeServiceShape,
  owner: string,
  repo: string,
  ref: string,
  prefix = "",
): Effect.Effect<Map<string, Uint8Array>, ForgeError> =>
  Effect.gen(function* () {
    const entries = yield* forge.listTree(owner, repo, ref, prefix || undefined);
    const files = new Map<string, Uint8Array>();
    for (const entry of entries) {
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "tree") {
        const sub = yield* collectTreeFiles(forge, owner, repo, ref, fullPath);
        for (const [k, v] of sub) files.set(k, v);
      } else if (entry.kind === "blob") {
        const data = yield* forge.readFile(owner, repo, ref, fullPath);
        files.set(fullPath, data);
      }
    }
    return files;
  });

const diffRefs = (
  forge: ForgeServiceShape,
  owner: string,
  repo: string,
  baseRef: string | undefined,
  headRef: string,
): Effect.Effect<Array<DiffFileView>> =>
  Effect.gen(function* () {
    const baseFiles = baseRef
      ? yield* collectTreeFiles(forge, owner, repo, baseRef).pipe(
          Effect.catch(() => Effect.succeed(new Map<string, Uint8Array>())),
        )
      : new Map<string, Uint8Array>();
    const headFiles = yield* collectTreeFiles(forge, owner, repo, headRef).pipe(
      Effect.catch(() => Effect.succeed(new Map<string, Uint8Array>())),
    );

    const allPaths = Array.from(new Set([...baseFiles.keys(), ...headFiles.keys()])).sort();
    const diffs: Array<DiffFileView> = [];

    for (const filePath of allPaths) {
      const beforeBytes = baseFiles.get(filePath);
      const afterBytes = headFiles.get(filePath);

      if (!beforeBytes && afterBytes) {
        const afterText = isBinaryBytes(afterBytes) ? "" : textDecoder.decode(afterBytes);
        diffs.push({
          path: filePath,
          status: "added",
          unifiedDiff: isBinaryBytes(afterBytes) ? "" : computeUnifiedDiff(filePath, "", afterText),
        });
      } else if (beforeBytes && !afterBytes) {
        const beforeText = isBinaryBytes(beforeBytes) ? "" : textDecoder.decode(beforeBytes);
        diffs.push({
          path: filePath,
          status: "deleted",
          unifiedDiff: isBinaryBytes(beforeBytes)
            ? ""
            : computeUnifiedDiff(filePath, beforeText, ""),
        });
      } else if (beforeBytes && afterBytes) {
        const beforeText = isBinaryBytes(beforeBytes) ? "" : textDecoder.decode(beforeBytes);
        const afterText = isBinaryBytes(afterBytes) ? "" : textDecoder.decode(afterBytes);
        if (beforeText !== afterText) {
          diffs.push({
            path: filePath,
            status: "modified",
            unifiedDiff: computeUnifiedDiff(filePath, beforeText, afterText),
          });
        }
      }
    }

    return diffs;
  });

const renderRepoTree = (
  forge: ForgeServiceShape,
  owner: string,
  repoName: string,
  requestedRef: string | undefined,
  subpath: string,
  currentUser: string | null,
): Effect.Effect<HttpServerResponse.HttpServerResponse, ForgeError> =>
  Effect.gen(function* () {
    const repo = yield* forge.getRepo(owner, repoName);
    const ref = requestedRef ?? repo.defaultBranch;
    const rawBranches = yield* forge.listBranches(owner, repoName);
    const branches = rawBranches.map((b) => shortBranchName(b.name));

    const entries = yield* forge.listTree(owner, repoName, ref, subpath || undefined).pipe(
      Effect.catchIf(
        (err) => err._tag === "GitRefNotFoundError" && subpath === "" && requestedRef === undefined,
        () => Effect.succeed([]),
      ),
    );

    const readmeEntry = entries.find(
      (entry) => entry.kind === "blob" && entry.name.toLowerCase() === "readme.md",
    );
    let readme: string | null = null;
    if (readmeEntry) {
      const readmePath = subpath ? `${subpath}/${readmeEntry.name}` : readmeEntry.name;
      const bytes = yield* forge
        .readFile(owner, repoName, ref, readmePath)
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (bytes && !isBinaryBytes(bytes)) {
        readme = textDecoder.decode(bytes);
      }
    }

    const isFormaRepo =
      (subpath === "" &&
        entries.some((entry) => entry.kind === "blob" && entry.name === "forma.json")) ||
      (subpath !== "" && (yield* hasFormaJson(forge, owner, repoName, ref)));

    const html = yield* renderPage(RepoPageComponent, {
      repo,
      ref,
      subpath,
      branches,
      entries: [...entries],
      readme,
      isFormaRepo,
      currentUser,
    });
    return htmlResponse(html);
  });

/**
 * Registers all effect-forge SSR HTML UI routes and interactive form flows
 * (rendered via `effect/ui`) onto an Effect `HttpRouter`.
 *
 * Mounts:
 * - `GET /`
 * - `GET /login`, `POST /login`, `POST /logout`
 * - `GET /new`, `POST /new`
 * - `GET /:owner/:repo`
 * - `GET /:owner/:repo/tree/:ref`
 * - `GET /:owner/:repo/blob/:ref`
 * - `GET /:owner/:repo/edit/:ref`, `POST /:owner/:repo/edit/:ref`
 * - `GET /:owner/:repo/commits/:ref`
 * - `GET /:owner/:repo/issues`, `GET /:owner/:repo/issues/new`, `POST /:owner/:repo/issues/new`
 * - `GET /:owner/:repo/issues/:number`, `POST /:owner/:repo/issues/:number/comments`, `POST /:owner/:repo/issues/:number/state`
 * - `GET /:owner/:repo/pulls`, `GET /:owner/:repo/pulls/:number`, `POST /:owner/:repo/pulls/:number/reviews`, `POST /:owner/:repo/pulls/:number/merge`
 *
 * Does not shadow `/api/v1/*`, `/:owner/:repo/info/refs`,
 * `/:owner/:repo/git-upload-pack`, or `/:owner/:repo/git-receive-pack`.
 */
const toWorkflowRunView = (run: WorkflowRun): WorkflowRunView => ({
  id: run.id,
  executionId: run.executionId,
  owner: run.owner,
  repo: run.repo,
  workflowName: run.workflowName,
  ...(run.workflowPath !== undefined ? { workflowPath: run.workflowPath } : {}),
  event: run.event,
  ref: run.ref,
  ...(run.sha !== undefined ? { sha: run.sha } : {}),
  status: run.status,
  jobs: run.jobs.map((job) => ({
    jobId: job.jobId,
    name: job.name,
    runsOn: job.runsOn,
    status: job.status,
    steps: job.steps.map((step) => ({
      index: step.index,
      name: step.name,
      ...(step.command !== undefined ? { command: step.command } : {}),
      ...(step.uses !== undefined ? { uses: step.uses } : {}),
      status: step.status,
      ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
      ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
      ...(step.completedAt !== undefined ? { completedAt: step.completedAt } : {}),
    })),
    ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
    ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
  })),
  createdAt: run.createdAt,
  ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
  ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
});

export interface ForgeUiRoutesOptions {
  readonly homePath?: "/" | "/explore" | undefined;
  readonly provisionTemplate?:
    | ((options: {
        readonly forge: ForgeServiceShape;
        readonly owner: string;
        readonly repo: string;
        readonly defaultBranch: string;
        readonly template: string;
        readonly authorName: string;
      }) => Effect.Effect<void, ForgeError>)
    | undefined;
}

export const makeForgeUiRoutes = (options?: ForgeUiRoutesOptions) => {
  const homePath = options?.homePath ?? "/";

  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      const forge = yield* ForgeService;
      const actionsOpt = yield* Effect.serviceOption(ActionsService);
      const agentsOpt = yield* Effect.serviceOption(AgentService);
      const sessionSecret = yield* resolveSessionSecret;

      // Design System Zoo
      yield* router.add("GET", "/ui", (req) =>
        handleUi(
          Effect.gen(function* () {
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const html = yield* renderPage(ZooPageComponent, { currentUser });
            return htmlResponse(html);
          }),
        ),
      );

      // Home / Explore
      yield* router.add("GET", homePath, (req) =>
        handleUi(
          Effect.gen(function* () {
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const users = yield* forge.listUsers();
            const repoGroups = yield* Effect.forEach(users, (user) =>
              forge.listReposByOwner(user.username),
            );
            const repositories = repoGroups.flat();
            const html = yield* renderPage(HomePageComponent, {
              users: [...users],
              repositories,
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Login / Logout
      yield* router.add("GET", "/login", (req) =>
        handleUi(
          Effect.gen(function* () {
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const users = yield* forge.listUsers();
            const html = yield* renderPage(LoginPageComponent, {
              users: [...users],
              currentUser,
              error: null,
            });
            return htmlResponse(html);
          }),
        ),
      );

      yield* router.add("POST", "/login", (req) =>
        handleUi(
          Effect.gen(function* () {
            const form = yield* readFormBody(req);
            const username = (form.username ?? "").trim();
            const userResult = yield* forge.getUser(username).pipe(Effect.result);
            if (userResult._tag === "Failure") {
              const users = yield* forge.listUsers();
              const html = yield* renderPage(LoginPageComponent, {
                users: [...users],
                currentUser: null,
                error: `User "${username}" not found.`,
              });
              return htmlResponse(html, 400);
            }
            const cookie = yield* createSessionCookie(userResult.success.username, sessionSecret);
            return redirectResponse(homePath, { "set-cookie": cookie });
          }),
        ),
      );

      yield* router.add("POST", "/logout", () =>
        Effect.succeed(redirectResponse(homePath, { "set-cookie": clearSessionCookie() })),
      );

      // New Repository
      yield* router.add("GET", "/new", (req) =>
        handleUi(
          Effect.gen(function* () {
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const users = yield* forge.listUsers();
            const html = yield* renderPage(NewRepoPageComponent, {
              users: [...users],
              currentUser,
              error: null,
            });
            return htmlResponse(html);
          }),
        ),
      );

      yield* router.add("POST", "/new", (req) =>
        handleUi(
          Effect.gen(function* () {
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const form = yield* readFormBody(req);
            const owner = (form.owner ?? currentUser ?? "").trim();
            const name = (form.name ?? "").trim();
            const description = (form.description ?? "").trim();
            const defaultBranch = (form.defaultBranch ?? "main").trim() || "main";
            const autoInit = form.autoInit === "on" || form.autoInit === "true";
            const isPrivate = form.isPrivate === "on" || form.isPrivate === "true";
            const template = (form.template ?? "").trim();

            if (!owner || !name) {
              const users = yield* forge.listUsers();
              const html = yield* renderPage(NewRepoPageComponent, {
                users: [...users],
                currentUser,
                error: "Owner and repository name are required.",
              });
              return htmlResponse(html, 400);
            }

            const repo = yield* forge.createRepo({
              owner,
              name,
              description,
              defaultBranch,
              isPrivate,
              autoInit: autoInit || template.length > 0,
            });

            if (template === "forma-starter" || template === "forma-forms") {
              const authorName = currentUser ?? owner;
              if (options?.provisionTemplate) {
                yield* options.provisionTemplate({
                  forge,
                  owner: repo.owner,
                  repo: repo.name,
                  defaultBranch: repo.defaultBranch,
                  template,
                  authorName,
                });
              } else {
                const nowMs = yield* Clock.currentTimeMillis;
                yield* forge.commitFiles(repo.owner, repo.name, {
                  branch: repo.defaultBranch,
                  files: defaultFormaTemplateFiles(repo.name, template),
                  author: {
                    name: authorName,
                    email: `${authorName}@effect-forge.local`,
                    timestamp: Math.floor(nowMs / 1000),
                    timezone: "+0000",
                  },
                  message: `Initialize ${template} template\n`,
                });
              }
              return redirectResponse(`/${repo.owner}/${repo.name}/forma/ide`);
            }

            return redirectResponse(`/${repo.owner}/${repo.name}`);
          }),
        ),
      );

      // Repo Overview (root tree + README)
      yield* router.add("GET", "/:owner/:repo", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            return yield* renderRepoTree(
              forge,
              params.owner ?? "",
              params.repo ?? "",
              undefined,
              "",
              currentUser,
            );
          }),
        ),
      );

      // Tree Browser
      yield* router.add("GET", "/:owner/:repo/tree/:ref", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const subpath = queryParam(req, "path") ?? "";
            return yield* renderRepoTree(
              forge,
              params.owner ?? "",
              params.repo ?? "",
              params.ref ?? "HEAD",
              subpath,
              currentUser,
            );
          }),
        ),
      );

      // Blob / File Viewer
      yield* router.add("GET", "/:owner/:repo/blob/:ref", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const ref = params.ref ?? "HEAD";
            const filePath = queryParam(req, "path") ?? "";

            if (!filePath) {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 400,
                title: "Bad Request",
                message: "Missing required ?path= query parameter.",
              });
              return htmlResponse(html, 400);
            }

            const repo = yield* forge.getRepo(owner, repoName);
            const rawBranches = yield* forge.listBranches(owner, repoName);
            const branches = rawBranches.map((b) => shortBranchName(b.name));
            const bytes = yield* forge.readFile(owner, repoName, ref, filePath);
            const binary = isBinaryBytes(bytes);
            const content = binary ? "" : textDecoder.decode(bytes);

            const isFormaRepo =
              filePath === "forma.json" || (yield* hasFormaJson(forge, owner, repoName, ref));

            const html = yield* renderPage(BlobPageComponent, {
              repo,
              ref,
              filePath,
              branches,
              content,
              isBinary: binary,
              byteLength: bytes.byteLength,
              isFormaRepo,
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // In-Browser File Editor
      yield* router.add("GET", "/:owner/:repo/edit/:ref", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const ref = params.ref ?? "main";
            const filePath = queryParam(req, "path") ?? "";

            const repo = yield* forge.getRepo(owner, repoName);
            const existingBytes = filePath
              ? yield* forge
                  .readFile(owner, repoName, ref, filePath)
                  .pipe(Effect.catch(() => Effect.succeed(undefined)))
              : undefined;
            const content =
              existingBytes && !isBinaryBytes(existingBytes)
                ? textDecoder.decode(existingBytes)
                : "";

            const html = yield* renderPage(EditFilePageComponent, {
              repo,
              ref,
              filePath,
              content,
              currentUser,
              error: null,
            });
            return htmlResponse(html);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/edit/:ref", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const ref = params.ref ?? "main";
            const form = yield* readFormBody(req);
            const filePath = (form.path ?? queryParam(req, "path") ?? "").trim();
            const content = form.content ?? "";
            const message = (form.message ?? `Update ${filePath}`).trim() || `Update ${filePath}`;

            if (!filePath) {
              const repo = yield* forge.getRepo(owner, repoName);
              const html = yield* renderPage(EditFilePageComponent, {
                repo,
                ref,
                filePath: "",
                content,
                currentUser,
                error: "File path is required.",
              });
              return htmlResponse(html, 400);
            }

            const authorName = currentUser ?? owner;
            const nowMs = yield* Clock.currentTimeMillis;
            yield* forge.commitFiles(owner, repoName, {
              branch: ref,
              files: { [filePath]: content },
              author: {
                name: authorName,
                email: `${authorName}@effect-forge.local`,
                timestamp: Math.floor(nowMs / 1000),
                timezone: "+0000",
              },
              message: message.endsWith("\n") ? message : `${message}\n`,
            });

            return redirectResponse(
              `/${owner}/${repoName}/blob/${encodeURIComponent(ref)}?path=${encodeURIComponent(filePath)}`,
            );
          }),
        ),
      );

      // Commits & Optional Unified Diff
      yield* router.add("GET", "/:owner/:repo/commits/:ref", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const ref = params.ref ?? "HEAD";
            const limitRaw = queryParam(req, "limit");
            const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
            const limit = Number.isNaN(parsedLimit) ? 50 : parsedLimit;
            const selectedDiffOid = queryParam(req, "diff") ?? null;

            const repo = yield* forge.getRepo(owner, repoName);
            const rawBranches = yield* forge.listBranches(owner, repoName);
            const branches = rawBranches.map((b) => shortBranchName(b.name));
            const rawCommits = yield* forge.listCommits(owner, repoName, ref, limit);

            const commits: Array<CommitView> = yield* Effect.forEach(rawCommits, (c) =>
              forge.listCommitStatuses(owner, repoName, c.oid).pipe(
                Effect.catch(() => Effect.succeed([])),
                Effect.map((statuses) => ({
                  oid: c.oid,
                  tree: c.tree,
                  parents: [...c.parents],
                  authorName: c.author.name,
                  authorEmail: c.author.email,
                  authorTimestamp: c.author.timestamp,
                  message: c.message,
                  statuses: statuses.map((s) => ({
                    context: s.context,
                    state: s.state,
                    description: s.description,
                    targetUrl: s.targetUrl,
                  })),
                })),
              ),
            );

            let diffFiles: Array<DiffFileView> = [];
            if (selectedDiffOid) {
              const targetCommit = commits.find((c) => c.oid === selectedDiffOid);
              const parentOid = targetCommit?.parents[0];
              diffFiles = yield* diffRefs(forge, owner, repoName, parentOid, selectedDiffOid);
            }

            const html = yield* renderPage(CommitsPageComponent, {
              repo,
              ref,
              branches,
              commits,
              selectedDiffOid,
              diffFiles,
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Issues List
      yield* router.add("GET", "/:owner/:repo/issues", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const stateRaw = queryParam(req, "state");
            const stateFilter: "open" | "closed" | null =
              stateRaw === "open" || stateRaw === "closed" ? stateRaw : null;

            const repo = yield* forge.getRepo(owner, repoName);
            const issues = yield* forge.listIssues(owner, repoName, stateFilter ?? undefined);
            const html = yield* renderPage(IssuesListPageComponent, {
              repo,
              stateFilter,
              issues: [...issues],
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // New Issue Form
      yield* router.add("GET", "/:owner/:repo/issues/new", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const repo = yield* forge.getRepo(params.owner ?? "", params.repo ?? "");
            const html = yield* renderPage(NewIssuePageComponent, {
              repo,
              currentUser,
              error: null,
            });
            return htmlResponse(html);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/issues/new", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const form = yield* readFormBody(req);
            const title = (form.title ?? "").trim();
            const body = form.body ?? "";
            const labels = (form.labels ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
            const authorUsername = (currentUser ?? form.authorUsername ?? owner).trim() || owner;

            if (!title) {
              const repo = yield* forge.getRepo(owner, repoName);
              const html = yield* renderPage(NewIssuePageComponent, {
                repo,
                currentUser,
                error: "Issue title is required.",
              });
              return htmlResponse(html, 400);
            }

            const issue = yield* forge.createIssue(owner, repoName, {
              title,
              body,
              authorUsername,
              labels,
            });
            return redirectResponse(`/${owner}/${repoName}/issues/${issue.number}`);
          }),
        ),
      );

      // Issue Detail
      yield* router.add("GET", "/:owner/:repo/issues/:number", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const num = Number.parseInt(params.number ?? "", 10);

            if (Number.isNaN(num)) {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 400,
                title: "Bad Request",
                message: "Invalid issue number.",
              });
              return htmlResponse(html, 400);
            }

            const repo = yield* forge.getRepo(owner, repoName);
            const issue = yield* forge.getIssue(owner, repoName, num);
            const comments = yield* forge.listComments(owner, repoName, "issue", num);
            const html = yield* renderPage(IssueDetailPageComponent, {
              repo,
              issue,
              comments: [...comments],
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Add Issue Comment
      yield* router.add("POST", "/:owner/:repo/issues/:number/comments", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const num = Number.parseInt(params.number ?? "", 10);

            if (Number.isNaN(num)) {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 400,
                title: "Bad Request",
                message: "Invalid issue number.",
              });
              return htmlResponse(html, 400);
            }

            const form = yield* readFormBody(req);
            const body = (form.body ?? "").trim();
            const authorUsername = (currentUser ?? form.authorUsername ?? owner).trim() || owner;
            if (body.length > 0) {
              yield* forge.addComment(owner, repoName, "issue", num, authorUsername, body);
            }
            return redirectResponse(`/${owner}/${repoName}/issues/${num}`);
          }),
        ),
      );

      // Toggle Issue State (open / closed)
      yield* router.add("POST", "/:owner/:repo/issues/:number/state", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const num = Number.parseInt(params.number ?? "", 10);

            if (Number.isNaN(num)) {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 400,
                title: "Bad Request",
                message: "Invalid issue number.",
              });
              return htmlResponse(html, 400);
            }

            const form = yield* readFormBody(req);
            const requestedState = form.state;
            let nextState: "open" | "closed";
            if (requestedState === "open" || requestedState === "closed") {
              nextState = requestedState;
            } else {
              const existing = yield* forge.getIssue(owner, repoName, num);
              nextState = existing.state === "open" ? "closed" : "open";
            }

            yield* forge.updateIssue(owner, repoName, num, { state: nextState });
            return redirectResponse(`/${owner}/${repoName}/issues/${num}`);
          }),
        ),
      );

      // Pull Requests List
      yield* router.add("GET", "/:owner/:repo/pulls", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const stateRaw = queryParam(req, "state");
            const stateFilter: "open" | "closed" | "merged" | null =
              stateRaw === "open" || stateRaw === "closed" || stateRaw === "merged"
                ? stateRaw
                : null;

            const repo = yield* forge.getRepo(owner, repoName);
            const pulls = yield* forge.listPullRequests(owner, repoName, stateFilter ?? undefined);
            const isFormaRepo = yield* hasFormaJson(forge, owner, repoName, repo.defaultBranch);
            const html = yield* renderPage(PullsListPageComponent, {
              repo,
              stateFilter,
              pulls: [...pulls],
              isFormaRepo,
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Pull Request Detail
      yield* router.add("GET", "/:owner/:repo/pulls/:number", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const num = Number.parseInt(params.number ?? "", 10);

            if (Number.isNaN(num)) {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 400,
                title: "Bad Request",
                message: "Invalid pull request number.",
              });
              return htmlResponse(html, 400);
            }

            const repo = yield* forge.getRepo(owner, repoName);
            const pull = yield* forge.getPullRequest(owner, repoName, num);
            const comments = yield* forge.listComments(owner, repoName, "pull", num);
            const reviews = yield* forge.listPullRequestReviews(owner, repoName, num);
            const headCommits = yield* forge
              .listCommits(owner, repoName, pull.headRef, 1)
              .pipe(Effect.catch(() => Effect.succeed([])));
            const headOid = headCommits[0]?.oid;
            const rawStatuses = headOid
              ? yield* forge
                  .listCommitStatuses(owner, repoName, headOid)
                  .pipe(Effect.catch(() => Effect.succeed([])))
              : [];
            const commitStatuses = rawStatuses.map((s) => ({
              context: s.context,
              state: s.state,
              description: s.description,
              targetUrl: s.targetUrl,
            }));
            const diffFiles = yield* diffRefs(forge, owner, repoName, pull.baseRef, pull.headRef);
            const isFormaRepo =
              (yield* hasFormaJson(forge, owner, repoName, pull.headRef)) ||
              (yield* hasFormaJson(forge, owner, repoName, pull.baseRef));

            const html = yield* renderPage(PullDetailPageComponent, {
              repo,
              pull,
              comments: [...comments],
              reviews: [...reviews],
              commitStatuses,
              diffFiles,
              isFormaRepo,
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Submit Pull Request Review
      yield* router.add("POST", "/:owner/:repo/pulls/:number/reviews", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const num = Number.parseInt(params.number ?? "", 10);

            if (Number.isNaN(num)) {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 400,
                title: "Bad Request",
                message: "Invalid pull request number.",
              });
              return htmlResponse(html, 400);
            }

            const form = yield* readFormBody(req);
            const stateRaw = form.state;
            const state: PullRequestReviewState =
              stateRaw === "approved" ||
              stateRaw === "changes_requested" ||
              stateRaw === "commented"
                ? stateRaw
                : "commented";
            const body = (form.body ?? "").trim();
            const authorUsername = (currentUser ?? form.authorUsername ?? owner).trim() || owner;

            yield* forge.addPullRequestReview(owner, repoName, num, {
              authorUsername,
              state,
              body,
            });
            return redirectResponse(`/${owner}/${repoName}/pulls/${num}`);
          }),
        ),
      );

      // Pull Request Merge Form Action
      yield* router.add("POST", "/:owner/:repo/pulls/:number/merge", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const num = Number.parseInt(params.number ?? "", 10);

            if (Number.isNaN(num)) {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 400,
                title: "Bad Request",
                message: "Invalid pull request number.",
              });
              return htmlResponse(html, 400);
            }

            const authorName = currentUser ?? "effect-forge";
            const nowMs = yield* Clock.currentTimeMillis;
            yield* forge.mergePullRequest(owner, repoName, num, {
              name: authorName,
              email: `${authorName}@effect-forge.local`,
              timestamp: Math.floor(nowMs / 1000),
              timezone: "+0000",
            });

            return redirectResponse(`/${owner}/${repoName}/pulls/${num}`);
          }),
        ),
      );

      // Actions: Workflow Runs List
      yield* router.add("GET", "/:owner/:repo/actions", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);

            if (actionsOpt._tag === "None") {
              const html = yield* renderPage(ActionsListPageComponent, {
                repo,
                runs: [],
                workflows: [],
                actionsEnabled: false,
                currentUser,
                error: null,
              });
              return htmlResponse(html);
            }

            const actions = actionsOpt.value;
            const [runs, registered] = yield* Effect.all([
              actions.listRuns(owner, repoName),
              actions.listWorkflows(owner, repoName),
            ]);
            const html = yield* renderPage(ActionsListPageComponent, {
              repo,
              runs: runs.map(toWorkflowRunView),
              workflows: registered.map((w) => w.definition.name || w.path),
              actionsEnabled: true,
              currentUser,
              error: null,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Actions: Dispatch Workflow Form
      yield* router.add("POST", "/:owner/:repo/actions/dispatch", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);

            if (actionsOpt._tag === "None") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 501,
                title: "Actions Unavailable",
                message: "ActionsService is not enabled on this server.",
              });
              return htmlResponse(html, 501);
            }

            const actions = actionsOpt.value;
            const form = yield* readFormBody(req);
            const workflow = (form.workflow ?? "").trim() || undefined;
            const ref = (form.ref ?? repo.defaultBranch).trim() || repo.defaultBranch;
            const yaml = (form.yaml ?? "").trim() || undefined;

            const dispatchResult = yield* actions
              .dispatch({
                owner,
                repo: repoName,
                workflow,
                yaml,
                ref,
                event: "workflow_dispatch",
              })
              .pipe(Effect.result);

            if (dispatchResult._tag === "Failure") {
              const [runs, registered] = yield* Effect.all([
                actions.listRuns(owner, repoName),
                actions.listWorkflows(owner, repoName),
              ]);
              const errMsg =
                "message" in dispatchResult.failure
                  ? dispatchResult.failure.message
                  : `Workflow "${workflow ?? ""}" not found.`;
              const html = yield* renderPage(ActionsListPageComponent, {
                repo,
                runs: runs.map(toWorkflowRunView),
                workflows: registered.map((w) => w.definition.name || w.path),
                actionsEnabled: true,
                currentUser,
                error: errMsg,
              });
              return htmlResponse(html, 400);
            }

            return redirectResponse(
              `/${owner}/${repoName}/actions/runs/${encodeURIComponent(dispatchResult.success.id)}`,
            );
          }),
        ),
      );

      // Actions: Run Detail & Step Logs
      yield* router.add("GET", "/:owner/:repo/actions/runs/:runId", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const runId = params.runId ?? "";
            const repo = yield* forge.getRepo(owner, repoName);

            if (actionsOpt._tag === "None") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 501,
                title: "Actions Unavailable",
                message: "ActionsService is not enabled on this server.",
              });
              return htmlResponse(html, 501);
            }

            const actions = actionsOpt.value;
            const runResult = yield* actions.getRun(owner, repoName, runId).pipe(Effect.result);
            if (runResult._tag === "Failure") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 404,
                title: "Not Found",
                message: `Workflow run "${runId}" not found.`,
              });
              return htmlResponse(html, 404);
            }

            const logs = yield* actions
              .getRunLogs(owner, repoName, runId)
              .pipe(Effect.catch(() => Effect.succeed([])));

            const html = yield* renderPage(ActionRunDetailPageComponent, {
              repo,
              run: toWorkflowRunView(runResult.success),
              logs: [...logs],
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Actions: Approve Gated Workflow Run
      yield* router.add("POST", "/:owner/:repo/actions/runs/:runId/approve", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const runId = params.runId ?? "";

            if (actionsOpt._tag === "None") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 501,
                title: "Actions Unavailable",
                message: "ActionsService is not enabled on this server.",
              });
              return htmlResponse(html, 501);
            }

            const actions = actionsOpt.value;
            const approveResult = yield* actions
              .approveRun(runId, currentUser ?? owner)
              .pipe(Effect.result);
            if (approveResult._tag === "Failure") {
              const err = approveResult.failure;
              const status = err._tag === "ActionsNotFoundError" ? 404 : 400;
              const html = yield* renderPage(ErrorPageComponent, {
                status,
                title: status === 404 ? "Not Found" : "Bad Request",
                message: "message" in err ? err.message : `Workflow run "${runId}" not found.`,
              });
              return htmlResponse(html, status);
            }

            return redirectResponse(
              `/${owner}/${repoName}/actions/runs/${encodeURIComponent(runId)}`,
            );
          }),
        ),
      );

      // Deployments, Environments, Encrypted Secrets & Audit Log
      yield* router.add("GET", "/:owner/:repo/deployments", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);
            const [environments, deployments, secrets, auditLogs] = yield* Effect.all([
              forge.listEnvironments(owner, repoName),
              forge.listDeployments(owner, repoName),
              forge.listSecretNames(owner, repoName),
              forge.listAuditLogs(owner, repoName, 50),
            ]);
            const html = yield* renderPage(DeploymentsPageComponent, {
              repo,
              environments: [...environments],
              deployments: [...deployments],
              secrets: [...secrets],
              auditLogs: [...auditLogs],
              currentUser,
              error: null,
            });
            return htmlResponse(html);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/environments", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const form = yield* readFormBody(req);
            const envName = (form.name ?? "").trim();
            const requireApproval =
              form.requireApproval === "on" || form.requireApproval === "true";
            if (envName.length > 0) {
              yield* forge.upsertEnvironment(owner, repoName, {
                name: envName,
                requireApproval,
              });
            }
            return redirectResponse(`/${owner}/${repoName}/deployments`);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/deployments", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const form = yield* readFormBody(req);
            const environment = (form.environment ?? "").trim();
            const ref = (form.ref ?? "").trim() || undefined;
            const summary = (form.summary ?? "").trim() || undefined;
            if (environment.length > 0) {
              yield* forge.createDeployment(owner, repoName, {
                environment,
                ref,
                requestedBy: currentUser ?? owner,
                summary,
              });
            }
            return redirectResponse(`/${owner}/${repoName}/deployments`);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/deployments/:id/approve", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const id = params.id ?? "";
            yield* forge.approveDeployment(owner, repoName, id, currentUser ?? owner);
            return redirectResponse(`/${owner}/${repoName}/deployments`);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/deployments/:id/rollback", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const id = params.id ?? "";
            yield* forge.rollbackDeployment(owner, repoName, id, currentUser ?? owner);
            return redirectResponse(`/${owner}/${repoName}/deployments`);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/secrets", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const form = yield* readFormBody(req);
            const secretName = (form.name ?? "").trim();
            const secretValue = form.value ?? "";
            const environment = (form.environment ?? "").trim() || null;
            if (secretName.length > 0 && secretValue.length > 0) {
              yield* forge.setSecret(owner, repoName, secretName, secretValue, {
                environment,
                actor: currentUser ?? owner,
              });
            }
            return redirectResponse(`/${owner}/${repoName}/deployments`);
          }),
        ),
      );

      yield* router.add("POST", "/:owner/:repo/secrets/:name/delete", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const secretName = params.name ?? "";
            const form = yield* readFormBody(req);
            const environment = (form.environment ?? "").trim() || null;
            yield* forge.deleteSecret(owner, repoName, secretName, environment);
            return redirectResponse(`/${owner}/${repoName}/deployments`);
          }),
        ),
      );

      const renderAgentSessionWorkspace = (
        req: HttpServerRequest.HttpServerRequest,
        owner: string,
        repoName: string,
        sessionId: string,
        currentUser: string | null,
      ) =>
        Effect.gen(function* () {
          const repo = yield* forge.getRepo(owner, repoName);
          if (agentsOpt._tag === "None") {
            const html = yield* renderPage(ErrorPageComponent, {
              status: 501,
              title: "Agents Unavailable",
              message: "AgentService is not enabled on this server.",
            });
            return htmlResponse(html, 501);
          }

          const agents = agentsOpt.value;
          const [session, events, sessions, runners] = yield* Effect.all([
            agents.getSession(sessionId),
            agents.getEvents(sessionId),
            agents.listSessions(owner, repoName),
            agents.listRunners(),
          ]);

          const headSha =
            session.headSha ??
            (yield* forge.listCommits(owner, repoName, session.branch, 1).pipe(
              Effect.map((cs) => cs[0]?.oid ?? null),
              Effect.catch(() => Effect.succeed(null)),
            ));

          const rawStatuses = headSha
            ? yield* forge
                .listCommitStatuses(owner, repoName, headSha)
                .pipe(Effect.catch(() => Effect.succeed([])))
            : [];
          const checks = rawStatuses.map((s) => ({
            context: s.context,
            state: s.state,
            description: s.description,
            targetUrl: s.targetUrl,
          }));

          const diffFiles = yield* diffRefs(
            forge,
            owner,
            repoName,
            session.baseBranch,
            session.branch,
          );

          const rawReviews =
            session.changeNumber !== null
              ? yield* forge
                  .listPullRequestReviews(owner, repoName, session.changeNumber)
                  .pipe(Effect.catch(() => Effect.succeed([])))
              : [];

          const gateResult = evaluateGate({
            policy: undefined,
            change: {
              author: session.createdBy,
              headSha: headSha ?? "",
              mergeable: true,
            },
            checks: rawStatuses.map((s) => ({
              name: s.context,
              status: s.state === "pending" ? ("running" as const) : ("completed" as const),
              conclusion:
                s.state === "success"
                  ? ("success" as const)
                  : s.state === "failure" || s.state === "error"
                    ? ("failure" as const)
                    : null,
              startedAt: s.createdAt,
              durationMs: null,
              runId: null,
              jobId: null,
            })),
            reviews: rawReviews.map((r) => ({
              id: r.id,
              author: r.authorUsername,
              verdict:
                r.state === "approved"
                  ? ("approve" as const)
                  : r.state === "changes_requested"
                    ? ("request_changes" as const)
                    : ("comment" as const),
              body: r.body,
              onCommit: headSha ?? null,
              at: r.createdAt,
            })),
            viewer: currentUser ?? owner,
            roles: { [owner]: "admin" },
          });

          const tabParam = queryParam(req, "tab");
          const initialTab: "chat" | "pr" | "code" | "forma" =
            tabParam === "pr" || tabParam === "code" || tabParam === "forma" ? tabParam : "chat";
          const isFormaRepo =
            (yield* hasFormaJson(forge, owner, repoName, session.branch)) ||
            (yield* hasFormaJson(forge, owner, repoName, session.baseBranch));

          const html = yield* renderPage(AgentSessionPageComponent, {
            repo,
            session,
            sessions: [...sessions],
            runners: [...runners],
            events: [...events],
            checks,
            diffFiles,
            gate: {
              canMerge: gateResult.canMerge,
              blockers: gateResult.blockers.map(formatGateBlocker),
            },
            initialTab,
            isFormaRepo,
            currentUser,
            error: null,
          });
          return htmlResponse(html);
        });

      // Coding Agents: Direct Workspace Entry (or New Session Composer)
      yield* router.add("GET", "/:owner/:repo/agents", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);

            const isFormaRepo = yield* hasFormaJson(forge, owner, repoName, repo.defaultBranch);

            if (agentsOpt._tag === "None") {
              const html = yield* renderPage(AgentsListPageComponent, {
                repo,
                sessions: [],
                agentsEnabled: false,
                isFormaRepo,
                currentUser,
                error: null,
              });
              return htmlResponse(html);
            }

            const [sessions, runners] = yield* Effect.all([
              agentsOpt.value.listSessions(owner, repoName),
              agentsOpt.value.listRunners(),
            ]);

            const wantsNew = queryParam(req, "new") === "1";
            if (!wantsNew && sessions.length > 0) {
              const latest = sessions[0]!;
              return yield* renderAgentSessionWorkspace(
                req,
                owner,
                repoName,
                latest.id,
                currentUser,
              );
            }

            const html = yield* renderPage(AgentsListPageComponent, {
              repo,
              sessions: [...sessions],
              runners: [...runners],
              agentsEnabled: true,
              isFormaRepo,
              currentUser,
              error: null,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // Coding Agents: Start New Session
      yield* router.add("POST", "/:owner/:repo/agents", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);

            if (agentsOpt._tag === "None") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 501,
                title: "Agents Unavailable",
                message: "AgentService is not enabled on this server.",
              });
              return htmlResponse(html, 501);
            }

            const form = yield* readFormBody(req);
            const prompt = (form.prompt ?? "").trim();
            const runner = (form.runner ?? "").trim() || undefined;
            const branch = (form.branch ?? "").trim() || undefined;
            const baseBranch = (form.baseBranch ?? repo.defaultBranch).trim() || repo.defaultBranch;
            const autoOpenChange = form.autoOpenChange === "on" || form.autoOpenChange === "true";

            if (!prompt) {
              const [sessions, runners] = yield* Effect.all([
                agentsOpt.value.listSessions(owner, repoName),
                agentsOpt.value.listRunners(),
              ]);
              const html = yield* renderPage(AgentsListPageComponent, {
                repo,
                sessions: [...sessions],
                runners: [...runners],
                agentsEnabled: true,
                currentUser,
                error: "Prompt is required.",
              });
              return htmlResponse(html, 400);
            }

            const { session } = yield* agentsOpt.value.startSession({
              owner,
              repo: repoName,
              prompt,
              runner,
              branch,
              baseBranch,
              autoOpenChange,
              actor: currentUser ?? owner,
            });
            return redirectResponse(
              `/${owner}/${repoName}/agents/${encodeURIComponent(session.id)}`,
            );
          }),
        ),
      );

      // Coding Agents: Session Workspace
      yield* router.add("GET", "/:owner/:repo/agents/:id", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            return yield* renderAgentSessionWorkspace(
              req,
              params.owner ?? "",
              params.repo ?? "",
              params.id ?? "",
              currentUser,
            );
          }),
        ),
      );

      // Coding Agents: Multi-Turn Follow-Up Message
      yield* router.add("POST", "/:owner/:repo/agents/:id/messages", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const sessionId = params.id ?? "";

            if (agentsOpt._tag === "None") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 501,
                title: "Agents Unavailable",
                message: "AgentService is not enabled on this server.",
              });
              return htmlResponse(html, 501);
            }

            const form = yield* readFormBody(req);
            const prompt = (form.prompt ?? "").trim();
            if (prompt.length > 0) {
              yield* agentsOpt.value.sendMessage(sessionId, prompt, currentUser ?? owner);
            }
            return redirectResponse(
              `/${owner}/${repoName}/agents/${encodeURIComponent(sessionId)}`,
            );
          }),
        ),
      );

      // Coding Agents: Cancel Session
      yield* router.add("POST", "/:owner/:repo/agents/:id/cancel", () =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const sessionId = params.id ?? "";

            if (agentsOpt._tag === "None") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 501,
                title: "Agents Unavailable",
                message: "AgentService is not enabled on this server.",
              });
              return htmlResponse(html, 501);
            }

            yield* agentsOpt.value.cancelSession(sessionId);
            return redirectResponse(
              `/${owner}/${repoName}/agents/${encodeURIComponent(sessionId)}`,
            );
          }),
        ),
      );

      // Coding Agents: Open Change from Session Branch
      yield* router.add("POST", "/:owner/:repo/agents/:id/open-change", (req) =>
        handleUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const sessionId = params.id ?? "";

            if (agentsOpt._tag === "None") {
              const html = yield* renderPage(ErrorPageComponent, {
                status: 501,
                title: "Agents Unavailable",
                message: "AgentService is not enabled on this server.",
              });
              return htmlResponse(html, 501);
            }

            const session = yield* agentsOpt.value.getSession(sessionId);
            const pr = yield* forge.createPullRequest(owner, repoName, {
              title: session.title || `Agent changes on ${session.branch}`,
              body: `Opened from coding agent session \`${session.id}\`.`,
              authorUsername: currentUser ?? session.createdBy,
              headRef: session.branch,
              baseRef: session.baseBranch,
            });
            return redirectResponse(`/${owner}/${repoName}/pulls/${pr.number}`);
          }),
        ),
      );
    }),
  );
};

export const ForgeUiRoutesLive = makeForgeUiRoutes();
