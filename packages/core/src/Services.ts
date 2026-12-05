import { Context, type Effect, type Scope } from "effect";
import type {
  ForgeConflictError,
  ForgeNotFoundError,
  ForgeStorageError,
  ForgeUnauthorizedError,
} from "./Errors.js";
import type { Actor } from "./FactoryDomain.js";
import type {
  AccessTokenRecord,
  AuditActorType,
  AuditLogEntry,
  BranchProtectionRule,
  Comment,
  CommitStatus,
  CommitStatusState,
  Deployment,
  DeploymentStatus,
  Environment,
  Issue,
  IssueState,
  Organization,
  PermissionLevel,
  PullRequest,
  PullRequestReview,
  PullRequestReviewState,
  PullRequestState,
  Release,
  ReleaseAsset,
  RepoCollaborator,
  Repository,
  Team,
  User,
  Webhook,
} from "./Schema.js";

export interface CreateUserInput {
  readonly username: string;
  readonly email: string;
  readonly displayName?: string | undefined;
  readonly isAdmin?: boolean | undefined;
  readonly passwordHash?: string | null | undefined;
  readonly visibility?: string | undefined;
}

export interface UpdateUserInput {
  readonly displayName?: string | undefined;
  readonly email?: string | undefined;
  readonly passwordHash?: string | null | undefined;
  readonly visibility?: string | undefined;
}

export interface CreateRepoMetadataInput {
  readonly owner: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly isPrivate?: boolean | undefined;
}

export interface CreateIssueInput {
  readonly repoId: string;
  readonly title: string;
  readonly body?: string | undefined;
  readonly authorUsername: string;
  readonly labels?: ReadonlyArray<string> | undefined;
}

export interface UpdateIssueInput {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly state?: IssueState | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
}

export interface CreatePullRequestInput {
  readonly repoId: string;
  readonly title: string;
  readonly body?: string | undefined;
  readonly authorUsername: string;
  readonly headRef: string;
  readonly baseRef: string;
}

export interface UpdatePullRequestInput {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly state?: PullRequestState | undefined;
  readonly mergeCommitOid?: string | null | undefined;
  readonly mergedBy?: string | null | undefined;
}

export interface CreateWebhookOptions {
  readonly secret?: string | null | undefined;
  readonly isSystem?: boolean | undefined;
  readonly active?: boolean | undefined;
}

export interface UpdateWebhookInput {
  readonly url?: string | undefined;
  readonly events?: ReadonlyArray<string> | undefined;
  readonly active?: boolean | undefined;
  readonly secret?: string | null | undefined;
}

export interface CreateCommentInput {
  readonly repoId: string;
  readonly targetType: "issue" | "pull";
  readonly targetNumber: number;
  readonly authorUsername: string;
  readonly body: string;
}

export interface MetadataStoreShape {
  readonly createUser: (
    input: CreateUserInput,
  ) => Effect.Effect<User, ForgeConflictError | ForgeStorageError>;
  readonly getUserByUsername: (
    username: string,
  ) => Effect.Effect<User, ForgeNotFoundError | ForgeStorageError>;
  readonly getUserById: (id: string) => Effect.Effect<User, ForgeNotFoundError | ForgeStorageError>;
  readonly listUsers: () => Effect.Effect<ReadonlyArray<User>, ForgeStorageError>;
  readonly updateUser: (
    username: string,
    patch: UpdateUserInput,
  ) => Effect.Effect<User, ForgeNotFoundError | ForgeStorageError>;

  readonly createRepo: (
    input: CreateRepoMetadataInput,
  ) => Effect.Effect<Repository, ForgeConflictError | ForgeStorageError>;
  readonly getRepo: (
    owner: string,
    name: string,
  ) => Effect.Effect<Repository, ForgeNotFoundError | ForgeStorageError>;
  readonly listReposByOwner: (
    owner: string,
  ) => Effect.Effect<ReadonlyArray<Repository>, ForgeStorageError>;
  readonly listAllRepos: () => Effect.Effect<ReadonlyArray<Repository>, ForgeStorageError>;

  readonly createIssue: (input: CreateIssueInput) => Effect.Effect<Issue, ForgeStorageError>;
  readonly listIssues: (
    repoId: string,
    state?: IssueState,
  ) => Effect.Effect<ReadonlyArray<Issue>, ForgeStorageError>;
  readonly getIssue: (
    repoId: string,
    number: number,
  ) => Effect.Effect<Issue, ForgeNotFoundError | ForgeStorageError>;
  readonly updateIssue: (
    repoId: string,
    number: number,
    patch: UpdateIssueInput,
  ) => Effect.Effect<Issue, ForgeNotFoundError | ForgeStorageError>;

