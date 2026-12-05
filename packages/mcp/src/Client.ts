import type { StepLog, WorkflowRun } from "@effect-forge/actions";
import type {
  CommitStatus,
  Issue,
  MergeStrategy,
  ProvisionRepoResult,
  PullRequest,
  Repository,
} from "@effect-forge/core";
import type { GitCommit, GitTreeEntry, MergeResult } from "@effect-forge/git";
import { Context, Data, Effect, Layer, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export class ForgeClientError extends Data.TaggedError("ForgeClientError")<{
  readonly status?: number | undefined;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface ForgeClientOptions {
  readonly baseUrl: string;
  readonly token?: string | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
}

export interface ProvisionRepoClientInput {
  readonly owner: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly isPrivate?: boolean | undefined;
  readonly files: Readonly<Record<string, string>>;
  readonly commitMessage?: string | undefined;
  readonly author?: { readonly name: string; readonly email: string } | undefined;
}

export interface CreateIssueClientInput {
  readonly title: string;
  readonly body?: string | undefined;
  readonly author?: string | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
}

export interface CreatePullRequestClientInput {
  readonly title: string;
  readonly body?: string | undefined;
  readonly author?: string | undefined;
  readonly headRef: string;
  readonly baseRef?: string | undefined;
}

export interface MergePullRequestClientOptions {
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly strategy?: MergeStrategy | undefined;
}

export interface ActionRunLogsResponse {
  readonly runId: string;
  readonly logs: ReadonlyArray<StepLog>;
}

export interface ForgeClientShape {
  readonly provisionRepo: (
    input: ProvisionRepoClientInput,
  ) => Effect.Effect<ProvisionRepoResult, ForgeClientError>;
  readonly getRepo: (owner: string, name: string) => Effect.Effect<Repository, ForgeClientError>;
  readonly listRepos: (owner: string) => Effect.Effect<ReadonlyArray<Repository>, ForgeClientError>;
  readonly listTree: (
    owner: string,
    name: string,
    ref?: string,
    path?: string,
  ) => Effect.Effect<ReadonlyArray<GitTreeEntry>, ForgeClientError>;
  readonly readFile: (
    owner: string,
    name: string,
    ref: string,
    path: string,
  ) => Effect.Effect<string, ForgeClientError>;
  readonly listCommits: (
    owner: string,
    name: string,
    ref?: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<GitCommit>, ForgeClientError>;
  readonly listCommitStatuses: (
    owner: string,
    name: string,
    commitOid: string,
  ) => Effect.Effect<ReadonlyArray<CommitStatus>, ForgeClientError>;
  readonly createIssue: (
    owner: string,
    name: string,
    input: CreateIssueClientInput,
  ) => Effect.Effect<Issue, ForgeClientError>;
  readonly createPullRequest: (
    owner: string,
    name: string,
    input: CreatePullRequestClientInput,
  ) => Effect.Effect<PullRequest, ForgeClientError>;
  readonly mergePullRequest: (
    owner: string,
    name: string,
    number: number,
    options?: MergePullRequestClientOptions,
  ) => Effect.Effect<
    { readonly pullRequest: PullRequest; readonly merge: MergeResult },
    ForgeClientError
  >;
  readonly listActionRuns: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<WorkflowRun>, ForgeClientError>;
  readonly getActionRunLogs: (
    owner: string,
    name: string,
    runId: string,
  ) => Effect.Effect<ActionRunLogsResponse, ForgeClientError>;
}

export class ForgeClient extends Context.Service<ForgeClient, ForgeClientShape>()(
  "@effect-forge/mcp/ForgeClient",
) {}

const resolveDefaultHttpClient = (
  fetcher?: typeof globalThis.fetch,
): Effect.Effect<HttpClient.HttpClient> => {
  const fetchLayer =
    fetcher !== undefined
      ? FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetcher)))
      : FetchHttpClient.layer;
  return Effect.gen(function* () {
    return yield* HttpClient.HttpClient;
  }).pipe(Effect.provide(fetchLayer));
};

