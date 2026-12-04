import {
  GitBackend,
  type GitCommit,
  type GitIdentity,
  type GitRef,
  type GitSmartService,
  type GitTreeEntry,
  type MergeResult,
  type Oid,
  type SmartHttpResponse,
} from "@effect-forge/git";
import { Context, Effect, Layer } from "effect";
import { type ForgeError, ForgeValidationError } from "./Errors.js";
import type {
  Comment,
  Issue,
  IssueState,
  PullRequest,
  PullRequestState,
  Repository,
  User,
} from "./Schema.js";
import {
  type CreateUserInput,
  MetadataStore,
  type UpdateIssueInput,
  WebhookDispatcher,
} from "./Services.js";

export interface CreateForgeRepoInput {
  readonly owner: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly isPrivate?: boolean | undefined;
  readonly autoInit?: boolean | undefined;
}

export interface ForgeServiceShape {
  readonly createUser: (input: CreateUserInput) => Effect.Effect<User, ForgeError>;
  readonly getUser: (username: string) => Effect.Effect<User, ForgeError>;
  readonly listUsers: () => Effect.Effect<ReadonlyArray<User>, ForgeError>;

  readonly createRepo: (input: CreateForgeRepoInput) => Effect.Effect<Repository, ForgeError>;
  readonly getRepo: (owner: string, name: string) => Effect.Effect<Repository, ForgeError>;
  readonly listReposByOwner: (
    owner: string,
  ) => Effect.Effect<ReadonlyArray<Repository>, ForgeError>;

  readonly listBranches: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<GitRef>, ForgeError>;
  readonly listTree: (
    owner: string,
    name: string,
    ref: string,
    subpath?: string,
  ) => Effect.Effect<ReadonlyArray<GitTreeEntry>, ForgeError>;
  readonly readFile: (
    owner: string,
    name: string,
    ref: string,
    filePath: string,
  ) => Effect.Effect<Uint8Array, ForgeError>;
  readonly listCommits: (
    owner: string,
    name: string,
    ref: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<GitCommit>, ForgeError>;
  readonly commitFiles: (
    owner: string,
    name: string,
    input: {
      readonly branch: string;
      readonly files: Readonly<Record<string, Uint8Array | string>>;
      readonly author: GitIdentity;
      readonly message: string;
    },
  ) => Effect.Effect<Oid, ForgeError>;

  readonly createIssue: (
    owner: string,
    name: string,
    input: {
      readonly title: string;
      readonly body?: string | undefined;
      readonly authorUsername: string;
      readonly labels?: ReadonlyArray<string> | undefined;
    },
  ) => Effect.Effect<Issue, ForgeError>;
  readonly listIssues: (
    owner: string,
    name: string,
    state?: IssueState,
  ) => Effect.Effect<ReadonlyArray<Issue>, ForgeError>;
  readonly getIssue: (
    owner: string,
    name: string,
    number: number,
  ) => Effect.Effect<Issue, ForgeError>;
  readonly updateIssue: (
    owner: string,
    name: string,
    number: number,
    patch: UpdateIssueInput,
  ) => Effect.Effect<Issue, ForgeError>;
  readonly addComment: (
    owner: string,
    name: string,
    targetType: "issue" | "pull",
    targetNumber: number,
    authorUsername: string,
    body: string,
  ) => Effect.Effect<Comment, ForgeError>;
  readonly listComments: (
    owner: string,
    name: string,
    targetType: "issue" | "pull",
    targetNumber: number,
  ) => Effect.Effect<ReadonlyArray<Comment>, ForgeError>;

  readonly createPullRequest: (
    owner: string,
    name: string,
    input: {
      readonly title: string;
      readonly body?: string | undefined;
      readonly authorUsername: string;
      readonly headRef: string;
      readonly baseRef?: string | undefined;
    },
  ) => Effect.Effect<PullRequest, ForgeError>;
  readonly listPullRequests: (
    owner: string,
    name: string,
    state?: PullRequestState,
  ) => Effect.Effect<ReadonlyArray<PullRequest>, ForgeError>;
  readonly getPullRequest: (
    owner: string,
    name: string,
    number: number,
  ) => Effect.Effect<PullRequest, ForgeError>;
  readonly mergePullRequest: (
    owner: string,
    name: string,
    number: number,
    author: GitIdentity,
  ) => Effect.Effect<
    { readonly pullRequest: PullRequest; readonly merge: MergeResult },
    ForgeError
  >;

  readonly gitInfoRefs: (
    owner: string,
    name: string,
    service: GitSmartService,
  ) => Effect.Effect<SmartHttpResponse, ForgeError>;
  readonly gitUploadPack: (
    owner: string,
    name: string,
    requestBody: Uint8Array,
  ) => Effect.Effect<SmartHttpResponse, ForgeError>;
  readonly gitReceivePack: (
    owner: string,
    name: string,
    requestBody: Uint8Array,
  ) => Effect.Effect<SmartHttpResponse, ForgeError>;
}

export class ForgeService extends Context.Service<ForgeService, ForgeServiceShape>()(
  "@effect-forge/core/ForgeService",
) {}

const stripGitSuffix = (name: string): string => (name.endsWith(".git") ? name.slice(0, -4) : name);

const normalizeBranchRef = (branch: string): string =>
  branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;

export const ForgeServiceLive: Layer.Layer<
  ForgeService,
  never,
  MetadataStore | GitBackend | WebhookDispatcher
> = Layer.effect(
  ForgeService,
  Effect.gen(function* () {
    const metadata = yield* MetadataStore;
    const git = yield* GitBackend;
    const webhooks = yield* WebhookDispatcher;

    const resolveRepo = (owner: string, rawName: string) =>
      metadata.getRepo(owner, stripGitSuffix(rawName));

    return {
      createUser: (input) => metadata.createUser(input),
      getUser: (username) => metadata.getUserByUsername(username),
      listUsers: () => metadata.listUsers(),

      createRepo: (input) =>
        Effect.gen(function* () {
          const defaultBranch = input.defaultBranch ?? "main";
          const repo = yield* metadata.createRepo({
            ...input,
            defaultBranch,
          });
          yield* git.initRepo(repo.id, defaultBranch);
          if (input.autoInit) {
            yield* git.createCommit(repo.id, {
              ref: `refs/heads/${defaultBranch}`,
              files: {
                "README.md": `# ${repo.name}\n\n${repo.description || "Created with effect-forge."}\n`,
              },
              author: {
                name: input.owner,
                email: `${input.owner}@effect-forge.local`,
                timestamp: Math.floor(Date.now() / 1000),
                timezone: "+0000",
              },
              message: "Initial commit\n",
            });
          }
          return repo;
        }),

      getRepo: (owner, name) => resolveRepo(owner, name),
      listReposByOwner: (owner) => metadata.listReposByOwner(owner),

      listBranches: (owner, name) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const refs = yield* git.listRefs(repo.id);
          return refs.filter((r) => r.name.startsWith("refs/heads/"));
        }),

      listTree: (owner, name, ref, subpath) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.listTree(repo.id, ref, subpath);
        }),