  readonly createPullRequest: (
    input: CreatePullRequestInput,
  ) => Effect.Effect<PullRequest, ForgeStorageError>;
  readonly listPullRequests: (
    repoId: string,
    state?: PullRequestState,
  ) => Effect.Effect<ReadonlyArray<PullRequest>, ForgeStorageError>;
  readonly getPullRequest: (
    repoId: string,
    number: number,
  ) => Effect.Effect<PullRequest, ForgeNotFoundError | ForgeStorageError>;
  readonly updatePullRequest: (
    repoId: string,
    number: number,
    patch: UpdatePullRequestInput,
  ) => Effect.Effect<PullRequest, ForgeNotFoundError | ForgeStorageError>;

  readonly addComment: (input: CreateCommentInput) => Effect.Effect<Comment, ForgeStorageError>;
  readonly listComments: (
    repoId: string,
    targetType: "issue" | "pull",
    targetNumber: number,
  ) => Effect.Effect<ReadonlyArray<Comment>, ForgeStorageError>;

  readonly saveAccessToken: (record: AccessTokenRecord) => Effect.Effect<void, ForgeStorageError>;
  readonly findAccessTokenByHash: (
    tokenHash: string,
  ) => Effect.Effect<AccessTokenRecord | undefined, ForgeStorageError>;
  readonly listAccessTokens: (
    userId: string,
  ) => Effect.Effect<ReadonlyArray<AccessTokenRecord>, ForgeStorageError>;
  readonly deleteAccessToken: (
    userId: string,
    tokenId: string,
  ) => Effect.Effect<void, ForgeStorageError>;

  readonly listWebhooks: (
    repoId: string,
  ) => Effect.Effect<ReadonlyArray<Webhook>, ForgeStorageError>;
  readonly createWebhook: (
    repoId: string,
    url: string,
    events: ReadonlyArray<string>,
    options?: CreateWebhookOptions,
  ) => Effect.Effect<Webhook, ForgeStorageError>;
  readonly listSystemWebhooks: () => Effect.Effect<ReadonlyArray<Webhook>, ForgeStorageError>;
  readonly updateWebhook: (
    id: string,
    patch: UpdateWebhookInput,
  ) => Effect.Effect<Webhook, ForgeNotFoundError | ForgeStorageError>;
}

export class MetadataStore extends Context.Service<MetadataStore, MetadataStoreShape>()(
  "@effect-forge/core/MetadataStore",
) {}

export interface StoredBlob {
  readonly data: Uint8Array;
  readonly contentType: string;
}

export interface BlobStoreShape {
  readonly get: (key: string) => Effect.Effect<StoredBlob | undefined, ForgeStorageError>;
  readonly put: (
    key: string,
    data: Uint8Array,
    contentType?: string,
  ) => Effect.Effect<void, ForgeStorageError>;
  readonly delete: (key: string) => Effect.Effect<void, ForgeStorageError>;
}

export class BlobStore extends Context.Service<BlobStore, BlobStoreShape>()(
  "@effect-forge/core/BlobStore",
) {}

export interface AuthServiceShape {
  readonly createToken: (
    userId: string,
    name: string,
    scopes?: ReadonlyArray<string>,
    options?: { readonly isService?: boolean | undefined },
  ) => Effect.Effect<
    { readonly token: string; readonly record: AccessTokenRecord },
    ForgeStorageError
  >;
  readonly createServiceToken: (
    userId: string,
    name: string,
    scopes?: ReadonlyArray<string>,
  ) => Effect.Effect<
    { readonly token: string; readonly record: AccessTokenRecord },
    ForgeStorageError
  >;
  readonly authenticate: (
    authorizationHeader: string | undefined,
  ) => Effect.Effect<User, ForgeUnauthorizedError | ForgeNotFoundError | ForgeStorageError>;
  readonly authenticateActor: (
    authorizationHeader: string | undefined,
  ) => Effect.Effect<Actor, ForgeUnauthorizedError | ForgeNotFoundError | ForgeStorageError>;
  readonly authenticateBasic: (
    username: string,
    password: string,
  ) => Effect.Effect<User, ForgeUnauthorizedError | ForgeNotFoundError | ForgeStorageError>;
}

export class AuthService extends Context.Service<AuthService, AuthServiceShape>()(
  "@effect-forge/core/AuthService",
) {}

