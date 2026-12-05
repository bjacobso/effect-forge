import {
  bytesToHex,
  encodeCommit,
  encodeTree,
  GitBackend,
  type GitBackendShape,
  type GitCommit,
  type GitError,
  type GitIdentity,
  type GitProtocolOptions,
  type GitRef,
  type GitSmartService,
  type GitTreeEntry,
  type MergeResult,
  type Oid,
  parseCommit,
  parsePktLines,
  parseTree,
  type SmartHttpResponse,
} from "@effect-forge/git";
import { Context, Effect, Layer, Option, type Scope } from "effect";
import {
  type ArchiveFileEntry,
  type ArchiveFormat,
  createTarGzArchive,
  createZipArchive,
} from "./Archive.js";
import {
  type ForgeError,
  ForgeForbiddenError,
  ForgeNotFoundError,
  ForgeUnauthorizedError,
  ForgeValidationError,
} from "./Errors.js";
import {
  branchProtectionToMergePolicy,
  commitStatusToCheck,
  evaluateGate,
  type FactoryEvent,
  type FactoryEventHandler,
  FactoryEventStore,
  type FactoryRole,
  formatGateBlocker,
  type Gate,
  makeInMemoryFactoryEventStore,
  type MergePolicy,
  mergePolicyToBranchProtectionInput,
  permissionToFactoryRole,
  pullRequestReviewToFactoryReview,
  type SequencedFactoryEvent,
} from "./FactoryDomain.js";
import {
  makeInMemoryAuditStore,
  makeInMemoryBlobStore,
  makeInMemoryCollaborationStore,
  makeInMemoryCommitStatusStore,
  makeInMemoryEnvironmentStore,
  makeInMemoryMultiTenantStore,
} from "./InMemory.js";
import { nextId, nowIso, nowUnixSeconds } from "./Runtime.js";
import type {
  AccessTokenRecord,
  AuditActorType,
  AuditLogEntry,
  BranchProtectionRule,
  Comment,
  CommitStatus,
  CommitStatusState,
  Deployment,
  Environment,
  Issue,
  IssueState,
  MergeStrategy,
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
  SecretMetadata,
  Team,
  User,
  Webhook,
} from "./Schema.js";
import { makeInMemorySecretsStore, SecretsKey, SecretsStore, verifyPassword } from "./Secrets.js";
import {
  AuditStore,
  AuthService,
  BlobStore,
  CollaborationStore,
  CommitStatusStore,
  type CreateOrganizationInput,
  type CreateUserInput,
  type CreateWebhookOptions,
  EnvironmentStore,
  type ForgeGitEvent,
  GitEventBus,
  GitEventDispatcher,
  MetadataStore,
  MultiTenantStore,
  type UpdateIssueInput,
  type UpdateUserInput,
  type UpdateWebhookInput,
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

export interface ProvisionRepoInput {
  readonly owner: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly isPrivate?: boolean | undefined;
  readonly files: Readonly<Record<string, string | Uint8Array>>;
  readonly author?: GitIdentity | undefined;
  readonly commitMessage?: string | undefined;
}

export interface ProvisionRepoResult {
  readonly repo: Repository;
  readonly commitOid: Oid;
}

export interface SetForgeCommitStatusInput {
  readonly context: string;
  readonly state: CommitStatusState;
  readonly description?: string | undefined;
  readonly targetUrl?: string | null | undefined;
}

export interface MergePullRequestOptions {
  readonly strategy?: MergeStrategy | undefined;
  readonly mergedBy?: string | undefined;
}

export interface ExportArchiveResult {
  readonly data: Uint8Array;
  readonly contentType: string;
  readonly filename: string;
}

export interface ForgeServiceShape {
  readonly createUser: (input: CreateUserInput) => Effect.Effect<User, ForgeError>;
  readonly getUser: (username: string) => Effect.Effect<User, ForgeError>;
  readonly listUsers: () => Effect.Effect<ReadonlyArray<User>, ForgeError>;
  readonly updateUser: (
    username: string,
    patch: UpdateUserInput,
  ) => Effect.Effect<User, ForgeError>;
  readonly authenticateBasic: (
    username: string,
    password: string,
  ) => Effect.Effect<User, ForgeError>;
  readonly createAccessToken: (
    username: string,
    name: string,
    scopes?: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly token: string; readonly record: AccessTokenRecord }, ForgeError>;
  readonly createServiceToken: (
    username: string,
    name: string,
    scopes?: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly token: string; readonly record: AccessTokenRecord }, ForgeError>;
  readonly listAccessTokens: (
    username: string,
  ) => Effect.Effect<ReadonlyArray<AccessTokenRecord>, ForgeError>;
  readonly deleteAccessToken: (
    username: string,
    tokenId: string,
  ) => Effect.Effect<void, ForgeError>;

  readonly createRepo: (input: CreateForgeRepoInput) => Effect.Effect<Repository, ForgeError>;
  readonly provisionRepo: (
    input: ProvisionRepoInput,
  ) => Effect.Effect<ProvisionRepoResult, ForgeError>;
  readonly getRepo: (owner: string, name: string) => Effect.Effect<Repository, ForgeError>;
  readonly listReposByOwner: (
    owner: string,
  ) => Effect.Effect<ReadonlyArray<Repository>, ForgeError>;
  readonly listAccessibleRepos: (
    username: string,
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
  readonly setCommitStatus: (
    owner: string,
    name: string,
    commitOid: string,
    input: SetForgeCommitStatusInput,
  ) => Effect.Effect<CommitStatus, ForgeError>;
  readonly listCommitStatuses: (
    owner: string,
    name: string,
    commitOid: string,
  ) => Effect.Effect<ReadonlyArray<CommitStatus>, ForgeError>;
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
  readonly exportArchive: (
    owner: string,
    name: string,
    ref: string,
    format: ArchiveFormat,
  ) => Effect.Effect<ExportArchiveResult, ForgeError>;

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
  readonly addPullRequestReview: (
    owner: string,
    name: string,
    number: number,
    input: {
      readonly authorUsername: string;
      readonly state: PullRequestReviewState;
      readonly body?: string | undefined;
    },
  ) => Effect.Effect<PullRequestReview, ForgeError>;
  readonly listPullRequestReviews: (
    owner: string,
    name: string,
    number: number,
  ) => Effect.Effect<ReadonlyArray<PullRequestReview>, ForgeError>;
  readonly mergePullRequest: (
    owner: string,
    name: string,
    number: number,
    author: GitIdentity,
    options?: MergePullRequestOptions,
  ) => Effect.Effect<
    { readonly pullRequest: PullRequest; readonly merge: MergeResult },
    ForgeError
  >;

  readonly setBranchProtection: (
    owner: string,
    name: string,
    input: {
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
    },
  ) => Effect.Effect<BranchProtectionRule, ForgeError>;
  readonly listBranchProtections: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<BranchProtectionRule>, ForgeError>;
  readonly deleteBranchProtection: (
    owner: string,
    name: string,
    branchPattern: string,
  ) => Effect.Effect<void, ForgeError>;

  readonly setMergePolicy: (
    owner: string,
    name: string,
    policy: MergePolicy,
  ) => Effect.Effect<MergePolicy, ForgeError>;
  readonly getMergePolicy: (
    owner: string,
    name: string,
    branch: string,
  ) => Effect.Effect<MergePolicy | undefined, ForgeError>;
  readonly listMergePolicies: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<MergePolicy>, ForgeError>;
  readonly evaluateChangeGate: (
    owner: string,
    name: string,
    number: number,
    viewer: string | undefined,
  ) => Effect.Effect<Gate, ForgeError>;

  readonly appendFactoryEvent: (
    event: FactoryEvent,
  ) => Effect.Effect<SequencedFactoryEvent, ForgeError>;
  readonly listFactoryEventsSince: (
    lastSeq: number,
  ) => Effect.Effect<ReadonlyArray<SequencedFactoryEvent>, ForgeError>;
  readonly subscribeFactoryEvents: (
    handler: FactoryEventHandler,
  ) => Effect.Effect<void, never, Scope.Scope>;

  readonly createWebhook: (
    owner: string,
    name: string,
    url: string,
    events: ReadonlyArray<string>,
    options?: CreateWebhookOptions,
  ) => Effect.Effect<Webhook, ForgeError>;
  readonly listWebhooks: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<Webhook>, ForgeError>;
  readonly listSystemWebhooks: () => Effect.Effect<ReadonlyArray<Webhook>, ForgeError>;
  readonly createSystemWebhook: (input: {
    readonly url: string;
    readonly events: ReadonlyArray<string>;
    readonly secret?: string | null | undefined;
    readonly active?: boolean | undefined;
  }) => Effect.Effect<Webhook, ForgeError>;
  readonly updateSystemWebhook: (
    id: string,
    patch: UpdateWebhookInput,
  ) => Effect.Effect<Webhook, ForgeError>;

  readonly createOrg: (input: CreateOrganizationInput) => Effect.Effect<Organization, ForgeError>;
  readonly getOrg: (name: string) => Effect.Effect<Organization, ForgeError>;
  readonly listOrgs: () => Effect.Effect<ReadonlyArray<Organization>, ForgeError>;
  readonly createTeam: (
    orgName: string,
    input: {
      readonly name: string;
      readonly description?: string | undefined;
      readonly permission?: PermissionLevel | undefined;
    },
  ) => Effect.Effect<Team, ForgeError>;
  readonly listTeams: (orgName: string) => Effect.Effect<ReadonlyArray<Team>, ForgeError>;
  readonly addTeamMember: (
    orgName: string,
    teamName: string,
    username: string,
  ) => Effect.Effect<Team, ForgeError>;
  readonly addCollaborator: (
    owner: string,
    name: string,
    username: string,
    permission?: PermissionLevel,
  ) => Effect.Effect<RepoCollaborator, ForgeError>;
  readonly listCollaborators: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<RepoCollaborator>, ForgeError>;
  readonly checkRepoAccess: (
    owner: string,
    name: string,
    username: string | undefined,
    required: PermissionLevel,
  ) => Effect.Effect<boolean, ForgeError>;

  readonly createRelease: (
    owner: string,
    name: string,
    input: {
      readonly tagName: string;
      readonly title: string;
      readonly body?: string | undefined;
      readonly draft?: boolean | undefined;
      readonly prerelease?: boolean | undefined;
      readonly authorUsername: string;
    },
  ) => Effect.Effect<Release, ForgeError>;
  readonly listReleases: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<Release>, ForgeError>;
  readonly uploadReleaseAsset: (
    owner: string,
    name: string,
    releaseId: string,
    input: {
      readonly name: string;
      readonly contentType?: string | undefined;
      readonly data: Uint8Array;
    },
  ) => Effect.Effect<ReleaseAsset, ForgeError>;
  readonly downloadReleaseAsset: (
    owner: string,
    name: string,
    releaseId: string,
    assetName: string,
  ) => Effect.Effect<{ readonly asset: ReleaseAsset; readonly data: Uint8Array }, ForgeError>;

  readonly setSecret: (
    owner: string,
    name: string,
    secretName: string,
    value: string,
    options?: {
      readonly environment?: string | null | undefined;
      readonly actor?: string | undefined;
      readonly actorType?: AuditActorType | undefined;
    },
  ) => Effect.Effect<SecretMetadata, ForgeError>;
  readonly listSecretNames: (
    owner: string,
    name: string,
    environment?: string | null,
  ) => Effect.Effect<ReadonlyArray<SecretMetadata>, ForgeError>;
  readonly deleteSecret: (
    owner: string,
    name: string,
    secretName: string,
    environment?: string | null,
  ) => Effect.Effect<void, ForgeError>;
  readonly resolveSecrets: (
    owner: string,
    name: string,
    environment?: string | null,
  ) => Effect.Effect<Readonly<Record<string, string>>, ForgeError>;

  readonly upsertEnvironment: (
    owner: string,
    name: string,
    input: {
      readonly name: string;
      readonly requireApproval?: boolean | undefined;
      readonly reviewers?: ReadonlyArray<string> | undefined;
    },
  ) => Effect.Effect<Environment, ForgeError>;
  readonly listEnvironments: (
    owner: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<Environment>, ForgeError>;
  readonly createDeployment: (
    owner: string,
    name: string,
    input: {
      readonly environment: string;
      readonly ref?: string | undefined;
      readonly commitOid?: string | undefined;
      readonly requestedBy: string;
      readonly actorType?: AuditActorType | undefined;
      readonly summary?: string | undefined;
    },
  ) => Effect.Effect<Deployment, ForgeError>;
  readonly approveDeployment: (
    owner: string,
    name: string,
    deploymentId: string,
    approver: string,
    options?: { readonly summary?: string | undefined },
  ) => Effect.Effect<Deployment, ForgeError>;
  readonly rollbackDeployment: (
    owner: string,
    name: string,
    deploymentId: string,
    actor: string,
    options?: { readonly summary?: string | undefined },
  ) => Effect.Effect<Deployment, ForgeError>;
  readonly listDeployments: (
    owner: string,
    name: string,
    environment?: string,
  ) => Effect.Effect<ReadonlyArray<Deployment>, ForgeError>;

  readonly recordAudit: (
    owner: string,
    name: string,
    input: {
      readonly actor: string;
      readonly actorType?: AuditActorType | undefined;
      readonly action: string;
      readonly target: string;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    },
  ) => Effect.Effect<AuditLogEntry, ForgeError>;
  readonly listAuditLogs: (
    owner: string,
    name: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, ForgeError>;

  readonly gitInfoRefs: (
    owner: string,
    name: string,
    service: GitSmartService,
    options?: GitProtocolOptions,
  ) => Effect.Effect<SmartHttpResponse, ForgeError>;
  readonly gitUploadPack: (
    owner: string,
    name: string,
    requestBody: Uint8Array,
    options?: GitProtocolOptions,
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

const stripBranchPrefix = (ref: string): string =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;

const matchesBranchPattern = (pattern: string, branchName: string): boolean => {
  if (pattern === "*" || pattern === branchName) return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(branchName);
};

const sha256Hex = (input: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const encoded = new TextEncoder().encode(input);
    const bytes = new Uint8Array(encoded.byteLength);
    bytes.set(encoded);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return bytesToHex(new Uint8Array(digest));
  });

interface TreeNode {
  readonly files: Map<string, { readonly mode: string; readonly oid: Oid }>;
  readonly dirs: Map<string, TreeNode>;
}

const emptyTreeNode = (): TreeNode => ({ files: new Map(), dirs: new Map() });

const flattenTreeOid = (
  git: GitBackendShape,
  repoId: string,
  treeOid: Oid,
  prefix = "",
): Effect.Effect<Map<string, { readonly mode: string; readonly oid: Oid }>, GitError> =>
  Effect.gen(function* () {
    const result = new Map<string, { readonly mode: string; readonly oid: Oid }>();
    const treeObj = yield* git.getObject(repoId, treeOid);
    const entries = yield* parseTree(treeObj.content);
    for (const entry of entries) {
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "tree") {
        const sub = yield* flattenTreeOid(git, repoId, entry.oid, fullPath);
        for (const [k, v] of sub) result.set(k, v);
      } else {
        result.set(fullPath, { mode: entry.mode, oid: entry.oid });
      }
    }
    return result;
  });

const writeTreeFromFlatMap = (
  git: GitBackendShape,
  repoId: string,
  files: ReadonlyMap<string, { readonly mode: string; readonly oid: Oid }>,
): Effect.Effect<Oid, GitError> => {
  const root = emptyTreeNode();
  for (const [filePath, entry] of files) {
    const parts = filePath.split("/").filter((s) => s.length > 0);
    if (parts.length === 0) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      let child = node.dirs.get(seg);
      if (!child) {
        child = emptyTreeNode();
        node.dirs.set(seg, child);
      }
      node = child;
    }
    node.files.set(parts[parts.length - 1]!, entry);
  }

  const writeNode = (node: TreeNode): Effect.Effect<Oid, GitError> =>
    Effect.gen(function* () {
      const entries: Array<Pick<GitTreeEntry, "mode" | "name" | "oid">> = [];
      for (const [name, file] of node.files) {
        entries.push({ mode: file.mode, name, oid: file.oid });
      }
      for (const [name, child] of node.dirs) {
        const childOid = yield* writeNode(child);
        entries.push({ mode: "040000", name, oid: childOid });
      }
      return yield* git.putObject(repoId, "tree", encodeTree(entries));
    });

  return writeNode(root);
};

const overlayTreeOids = (
  git: GitBackendShape,
  repoId: string,
  baseTreeOid: Oid,
  overlayTreeOid: Oid,
): Effect.Effect<Oid, GitError> =>
  Effect.gen(function* () {
    const merged = yield* flattenTreeOid(git, repoId, baseTreeOid);
    const headFiles = yield* flattenTreeOid(git, repoId, overlayTreeOid);
    for (const [path, entry] of headFiles) {
      merged.set(path, entry);
    }
    return yield* writeTreeFromFlatMap(git, repoId, merged);
  });

const collectArchiveEntries = (
  git: GitBackendShape,
  repoId: string,
  ref: string,
  archivePrefix: string,
  subpath = "",
): Effect.Effect<Array<ArchiveFileEntry>, GitError> =>
  Effect.gen(function* () {
    const entries = yield* git.listTree(repoId, ref, subpath || undefined);
    const files: Array<ArchiveFileEntry> = [];
    for (const entry of entries) {
      const relPath = subpath ? `${subpath}/${entry.name}` : entry.name;
      if (entry.kind === "tree") {
        const nested = yield* collectArchiveEntries(git, repoId, ref, archivePrefix, relPath);
        files.push(...nested);
      } else if (entry.kind === "blob" || entry.kind === "symlink") {
        const content = yield* git.readBlob(repoId, ref, relPath);
        const mode = Number.parseInt(entry.mode, 8);
        files.push({
          path: `${archivePrefix}/${relPath}`,
          content,
          mode: Number.isNaN(mode) ? 0o644 : mode & 0o777,
        });
      }
    }
    return files;
  });

const permissionRank = (permission: PermissionLevel): number => {
  switch (permission) {
    case "read":
      return 1;
    case "write":
      return 2;
    case "admin":
      return 3;
  }
};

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
    const collabOpt = yield* Effect.serviceOption(CollaborationStore);
    const collab = Option.isSome(collabOpt) ? collabOpt.value : makeInMemoryCollaborationStore();
    const multiTenantOpt = yield* Effect.serviceOption(MultiTenantStore);
    const multiTenant = Option.isSome(multiTenantOpt)
      ? multiTenantOpt.value
      : makeInMemoryMultiTenantStore();
    const blobStoreOpt = yield* Effect.serviceOption(BlobStore);
    const blobStore = Option.isSome(blobStoreOpt) ? blobStoreOpt.value : makeInMemoryBlobStore();
    const commitStatusOpt = yield* Effect.serviceOption(CommitStatusStore);
    const commitStatuses = Option.isSome(commitStatusOpt)
      ? commitStatusOpt.value
      : makeInMemoryCommitStatusStore();
    const secretsKeyOpt = yield* Effect.serviceOption(SecretsKey);
    const secretsStoreOpt = yield* Effect.serviceOption(SecretsStore);
    const secretsStore = Option.isSome(secretsStoreOpt)
      ? secretsStoreOpt.value
      : makeInMemorySecretsStore(
          Option.isSome(secretsKeyOpt) ? secretsKeyOpt.value.key : undefined,
        );
    const environmentStoreOpt = yield* Effect.serviceOption(EnvironmentStore);
    const environmentStore = Option.isSome(environmentStoreOpt)
      ? environmentStoreOpt.value
      : makeInMemoryEnvironmentStore();
    const auditStoreOpt = yield* Effect.serviceOption(AuditStore);
    const auditStore = Option.isSome(auditStoreOpt)
      ? auditStoreOpt.value
      : makeInMemoryAuditStore();
    const factoryEventsOpt = yield* Effect.serviceOption(FactoryEventStore);
    const factoryEvents = Option.isSome(factoryEventsOpt)
      ? factoryEventsOpt.value
      : yield* makeInMemoryFactoryEventStore;
    const emitFactoryEvent = (event: FactoryEvent): Effect.Effect<void> =>
      Effect.ignore(factoryEvents.append(event));
    const gitEventOpt = yield* Effect.serviceOption(GitEventDispatcher);
    const gitBusOpt = yield* Effect.serviceOption(GitEventBus);
    const emitGitEvent = (event: ForgeGitEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (Option.isSome(gitEventOpt)) {
          yield* gitEventOpt.value.emit(event);
        }
        if (Option.isSome(gitBusOpt)) {
          yield* gitBusOpt.value.publish(event);
        }
      });
    const authOpt = yield* Effect.serviceOption(AuthService);

    const resolveRepo = (owner: string, rawName: string) =>
      metadata.getRepo(owner, stripGitSuffix(rawName));

    const checkRepoAccessInternal = (
      repo: Repository,
      username: string | undefined,
      required: PermissionLevel,
    ) =>
      Effect.gen(function* () {
        const neededRank = permissionRank(required);
        if (!repo.isPrivate && neededRank <= permissionRank("read")) {
          return true;
        }
        if (!username) {
          return false;
        }
        const lowerUser = username.toLowerCase();
        if (repo.owner.toLowerCase() === lowerUser) {
          return true;
        }
        const user = yield* Effect.catch(metadata.getUserByUsername(username), () =>
          Effect.succeed(undefined),
        );
        if (user?.isAdmin) {
          return true;
        }
        let maxRank = 0;
        const collaborators = yield* multiTenant.listCollaborators(repo.id);
        for (const entry of collaborators) {
          if (entry.username.toLowerCase() === lowerUser) {
            maxRank = Math.max(maxRank, permissionRank(entry.permission));
          }
        }
        const org = yield* Effect.catch(multiTenant.getOrgByName(repo.owner), () =>
          Effect.succeed(undefined),
        );
        if (org) {
          const teams = yield* multiTenant.listTeams(org.id);
          for (const team of teams) {
            if (team.members.some((m) => m.toLowerCase() === lowerUser)) {
              maxRank = Math.max(maxRank, permissionRank(team.permission));
            }
          }
        }
        return maxRank >= neededRank;
      });

    const enforcePushProtection = (repoId: string, branchRef: string) =>
      Effect.gen(function* () {
        const branchName = stripBranchPrefix(branchRef);
        const rules = yield* collab.listBranchProtections(repoId);
        const matching = rules.filter((r) => matchesBranchPattern(r.branchPattern, branchName));
        for (const rule of matching) {
          if (rule.enablePush === false) {
            return yield* new ForgeForbiddenError({
              message: `Direct pushes to protected branch "${branchName}" are not allowed`,
            });
          }
        }
      });

    const dismissStaleReviewsForBranch = (repo: Repository, branchRef: string) =>
      Effect.gen(function* () {
        const normalized = normalizeBranchRef(branchRef);
        const openPrs = yield* metadata.listPullRequests(repo.id, "open");
        const rules = yield* collab.listBranchProtections(repo.id);
        for (const pr of openPrs) {
          if (normalizeBranchRef(pr.headRef) !== normalized) continue;
          const baseName = stripBranchPrefix(pr.baseRef);
          const matching = rules.filter((r) => matchesBranchPattern(r.branchPattern, baseName));
          if (matching.some((r) => r.dismissStaleApprovals === true)) {
            yield* collab.dismissStaleReviews(repo.id, pr.number);
          }
          yield* emitFactoryEvent({
            type: "change.updated",
            repo: `${repo.owner}/${repo.name}`,
            number: pr.number,
            reason: "pushed",
          });
        }
      });

    const buildRepoRoleMap = (repo: Repository) =>
      Effect.gen(function* () {
        const roles: Record<string, FactoryRole> = {
          [repo.owner.toLowerCase()]: "admin",
        };
        const users = yield* metadata.listUsers();
        for (const u of users) {
          if (u.isAdmin) {
            roles[u.username.toLowerCase()] = "admin";
          }
        }
        const collaborators = yield* multiTenant.listCollaborators(repo.id);
        for (const c of collaborators) {
          const key = c.username.toLowerCase();
          const role = permissionToFactoryRole(c.permission);
          if (roles[key] !== "admin") {
            roles[key] = role;
          }
        }
        const org = yield* Effect.catch(multiTenant.getOrgByName(repo.owner), () =>
          Effect.succeed(undefined),
        );
        if (org) {
          const teams = yield* multiTenant.listTeams(org.id);
          for (const team of teams) {
            const role = permissionToFactoryRole(team.permission);
            for (const member of team.members) {
              const key = member.toLowerCase();
              if (roles[key] !== "admin" && (role === "admin" || roles[key] !== "writer")) {
                roles[key] = role;
              }
            }
          }
        }
        return roles;
      });

    const evaluateChangeGateForRepo = (
      repo: Repository,
      pr: PullRequest,
      headOid: Oid,
      viewer: string | undefined,
    ) =>
      Effect.gen(function* () {
        const branchName = stripBranchPrefix(pr.baseRef);
        const rules = yield* collab.listBranchProtections(repo.id);
        const matchingRule = rules.find((r) => matchesBranchPattern(r.branchPattern, branchName));
        const policy = matchingRule ? branchProtectionToMergePolicy(matchingRule) : undefined;
        const statuses = yield* commitStatuses.listStatuses(repo.id, headOid);
        const reviews = yield* collab.listPullRequestReviews(repo.id, pr.number);
        const roles = yield* buildRepoRoleMap(repo);

        return evaluateGate({
          policy,
          change: {
            author: pr.authorUsername,
            headSha: headOid,
            mergeable: true,
          },
          checks: statuses.map(commitStatusToCheck),
          reviews: reviews
            .filter((r) => r.dismissed !== true)
            .map(pullRequestReviewToFactoryReview),
          viewer,
          roles,
        });
      });

    const enforceBranchProtection = (
      repo: Repository,
      pr: PullRequest,
      headOid: Oid,
      mergerUsername: string,
    ) =>
      Effect.gen(function* () {
        const gate = yield* evaluateChangeGateForRepo(repo, pr, headOid, mergerUsername);
        if (!gate.canMerge) {
          const message = gate.blockers.map(formatGateBlocker).join("; ");
          return yield* new ForgeForbiddenError({
            message:
              message || `Merge blocked by branch policy on "${stripBranchPrefix(pr.baseRef)}"`,
          });
        }
      });

    const executeMerge = (
      repoId: string,
      pr: PullRequest,
      author: GitIdentity,
      strategy: MergeStrategy,
    ): Effect.Effect<MergeResult, GitError> =>
      Effect.gen(function* () {
        if (strategy === "merge") {
          return yield* git.mergeRefs(repoId, {
            baseRef: pr.baseRef,
            headRef: pr.headRef,
            author,
            message: `Merge pull request #${pr.number}: ${pr.title}\n`,
          });
        }

        const baseOid = yield* git.resolveRef(repoId, pr.baseRef);
        const headOid = yield* git.resolveRef(repoId, pr.headRef);
        const baseObj = yield* git.getObject(repoId, baseOid);
        const baseCommit = yield* parseCommit(baseOid, baseObj.content);
        const headObj = yield* git.getObject(repoId, headOid);
        const headCommit = yield* parseCommit(headOid, headObj.content);

        if (strategy === "squash") {
          const mergedTree = yield* overlayTreeOids(git, repoId, baseCommit.tree, headCommit.tree);
          const squashBytes = encodeCommit({
            tree: mergedTree,
            parents: [baseOid],
            author,
            committer: author,
            message: `${pr.title} (#${pr.number})\n`,
          });
          const squashOid = yield* git.putObject(repoId, "commit", squashBytes);
          yield* git.updateRef(repoId, pr.baseRef, baseOid, squashOid);
          return { commitOid: squashOid, fastForward: false };
        }

        // strategy === "rebase"
        const baseHistory = yield* git.logCommits(repoId, baseOid, 1000);
        const baseAncestors = new Set<Oid>(baseHistory.map((c) => c.oid));

        const commitsToReplay: Array<GitCommit> = [];
        let cursor: Oid | undefined = headOid;
        while (cursor && !baseAncestors.has(cursor)) {
          const obj = yield* git.getObject(repoId, cursor);
          const commit: GitCommit = yield* parseCommit(cursor, obj.content);
          commitsToReplay.push(commit);
          cursor = commit.parents[0];
        }
        commitsToReplay.reverse();

        if (commitsToReplay.length === 0) {
          return { commitOid: baseOid, fastForward: true };
        }

        let currentParent = baseOid;
        let currentTree = baseCommit.tree;
        for (const commit of commitsToReplay) {
          const replayedTree = yield* overlayTreeOids(git, repoId, currentTree, commit.tree);
          const replayedBytes = encodeCommit({
            tree: replayedTree,
            parents: [currentParent],
            author: commit.author,
            committer: author,
            message: commit.message,
          });
          currentParent = yield* git.putObject(repoId, "commit", replayedBytes);
          currentTree = replayedTree;
        }

        yield* git.updateRef(repoId, pr.baseRef, baseOid, currentParent);
        return { commitOid: currentParent, fastForward: false };
      });

    return {
      createUser: (input) => metadata.createUser(input),
      getUser: (username) => metadata.getUserByUsername(username),
      listUsers: () => metadata.listUsers(),

      updateUser: (username, patch) => metadata.updateUser(username, patch),

      authenticateBasic: (username, password) =>
        Effect.gen(function* () {
          if (Option.isSome(authOpt)) {
            return yield* authOpt.value.authenticateBasic(username, password);
          }
          const user = yield* Effect.catch(metadata.getUserByUsername(username), () =>
            Effect.succeed(undefined),
          );
          if (user?.passwordHash) {
            const ok = yield* verifyPassword(password, user.passwordHash);
            if (ok) return user;
          }
          const hash = yield* sha256Hex(password);
          const record = yield* metadata.findAccessTokenByHash(hash);
          if (record) {
            const tokenUser = yield* metadata.getUserById(record.userId);
            if (!username || tokenUser.username.toLowerCase() === username.toLowerCase()) {
              return tokenUser;
            }
          }
          return yield* new ForgeUnauthorizedError({ message: "Invalid credentials" });
        }),

      createAccessToken: (username, name, scopes = ["repo", "user"]) =>
        Effect.gen(function* () {
          const user = yield* metadata.getUserByUsername(username);
          if (Option.isSome(authOpt)) {
            return yield* authOpt.value.createToken(user.id, name, scopes);
          }
          const rawBytes = new Uint8Array(24);
          globalThis.crypto.getRandomValues(rawBytes);
          const token = `ef_${bytesToHex(rawBytes)}`;
          const tokenHash = yield* sha256Hex(token);
          const record: AccessTokenRecord = {
            id: yield* nextId,
            userId: user.id,
            name,
            tokenHash,
            scopes: [...scopes],
            isService: false,
            createdAt: yield* nowIso,
          };
          yield* metadata.saveAccessToken(record);
          return { token, record };
        }),

      createServiceToken: (username, name, scopes = ["all"]) =>
        Effect.gen(function* () {
          const user = yield* metadata.getUserByUsername(username);
          if (Option.isSome(authOpt)) {
            return yield* authOpt.value.createServiceToken(user.id, name, scopes);
          }
          const rawBytes = new Uint8Array(24);
          globalThis.crypto.getRandomValues(rawBytes);
          const token = `ef_${bytesToHex(rawBytes)}`;
          const tokenHash = yield* sha256Hex(token);
          const record: AccessTokenRecord = {
            id: yield* nextId,
            userId: user.id,
            name,
            tokenHash,
            scopes: [...scopes],
            isService: true,
            createdAt: yield* nowIso,
          };
          yield* metadata.saveAccessToken(record);
          return { token, record };
        }),

      listAccessTokens: (username) =>
        Effect.gen(function* () {
          const user = yield* metadata.getUserByUsername(username);
          return yield* metadata.listAccessTokens(user.id);
        }),

      deleteAccessToken: (username, tokenId) =>
        Effect.gen(function* () {
          const user = yield* metadata.getUserByUsername(username);
          yield* metadata.deleteAccessToken(user.id, tokenId);
        }),

      createRepo: (input) =>
        Effect.gen(function* () {
          const defaultBranch = input.defaultBranch ?? "main";
          const repo = yield* metadata.createRepo({
            ...input,
            defaultBranch,
          });
          yield* git.initRepo(repo.id, defaultBranch);
          if (input.autoInit) {
            const timestamp = yield* nowUnixSeconds;
            yield* git.createCommit(repo.id, {
              ref: `refs/heads/${defaultBranch}`,
              files: {
                "README.md": `# ${repo.name}\n\n${repo.description || "Created with effect-forge."}\n`,
              },
              author: {
                name: input.owner,
                email: `${input.owner}@effect-forge.local`,
                timestamp,
                timezone: "+0000",
              },
              message: "Initial commit\n",
            });
          }
          yield* emitFactoryEvent({
            type: "repo.created",
            repo: `${repo.owner}/${repo.name}`,
          });
          return repo;
        }),

      provisionRepo: (input) =>
        Effect.gen(function* () {
          const defaultBranch = input.defaultBranch ?? "main";
          const repo = yield* metadata.createRepo({
            owner: input.owner,
            name: input.name,
            description: input.description,
            defaultBranch,
            isPrivate: input.isPrivate,
          });
          yield* git.initRepo(repo.id, defaultBranch);
          const ref = `refs/heads/${defaultBranch}`;
          const timestamp = yield* nowUnixSeconds;
          const commitOid = yield* git.createCommit(repo.id, {
            ref,
            files: input.files,
            author: input.author ?? {
              name: input.owner,
              email: `${input.owner}@effect-forge.local`,
              timestamp,
              timezone: "+0000",
            },
            message: input.commitMessage ?? "Initial commit\n",
          });
          yield* emitGitEvent({
            _tag: "Push",
            repoId: repo.id,
            owner: repo.owner,
            name: repo.name,
            ref,
            commitOid,
          });
          yield* emitFactoryEvent({
            type: "repo.created",
            repo: `${repo.owner}/${repo.name}`,
          });
          yield* emitFactoryEvent({
            type: "branch.updated",
            repo: `${repo.owner}/${repo.name}`,
            branch: defaultBranch,
            sha: commitOid,
          });
          yield* auditStore.record({
            repoId: repo.id,
            actor: input.author?.name ?? input.owner,
            actorType: "system",
            action: "repo.provisioned",
            target: `${repo.owner}/${repo.name}`,
            metadata: { defaultBranch, commitOid, fileCount: Object.keys(input.files).length },
          });
          return { repo, commitOid };
        }),

      getRepo: (owner, name) => resolveRepo(owner, name),
      listReposByOwner: (owner) => metadata.listReposByOwner(owner),

      listAccessibleRepos: (username) =>
        Effect.gen(function* () {
          const allRepos = yield* metadata.listAllRepos();
          const lower = username.toLowerCase();
          const result: Array<Repository> = [];
          for (const repo of allRepos) {
            if (repo.owner.toLowerCase() === lower) {
              result.push(repo);
              continue;
            }
            const collabs = yield* multiTenant.listCollaborators(repo.id);
            if (collabs.some((c) => c.username.toLowerCase() === lower)) {
              result.push(repo);
            }
          }
          return result;
        }),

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

      setCommitStatus: (owner, name, commitOid, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const status = yield* commitStatuses.setStatus({
            repoId: repo.id,
            commitOid,
            context: input.context,
            state: input.state,
            description: input.description,
            targetUrl: input.targetUrl,
          });
          yield* emitFactoryEvent({
            type: "checks.updated",
            repo: `${repo.owner}/${repo.name}`,
            sha: commitOid,
            conclusion:
              status.state === "success"
                ? "success"
                : status.state === "failure" || status.state === "error"
                  ? "failure"
                  : null,
          });
          return status;
        }),

      listCommitStatuses: (owner, name, commitOid) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* commitStatuses.listStatuses(repo.id, commitOid);
        }),

      commitFiles: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const ref = normalizeBranchRef(input.branch);
          yield* enforcePushProtection(repo.id, ref);
          const commitOid = yield* git.createCommit(repo.id, {
            ref,
            files: input.files,
            author: input.author,
            message: input.message,
          });
          yield* dismissStaleReviewsForBranch(repo, ref);
          yield* emitGitEvent({
            _tag: "Push",
            repoId: repo.id,
            owner: repo.owner,
            name: repo.name,
            ref,
            commitOid,
          });
          yield* emitFactoryEvent({
            type: "branch.updated",
            repo: `${repo.owner}/${repo.name}`,
            branch: stripBranchPrefix(ref),
            sha: commitOid,
          });
          return commitOid;
        }),

      exportArchive: (owner, name, ref, format) =>
        Effect.gen(function* () {
          if (format !== "tar.gz" && format !== "zip") {
            return yield* new ForgeValidationError({
              message: `Unsupported archive format: ${String(format)}`,
            });
          }
          const repo = yield* resolveRepo(owner, name);
          const safeRef = ref.replace(/[^a-zA-Z0-9._-]/g, "-");
          const prefix = `${repo.name}-${safeRef}`;
          const files = yield* collectArchiveEntries(git, repo.id, ref, prefix);

          if (format === "tar.gz") {
            const data = yield* createTarGzArchive(files);
            return {
              data,
              contentType: "application/gzip",
              filename: `${prefix}.tar.gz`,
            };
          }
          const defaultMtime = yield* nowUnixSeconds;
          const data = createZipArchive(files, defaultMtime);
          return {
            data,
            contentType: "application/zip",
            filename: `${prefix}.zip`,
          };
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
          const comment = yield* metadata.addComment({
            repoId: repo.id,
            targetType,
            targetNumber,
            authorUsername,
            body,
          });
          if (targetType === "pull") {
            yield* emitFactoryEvent({
              type: "change.updated",
              repo: `${repo.owner}/${repo.name}`,
              number: targetNumber,
              reason: "commented",
            });
          }
          return comment;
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
          const headOid = yield* git.resolveRef(repo.id, headRef);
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
          yield* emitGitEvent({
            _tag: "PullRequest",
            repoId: repo.id,
            owner: repo.owner,
            name: repo.name,
            number: pr.number,
            headRef,
            baseRef,
            commitOid: headOid,
          });
          yield* emitFactoryEvent({
            type: "change.updated",
            repo: `${repo.owner}/${repo.name}`,
            number: pr.number,
            reason: "opened",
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

      addPullRequestReview: (owner, name, number, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const pr = yield* metadata.getPullRequest(repo.id, number);
          if (
            input.state === "approved" &&
            pr.authorUsername.toLowerCase() === input.authorUsername.toLowerCase()
          ) {
            return yield* new ForgeForbiddenError({
              message: "Pull request authors cannot approve their own pull request",
            });
          }
          if (
            input.state === "changes_requested" &&
            (!input.body || input.body.trim().length === 0)
          ) {
            return yield* new ForgeValidationError({
              message: "Review body is required when requesting changes",
            });
          }
          const official = yield* checkRepoAccessInternal(repo, input.authorUsername, "write");
          const commitOid = yield* Effect.catch(git.resolveRef(repo.id, pr.headRef), () =>
            Effect.succeed(null),
          );
          const review = yield* collab.addPullRequestReview({
            repoId: repo.id,
            pullNumber: number,
            authorUsername: input.authorUsername,
            state: input.state,
            body: input.body,
            commitOid,
            official,
            dismissed: false,
          });
          yield* webhooks.dispatch({
            event: "pull_request_review.submitted",
            repoId: repo.id,
            payload: {
              repo: `${repo.owner}/${repo.name}`,
              number,
              reviewer: review.authorUsername,
              state: review.state,
            },
          });
          yield* emitFactoryEvent({
            type: "change.updated",
            repo: `${repo.owner}/${repo.name}`,
            number,
            reason: "reviewed",
          });
          return review;
        }),

      listPullRequestReviews: (owner, name, number) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          yield* metadata.getPullRequest(repo.id, number);
          return yield* collab.listPullRequestReviews(repo.id, number);
        }),

      mergePullRequest: (owner, name, number, author, options) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const pr = yield* metadata.getPullRequest(repo.id, number);
          if (pr.state !== "open") {
            return yield* new ForgeValidationError({
              message: `Pull request #${number} is already ${pr.state}`,
            });
          }
          const headOid = yield* git.resolveRef(repo.id, pr.headRef);
          const merger = options?.mergedBy ?? author.name;
          yield* enforceBranchProtection(repo, pr, headOid, merger);

          const strategy: MergeStrategy = options?.strategy ?? "merge";
          const merge = yield* executeMerge(repo.id, pr, author, strategy);
          const updated = yield* metadata.updatePullRequest(repo.id, number, {
            state: "merged",
            mergeCommitOid: merge.commitOid,
            mergedBy: merger,
          });
          yield* webhooks.dispatch({
            event: "pull_request.merged",
            repoId: repo.id,
            payload: {
              repo: `${repo.owner}/${repo.name}`,
              number: updated.number,
              commitOid: merge.commitOid,
              strategy,
            },
          });
          yield* emitFactoryEvent({
            type: "change.updated",
            repo: `${repo.owner}/${repo.name}`,
            number: updated.number,
            reason: "merged",
          });
          yield* emitFactoryEvent({
            type: "branch.updated",
            repo: `${repo.owner}/${repo.name}`,
            branch: stripBranchPrefix(pr.baseRef),
            sha: merge.commitOid,
          });
          yield* auditStore.record({
            repoId: repo.id,
            actor: merger,
            actorType: "human",
            action: "pull_request.merged",
            target: `#${updated.number}`,
            metadata: { commitOid: merge.commitOid, strategy },
          });
          return { pullRequest: updated, merge };
        }),

      setBranchProtection: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* collab.upsertBranchProtection({
            repoId: repo.id,
            branchPattern: input.branchPattern,
            requireApprovals: input.requireApprovals,
            allowForcePush: input.allowForcePush,
            enablePush: input.enablePush,
            enableStatusCheck: input.enableStatusCheck,
            statusCheckContexts: input.statusCheckContexts,
            blockOnRejectedReviews: input.blockOnRejectedReviews,
            dismissStaleApprovals: input.dismissStaleApprovals,
            enableMergeWhitelist: input.enableMergeWhitelist,
            mergeWhitelistUsernames: input.mergeWhitelistUsernames,
          });
        }),

      listBranchProtections: (owner, name) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* collab.listBranchProtections(repo.id);
        }),

      deleteBranchProtection: (owner, name, branchPattern) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* collab.deleteBranchProtection(repo.id, branchPattern);
        }),

      setMergePolicy: (owner, name, policy) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const rule = yield* collab.upsertBranchProtection(
            mergePolicyToBranchProtectionInput(repo.id, policy),
          );
          return branchProtectionToMergePolicy(rule);
        }),

      getMergePolicy: (owner, name, branch) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const rules = yield* collab.listBranchProtections(repo.id);
          const match = rules.find((r) => matchesBranchPattern(r.branchPattern, branch));
          return match ? branchProtectionToMergePolicy(match) : undefined;
        }),

      listMergePolicies: (owner, name) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const rules = yield* collab.listBranchProtections(repo.id);
          return rules.map(branchProtectionToMergePolicy);
        }),

      evaluateChangeGate: (owner, name, number, viewer) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const pr = yield* metadata.getPullRequest(repo.id, number);
          const headOid = yield* git.resolveRef(repo.id, pr.headRef);
          return yield* evaluateChangeGateForRepo(repo, pr, headOid, viewer);
        }),

      appendFactoryEvent: (event) => factoryEvents.append(event),
      listFactoryEventsSince: (lastSeq) => factoryEvents.listSince(lastSeq),
      subscribeFactoryEvents: (handler) => factoryEvents.subscribe(handler),

      createWebhook: (owner, name, url, events, options) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.createWebhook(repo.id, url, events, options);
        }),

      listWebhooks: (owner, name) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* metadata.listWebhooks(repo.id);
        }),

      listSystemWebhooks: () => metadata.listSystemWebhooks(),

      createSystemWebhook: (input) =>
        metadata.createWebhook("*", input.url, input.events, {
          secret: input.secret,
          isSystem: true,
          active: input.active ?? true,
        }),

      updateSystemWebhook: (id, patch) => metadata.updateWebhook(id, patch),

      createOrg: (input) => multiTenant.createOrg(input),
      getOrg: (name) => multiTenant.getOrgByName(name),
      listOrgs: () => multiTenant.listOrgs(),

      createTeam: (orgName, input) =>
        Effect.gen(function* () {
          const org = yield* multiTenant.getOrgByName(orgName);
          return yield* multiTenant.createTeam({
            orgId: org.id,
            name: input.name,
            description: input.description,
            permission: input.permission,
          });
        }),

      listTeams: (orgName) =>
        Effect.gen(function* () {
          const org = yield* multiTenant.getOrgByName(orgName);
          return yield* multiTenant.listTeams(org.id);
        }),

      addTeamMember: (orgName, teamName, username) =>
        Effect.gen(function* () {
          const org = yield* multiTenant.getOrgByName(orgName);
          return yield* multiTenant.addTeamMember(org.id, teamName, username);
        }),

      addCollaborator: (owner, name, username, permission = "write") =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* multiTenant.upsertCollaborator(repo.id, username, permission);
        }),

      listCollaborators: (owner, name) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* multiTenant.listCollaborators(repo.id);
        }),

      checkRepoAccess: (owner, name, username, required) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* checkRepoAccessInternal(repo, username, required);
        }),

      createRelease: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const release = yield* multiTenant.createRelease({
            repoId: repo.id,
            tagName: input.tagName,
            title: input.title,
            body: input.body,
            draft: input.draft,
            prerelease: input.prerelease,
            authorUsername: input.authorUsername,
          });
          yield* webhooks.dispatch({
            event: "release.published",
            repoId: repo.id,
            payload: {
              repo: `${repo.owner}/${repo.name}`,
              releaseId: release.id,
              tagName: release.tagName,
              title: release.title,
            },
          });
          return release;
        }),

      listReleases: (owner, name) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* multiTenant.listReleases(repo.id);
        }),

      uploadReleaseAsset: (owner, name, releaseId, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          yield* multiTenant.getRelease(repo.id, releaseId);
          const contentType = input.contentType ?? "application/octet-stream";
          const blobKey = `releases/${repo.id}/${releaseId}/${input.name}`;
          yield* blobStore.put(blobKey, input.data, contentType);
          return yield* multiTenant.addReleaseAsset(repo.id, {
            releaseId,
            name: input.name,
            contentType,
            size: input.data.byteLength,
            blobKey,
          });
        }),

      downloadReleaseAsset: (owner, name, releaseId, assetName) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const release = yield* multiTenant.getRelease(repo.id, releaseId);
          const asset = release.assets.find((a) => a.name === assetName);
          if (!asset) {
            return yield* new ForgeNotFoundError({
              entity: "ReleaseAsset",
              key: `${repo.id}/${releaseId}/${assetName}`,
            });
          }
          const stored = yield* blobStore.get(asset.blobKey);
          if (!stored) {
            return yield* new ForgeNotFoundError({
              entity: "ReleaseAssetBlob",
              key: asset.blobKey,
            });
          }
          return { asset, data: stored.data };
        }),

      setSecret: (owner, name, secretName, value, options) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const meta = yield* secretsStore.setSecret({
            repoId: repo.id,
            name: secretName,
            value,
            environment: options?.environment,
          });
          yield* auditStore.record({
            repoId: repo.id,
            actor: options?.actor ?? owner,
            actorType: options?.actorType ?? "human",
            action: "secret.set",
            target: secretName,
            metadata: { environment: meta.environment },
          });
          return meta;
        }),

      listSecretNames: (owner, name, environment) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* secretsStore.listSecretNames(repo.id, environment);
        }),

      deleteSecret: (owner, name, secretName, environment) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          yield* secretsStore.deleteSecret(repo.id, secretName, environment);
        }),

      resolveSecrets: (owner, name, environment) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* secretsStore.getDecryptedSecrets(repo.id, environment);
        }),

      upsertEnvironment: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* environmentStore.upsertEnvironment({
            repoId: repo.id,
            name: input.name,
            requireApproval: input.requireApproval,
            reviewers: input.reviewers,
          });
        }),

      listEnvironments: (owner, name) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* environmentStore.listEnvironments(repo.id);
        }),

      createDeployment: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const ref = input.ref ?? repo.defaultBranch;
          const commitOid =
            input.commitOid ?? (yield* git.resolveRef(repo.id, normalizeBranchRef(ref)));
          const envRecord = yield* Effect.catch(
            environmentStore.getEnvironment(repo.id, input.environment),
            () => Effect.succeed(undefined),
          );
          const needsApproval = envRecord?.requireApproval ?? false;
          const deployment = yield* environmentStore.createDeployment({
            repoId: repo.id,
            environment: input.environment,
            commitOid,
            ref,
            status: needsApproval ? "pending_approval" : "success",
            requestedBy: input.requestedBy,
            approvedBy: needsApproval ? null : input.requestedBy,
            summary: input.summary,
          });
          yield* auditStore.record({
            repoId: repo.id,
            actor: input.requestedBy,
            actorType: input.actorType ?? "human",
            action: "deployment.created",
            target: `${deployment.environment}@${deployment.commitOid.slice(0, 7)}`,
            metadata: {
              deploymentId: deployment.id,
              environment: deployment.environment,
              status: deployment.status,
            },
          });
          return deployment;
        }),

      approveDeployment: (owner, name, deploymentId, approver, options) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const updated = yield* environmentStore.updateDeployment(repo.id, deploymentId, {
            status: "success",
            approvedBy: approver,
            summary: options?.summary,
          });
          yield* auditStore.record({
            repoId: repo.id,
            actor: approver,
            actorType: "human",
            action: "deployment.approved",
            target: updated.id,
            metadata: { environment: updated.environment, commitOid: updated.commitOid },
          });
          return updated;
        }),

      rollbackDeployment: (owner, name, deploymentId, actor, options) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          const updated = yield* environmentStore.updateDeployment(repo.id, deploymentId, {
            status: "rolled_back",
            summary: options?.summary,
          });
          yield* auditStore.record({
            repoId: repo.id,
            actor,
            actorType: "human",
            action: "deployment.rolled_back",
            target: updated.id,
            metadata: { environment: updated.environment, commitOid: updated.commitOid },
          });
          return updated;
        }),

      listDeployments: (owner, name, environment) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* environmentStore.listDeployments(repo.id, environment);
        }),

      recordAudit: (owner, name, input) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* auditStore.record({
            repoId: repo.id,
            actor: input.actor,
            actorType: input.actorType,
            action: input.action,
            target: input.target,
            metadata: input.metadata,
          });
        }),

      listAuditLogs: (owner, name, limit) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* auditStore.listByRepo(repo.id, limit);
        }),

      gitInfoRefs: (owner, name, service, options) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.infoRefs(repo.id, service, options);
        }),

      gitUploadPack: (owner, name, requestBody, options) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          return yield* git.uploadPack(repo.id, requestBody, options);
        }),

      gitReceivePack: (owner, name, requestBody) =>
        Effect.gen(function* () {
          const repo = yield* resolveRepo(owner, name);
          // Enforce branch push protection before mutating refs
          const parsedPkt = yield* Effect.catch(
            parsePktLines(requestBody, { stopAtFlush: true }),
            () => Effect.succeed(undefined),
          );
          if (parsedPkt) {
            for (const line of parsedPkt.lines) {
              if (line._tag !== "Data") continue;
              const cmdPart = line.text.split("\0")[0]?.trim() ?? "";
              const parts = cmdPart.split(" ");
              const targetRef = parts[2];
              if (targetRef) {
                yield* enforcePushProtection(repo.id, targetRef);
              }
            }
          }
          const beforeRefs = yield* git.listRefs(repo.id);
          const beforeByName = new Map(beforeRefs.map((r) => [r.name, r.oid]));
          const res = yield* git.receivePack(repo.id, requestBody);
          const afterRefs = yield* git.listRefs(repo.id);
          for (const ref of afterRefs) {
            if (beforeByName.get(ref.name) !== ref.oid) {
              yield* dismissStaleReviewsForBranch(repo, ref.name);
              yield* emitGitEvent({
                _tag: "Push",
                repoId: repo.id,
                owner: repo.owner,
                name: repo.name,
                ref: ref.name,
                commitOid: ref.oid,
              });
              yield* emitFactoryEvent({
                type: "branch.updated",
                repo: `${repo.owner}/${repo.name}`,
                branch: stripBranchPrefix(ref.name),
                sha: ref.oid,
              });
            }
          }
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