      readFile: (owner, name, ref, filePath) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.readBlob(repo.id, ref, filePath);
        }),

      listCommits: (owner, name, ref, limit) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.logCommits(repo.id, ref, limit);
        }),

      commitFiles: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.createCommit(repo.id, {
            ref: normalizeBranchRef(input.branch),
            files: input.files,
            author: input.author,
            message: input.message,
          });
        }),

      createIssue: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const issue = yield* metadata.createIssue({ repoId: repo.id, ...input });
          yield* webhooks.dispatch({
            event: "issues.opened",
            repoId: repo.id,
            payload: {
              repo: `${repo.owner}/${repo.name}`,
              number: issue.number,
              title: issue.title,
            },
          });
          return issue;
        }),

      listIssues: (owner, name, state) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.listIssues(repo.id, state);
        }),

      getIssue: (owner, name, number) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.getIssue(repo.id, number);
        }),

      updateIssue: (owner, name, number, patch) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.updateIssue(repo.id, number, patch);
        }),

      addComment: (owner, name, targetType, targetNumber, authorUsername, body) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.addComment({
            repoId: repo.id,
            targetType,
            targetNumber,
            authorUsername,
            body,
          });
        }),

      listComments: (owner, name, targetType, targetNumber) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.listComments(repo.id, targetType, targetNumber);
        }),

      createPullRequest: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const baseRef = normalizeBranchRef(input.baseRef ?? repo.defaultBranch);
          const headRef = normalizeBranchRef(input.headRef);
          // Validate both refs exist
          yield* git.resolveRef(repo.id, baseRef);
          yield* git.resolveRef(repo.id, headRef);
          const pr = yield* metadata.createPullRequest({
            repoId: repo.id,
            title: input.title,
            body: input.body,
            authorUsername: input.authorUsername,
            headRef,
            baseRef,
          });
          yield* webhooks.dispatch({
            event: "pull_request.opened",
            repoId: repo.id,
            payload: { repo: `${repo.owner}/${repo.name}`, number: pr.number, title: pr.title },
          });
          return pr;
        }),

      listPullRequests: (owner, name, state) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.listPullRequests(repo.id, state);
        }),

      getPullRequest: (owner, name, number) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.getPullRequest(repo.id, number);
        }),

      mergePullRequest: (owner, name, number, author) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const pr = yield* metadata.getPullRequest(repo.id, number);
          if (pr.state !== "open") {
            return yield* new ForgeValidationError({
              message: `Pull request #${number} is already ${pr.state}`,
            });
          }
          const merge = yield* git.mergeRefs(repo.id, {
            baseRef: pr.baseRef,
            headRef: pr.headRef,
            author,
            message: `Merge pull request #${pr.number}: ${pr.title}\n`,
          });
          const updated = yield* metadata.updatePullRequest(repo.id, number, {
            state: "merged",
            mergeCommitOid: merge.commitOid,
          });
          yield* webhooks.dispatch({
            event: "pull_request.merged",
            repoId: repo.id,
            payload: {
              repo: `${repo.owner}/${repo.name}`,
              number: updated.number,
              commitOid: merge.commitOid,
            },
          });
          return { pullRequest: updated, merge };
        }),

      gitInfoRefs: (owner, name, service) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.infoRefs(repo.id, service);
        }),

      gitUploadPack: (owner, name, requestBody) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.uploadPack(repo.id, requestBody);
        }),

      gitReceivePack: (owner, name, requestBody) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const res = yield* git.receivePack(repo.id, requestBody);
          yield* webhooks.dispatch({
            event: "push",
            repoId: repo.id,
            payload: { repo: `${repo.owner}/${repo.name}` },
          });
          return res;
        }),
    };
  }),
);