export interface WebhookEvent {
  readonly event: string;
  readonly repoId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface WebhookDispatcherShape {
  readonly dispatch: (event: WebhookEvent) => Effect.Effect<void>;
}

export class WebhookDispatcher extends Context.Service<WebhookDispatcher, WebhookDispatcherShape>()(
  "@effect-forge/core/WebhookDispatcher",
) {}

export interface CreatePullRequestReviewInput {
  readonly repoId: string;
  readonly pullNumber: number;
  readonly authorUsername: string;
  readonly state: PullRequestReviewState;
  readonly body?: string | undefined;
  readonly commitOid?: string | null | undefined;
  readonly official?: boolean | undefined;
  readonly dismissed?: boolean | undefined;
}

export interface UpsertBranchProtectionInput {
  readonly repoId: string;
  readonly branchPattern: string;
  readonly requireApprovals?: number | undefined;
  readonly allowForcePush?: boolean | undefined;
  readonly enablePush?: boolean | undefined;
  readonly enableStatusCheck?: boolean | undefined;
  readonly statusCheckContexts?: ReadonlyArray<string> | undefined;
  readonly blockOnRejectedReviews?: boolean | undefined;
  readonly dismissStaleApprovals?: boolean | undefined;
  readonly enableMergeWhitelist?: boolean | undefined;
  readonly mergeWhitelistUsernames?: ReadonlyArray<string> | undefined;
}

export interface CollaborationStoreShape {
  readonly addPullRequestReview: (
    input: CreatePullRequestReviewInput,
  ) => Effect.Effect<PullRequestReview, ForgeStorageError>;
  readonly listPullRequestReviews: (
    repoId: string,
    pullNumber: number,
  ) => Effect.Effect<ReadonlyArray<PullRequestReview>, ForgeStorageError>;
  readonly dismissStaleReviews: (
    repoId: string,
    pullNumber: number,
  ) => Effect.Effect<void, ForgeStorageError>;
  readonly upsertBranchProtection: (
    input: UpsertBranchProtectionInput,
  ) => Effect.Effect<BranchProtectionRule, ForgeStorageError>;
  readonly listBranchProtections: (
    repoId: string,
  ) => Effect.Effect<ReadonlyArray<BranchProtectionRule>, ForgeStorageError>;
  readonly deleteBranchProtection: (
    repoId: string,
    branchPattern: string,
  ) => Effect.Effect<void, ForgeStorageError>;
}

export class CollaborationStore extends Context.Service<
  CollaborationStore,
  CollaborationStoreShape
>()("@effect-forge/core/CollaborationStore") {}

export interface CreateOrganizationInput {
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
}

export interface CreateTeamInput {
  readonly orgId: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly permission?: PermissionLevel | undefined;
}

export interface CreateReleaseInput {
  readonly repoId: string;
  readonly tagName: string;
  readonly title: string;
  readonly body?: string | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
  readonly authorUsername: string;
}

export interface CreateReleaseAssetInput {
  readonly releaseId: string;
  readonly name: string;
  readonly contentType: string;
  readonly size: number;
  readonly blobKey: string;
}

export interface MultiTenantStoreShape {
  readonly createOrg: (
    input: CreateOrganizationInput,
  ) => Effect.Effect<Organization, ForgeConflictError | ForgeStorageError>;
  readonly getOrgByName: (
    name: string,
  ) => Effect.Effect<Organization, ForgeNotFoundError | ForgeStorageError>;
  readonly listOrgs: () => Effect.Effect<ReadonlyArray<Organization>, ForgeStorageError>;

  readonly createTeam: (
    input: CreateTeamInput,
  ) => Effect.Effect<Team, ForgeConflictError | ForgeStorageError>;
  readonly listTeams: (orgId: string) => Effect.Effect<ReadonlyArray<Team>, ForgeStorageError>;
  readonly addTeamMember: (
    orgId: string,
    teamName: string,
    username: string,
  ) => Effect.Effect<Team, ForgeNotFoundError | ForgeStorageError>;

  readonly upsertCollaborator: (
    repoId: string,
    username: string,
    permission: PermissionLevel,
  ) => Effect.Effect<RepoCollaborator, ForgeStorageError>;
  readonly listCollaborators: (
    repoId: string,
  ) => Effect.Effect<ReadonlyArray<RepoCollaborator>, ForgeStorageError>;