const makeForgeClientWithTransport = (
  options: ForgeClientOptions,
  getClient: Effect.Effect<HttpClient.HttpClient>,
): ForgeClientShape => {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");

  const buildRequest = (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): HttpClientRequest.HttpClientRequest => {
    let req =
      method === "POST"
        ? HttpClientRequest.post(`${baseUrl}${path}`)
        : HttpClientRequest.get(`${baseUrl}${path}`);

    if (options.token !== undefined) {
      req = HttpClientRequest.bearerToken(req, options.token);
    }

    if (body !== undefined) {
      req = HttpClientRequest.bodyJsonUnsafe(req, body);
    }

    return req;
  };

  const executeChecked = (method: "GET" | "POST", path: string, body?: unknown) =>
    Effect.gen(function* () {
      const client = yield* getClient;
      const req = buildRequest(method, path, body);
      const res = yield* client.execute(req).pipe(
        Effect.mapError(
          (cause) =>
            new ForgeClientError({
              message: `${method} ${path} request failed`,
              cause,
            }),
        ),
      );
      if (res.status < 200 || res.status >= 300) {
        const text = yield* res.text.pipe(Effect.catch(() => Effect.succeed("")));
        return yield* new ForgeClientError({
          status: res.status,
          message: `${method} ${path} failed (${res.status}): ${text}`,
        });
      }
      return res;
    });

  const requestJson = <T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Effect.Effect<T, ForgeClientError> =>
    Effect.gen(function* () {
      const res = yield* executeChecked(method, path, body);
      const parsed = yield* res.json.pipe(
        Effect.mapError(
          (cause) =>
            new ForgeClientError({
              status: res.status,
              message: `${method} ${path} failed to decode JSON response`,
              cause,
            }),
        ),
      );
      return parsed as T;
    });

  const requestText = (path: string): Effect.Effect<string, ForgeClientError> =>
    Effect.gen(function* () {
      const res = yield* executeChecked("GET", path);
      return yield* res.text.pipe(
        Effect.mapError(
          (cause) =>
            new ForgeClientError({
              status: res.status,
              message: `GET ${path} failed to decode text response`,
              cause,
            }),
        ),
      );
    });

  const enc = encodeURIComponent;

  return {
    provisionRepo: (input) =>
      requestJson<ProvisionRepoResult>("POST", "/api/v1/repos/provision", input),
    getRepo: (owner, name) =>
      requestJson<Repository>("GET", `/api/v1/repos/${enc(owner)}/${enc(name)}`),
    listRepos: (owner) =>
      requestJson<ReadonlyArray<Repository>>("GET", `/api/v1/users/${enc(owner)}/repos`),
    listTree: (owner, name, ref = "HEAD", path) => {
      const qs = path ? `?path=${enc(path)}` : "";
      return requestJson<ReadonlyArray<GitTreeEntry>>(
        "GET",
        `/api/v1/repos/${enc(owner)}/${enc(name)}/tree/${enc(ref)}${qs}`,
      );
    },
    readFile: (owner, name, ref, path) =>
      requestText(`/api/v1/repos/${enc(owner)}/${enc(name)}/blob/${enc(ref)}?path=${enc(path)}`),
    listCommits: (owner, name, ref = "HEAD", limit) => {
      const qs = limit !== undefined ? `?limit=${limit}` : "";
      return requestJson<ReadonlyArray<GitCommit>>(
        "GET",
        `/api/v1/repos/${enc(owner)}/${enc(name)}/commits/${enc(ref)}${qs}`,
      );
    },
    listCommitStatuses: (owner, name, commitOid) =>
      requestJson<ReadonlyArray<CommitStatus>>(
        "GET",
        `/api/v1/repos/${enc(owner)}/${enc(name)}/commits/${enc(commitOid)}/statuses`,
      ),
    createIssue: (owner, name, input) =>
      requestJson<Issue>("POST", `/api/v1/repos/${enc(owner)}/${enc(name)}/issues`, input),
    createPullRequest: (owner, name, input) =>
      requestJson<PullRequest>("POST", `/api/v1/repos/${enc(owner)}/${enc(name)}/pulls`, input),
    mergePullRequest: (owner, name, number, mergeOptions) =>
      requestJson<{ readonly pullRequest: PullRequest; readonly merge: MergeResult }>(
        "POST",
        `/api/v1/repos/${enc(owner)}/${enc(name)}/pulls/${number}/merge`,
        mergeOptions ?? {},
      ),
    listActionRuns: (owner, name) =>
      requestJson<ReadonlyArray<WorkflowRun>>(
        "GET",
        `/api/v1/repos/${enc(owner)}/${enc(name)}/actions/runs`,
      ),
    getActionRunLogs: (owner, name, runId) =>
      requestJson<ActionRunLogsResponse>(
        "GET",
        `/api/v1/repos/${enc(owner)}/${enc(name)}/actions/runs/${enc(runId)}/logs`,
      ),
  };
};

/**
 * Constructs a `ForgeClientShape` backed by Effect `HttpClient` (`FetchHttpClient.layer`),
 * optionally using a custom `options.fetcher` override.
 */
export const makeForgeClient = (
  options: ForgeClientOptions,
  httpClient?: HttpClient.HttpClient,
): ForgeClientShape =>
  makeForgeClientWithTransport(
    options,
    httpClient !== undefined
      ? Effect.succeed(httpClient)
      : resolveDefaultHttpClient(options.fetcher),
  );

/**
 * Provides `ForgeClient` using an ambient `HttpClient.HttpClient` service if present
 * (via `Effect.serviceOption`), falling back to `FetchHttpClient.layer`.
 * When `options.fetcher` is provided, it overrides the underlying `FetchHttpClient.Fetch`
 * transport for test compatibility.
 */
export const makeForgeClientLayer = (options: ForgeClientOptions): Layer.Layer<ForgeClient> =>
  Layer.effect(
    ForgeClient,
    Effect.gen(function* () {
      if (options.fetcher !== undefined) {
        const client = yield* resolveDefaultHttpClient(options.fetcher);
        return makeForgeClient(options, client);
      }
      const maybeClient = yield* Effect.serviceOption(HttpClient.HttpClient);
      const client = Option.isSome(maybeClient)
        ? maybeClient.value
        : yield* resolveDefaultHttpClient();
      return makeForgeClient(options, client);
    }),
  );
