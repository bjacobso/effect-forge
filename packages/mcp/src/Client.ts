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
import { Context, Data, Effect, Layer } from "effect";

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

export const makeForgeClient = (options: ForgeClientOptions): ForgeClientShape => {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetcher = options.fetcher ?? globalThis.fetch;

  const buildHeaders = (extra?: Readonly<Record<string, string>>): Record<string, string> => ({
    ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
    ...extra,
  });

  const requestJson = <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Effect.Effect<T, ForgeClientError> =>
    Effect.tryPromise({
      try: async () => {
        const res = await fetcher(`${baseUrl}${path}`, {
          method,
          headers: buildHeaders(
            body !== undefined ? { "content-type": "application/json" } : undefined,
          ),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => res.statusText);
          throw new ForgeClientError({
            status: res.status,
            message: `${method} ${path} failed (${res.status}): ${text}`,
          });
        }
        return (await res.json()) as T;
      },
      catch: (cause) =>
        cause instanceof ForgeClientError
          ? cause
          : new ForgeClientError({
              message: `${method} ${path} request failed`,
              cause,
            }),
    });

  const requestText = (path: string): Effect.Effect<string, ForgeClientError> =>
    Effect.tryPromise({
      try: async () => {
        const res = await fetcher(`${baseUrl}${path}`, {
          method: "GET",
          headers: buildHeaders(),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => res.statusText);
          throw new ForgeClientError({
            status: res.status,
            message: `GET ${path} failed (${res.status}): ${text}`,
          });
        }
        return await res.text();
      },
      catch: (cause) =>
        cause instanceof ForgeClientError
          ? cause
          : new ForgeClientError({
              message: `GET ${path} request failed`,
              cause,
            }),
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

export const makeForgeClientLayer = (options: ForgeClientOptions): Layer.Layer<ForgeClient> =>
  Layer.sync(ForgeClient, () => makeForgeClient(options));