  readonly createRelease: (
    input: CreateReleaseInput,
  ) => Effect.Effect<Release, ForgeConflictError | ForgeStorageError>;
  readonly getRelease: (
    repoId: string,
    releaseId: string,
  ) => Effect.Effect<Release, ForgeNotFoundError | ForgeStorageError>;
  readonly listReleases: (
    repoId: string,
  ) => Effect.Effect<ReadonlyArray<Release>, ForgeStorageError>;
  readonly addReleaseAsset: (
    repoId: string,
    input: CreateReleaseAssetInput,
  ) => Effect.Effect<ReleaseAsset, ForgeNotFoundError | ForgeStorageError>;
}

export class MultiTenantStore extends Context.Service<MultiTenantStore, MultiTenantStoreShape>()(
  "@effect-forge/core/MultiTenantStore",
) {}

export interface SetCommitStatusInput {
  readonly repoId: string;
  readonly commitOid: string;
  readonly context: string;
  readonly state: CommitStatusState;
  readonly description?: string | undefined;
  readonly targetUrl?: string | null | undefined;
}

export interface CommitStatusStoreShape {
  readonly setStatus: (
    input: SetCommitStatusInput,
  ) => Effect.Effect<CommitStatus, ForgeStorageError>;
  readonly listStatuses: (
    repoId: string,
    commitOid: string,
  ) => Effect.Effect<ReadonlyArray<CommitStatus>, ForgeStorageError>;
}

export class CommitStatusStore extends Context.Service<CommitStatusStore, CommitStatusStoreShape>()(
  "@effect-forge/core/CommitStatusStore",
) {}

export type ForgeGitEvent =
  | {
      readonly _tag: "Push";
      readonly repoId: string;
      readonly owner: string;
      readonly name: string;
      readonly ref: string;
      readonly commitOid: string;
    }
  | {
      readonly _tag: "PullRequest";
      readonly repoId: string;
      readonly owner: string;
      readonly name: string;
      readonly number: number;
      readonly headRef: string;
      readonly baseRef: string;
      readonly commitOid: string;
    };

export interface GitEventDispatcherShape {
  readonly emit: (event: ForgeGitEvent) => Effect.Effect<void>;
}

export class GitEventDispatcher extends Context.Service<
  GitEventDispatcher,
  GitEventDispatcherShape
>()("@effect-forge/core/GitEventDispatcher") {}

export type GitEventHandler = (event: ForgeGitEvent) => Effect.Effect<void>;

export interface GitEventBusShape {
  readonly publish: (event: ForgeGitEvent) => Effect.Effect<void>;
  readonly subscribe: (handler: GitEventHandler) => Effect.Effect<void, never, Scope.Scope>;
}

export class GitEventBus extends Context.Service<GitEventBus, GitEventBusShape>()(
  "@effect-forge/core/GitEventBus",
) {}

export interface UpsertEnvironmentInput {
  readonly repoId: string;
  readonly name: string;
  readonly requireApproval?: boolean | undefined;
  readonly reviewers?: ReadonlyArray<string> | undefined;
}

export interface CreateDeploymentInput {
  readonly repoId: string;
  readonly environment: string;
  readonly commitOid: string;
  readonly ref: string;
  readonly status?: DeploymentStatus | undefined;
  readonly requestedBy: string;
  readonly approvedBy?: string | null | undefined;
  readonly summary?: string | undefined;
}

export interface UpdateDeploymentInput {
  readonly status?: DeploymentStatus | undefined;
  readonly approvedBy?: string | null | undefined;
  readonly summary?: string | undefined;
}

export interface EnvironmentStoreShape {
  readonly upsertEnvironment: (
    input: UpsertEnvironmentInput,
  ) => Effect.Effect<Environment, ForgeStorageError>;
  readonly getEnvironment: (
    repoId: string,
    name: string,
  ) => Effect.Effect<Environment, ForgeNotFoundError | ForgeStorageError>;
  readonly listEnvironments: (
    repoId: string,
  ) => Effect.Effect<ReadonlyArray<Environment>, ForgeStorageError>;
  readonly createDeployment: (
    input: CreateDeploymentInput,
  ) => Effect.Effect<Deployment, ForgeStorageError>;
  readonly getDeployment: (
    repoId: string,
    deploymentId: string,
  ) => Effect.Effect<Deployment, ForgeNotFoundError | ForgeStorageError>;
  readonly updateDeployment: (
    repoId: string,
    deploymentId: string,
    patch: UpdateDeploymentInput,
  ) => Effect.Effect<Deployment, ForgeNotFoundError | ForgeStorageError>;
  readonly listDeployments: (
    repoId: string,
    environment?: string,
  ) => Effect.Effect<ReadonlyArray<Deployment>, ForgeStorageError>;
}

export class EnvironmentStore extends Context.Service<EnvironmentStore, EnvironmentStoreShape>()(
  "@effect-forge/core/EnvironmentStore",
) {}

export interface RecordAuditInput {
  readonly repoId: string;
  readonly actor: string;
  readonly actorType?: AuditActorType | undefined;
  readonly action: string;
  readonly target: string;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface AuditStoreShape {
  readonly record: (input: RecordAuditInput) => Effect.Effect<AuditLogEntry, ForgeStorageError>;
  readonly listByRepo: (
    repoId: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, ForgeStorageError>;
}

export class AuditStore extends Context.Service<AuditStore, AuditStoreShape>()(
  "@effect-forge/core/AuditStore",
) {}
