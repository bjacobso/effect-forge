import { bytesToHex } from "@effect-forge/git";
import { Effect, Layer, Ref } from "effect";
import { ForgeConflictError, ForgeNotFoundError, ForgeUnauthorizedError } from "./Errors.js";
import type { Actor } from "./FactoryDomain.js";
import { nextId, nowIso } from "./Runtime.js";
import type {
  AccessTokenRecord,
  AuditLogEntry,
  BranchProtectionRule,
  Comment,
  CommitStatus,
  Deployment,
  Environment,
  Issue,
  Organization,
  PullRequest,
  PullRequestReview,
  Release,
  ReleaseAsset,
  RepoCollaborator,
  Repository,
  Team,
  User,
  Webhook,
} from "./Schema.js";
import { verifyPassword } from "./Secrets.js";
import {
  AuditStore,
  type AuditStoreShape,
  AuthService,
  BlobStore,
  type BlobStoreShape,
  CollaborationStore,
  type CollaborationStoreShape,
  CommitStatusStore,
  type CommitStatusStoreShape,
  EnvironmentStore,
  type EnvironmentStoreShape,
  GitEventBus,
  type GitEventBusShape,
  GitEventDispatcher,
  type GitEventDispatcherShape,
  type GitEventHandler,
  MetadataStore,
  MultiTenantStore,
  type MultiTenantStoreShape,
  type StoredBlob,
  WebhookDispatcher,
} from "./Services.js";

const sha256Hex = (input: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const bytes = new TextEncoder().encode(input);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return bytesToHex(new Uint8Array(digest));
  });

export const InMemoryMetadataStoreLive: Layer.Layer<MetadataStore> = Layer.sync(
  MetadataStore,
  () => {
    const usersById = new Map<string, User>();
    const usersByName = new Map<string, User>();
    const reposByKey = new Map<string, Repository>();
    const issuesByRepo = new Map<string, Map<number, Issue>>();
    const pullsByRepo = new Map<string, Map<number, PullRequest>>();
    const nextNumberByRepo = new Map<string, number>();
    const comments: Array<Comment> = [];
    const tokensByHash = new Map<string, AccessTokenRecord>();
    const webhooksByRepo = new Map<string, Array<Webhook>>();

    const allocNumber = (repoId: string): number => {
      const n = (nextNumberByRepo.get(repoId) ?? 0) + 1;
      nextNumberByRepo.set(repoId, n);
      return n;
    };

    return {
      createUser: (input) =>
        Effect.gen(function* () {
          const key = input.username.toLowerCase();
          if (usersByName.has(key)) {
            return yield* new ForgeConflictError({
              entity: "User",
              message: `User "${input.username}" already exists`,
            });
          }
          const user: User = {
            id: yield* nextId,
            username: input.username,
            email: input.email,
            displayName: input.displayName ?? input.username,
            isAdmin: input.isAdmin ?? false,
            passwordHash: input.passwordHash ?? null,
            visibility: input.visibility ?? "public",
            createdAt: yield* nowIso,
          };
          usersById.set(user.id, user);
          usersByName.set(key, user);
          return user;
        }),

      getUserByUsername: (username) =>
        Effect.suspend(() => {
          const user = usersByName.get(username.toLowerCase());
          return user
            ? Effect.succeed(user)
            : Effect.fail(new ForgeNotFoundError({ entity: "User", key: username }));
        }),

      getUserById: (id) =>
        Effect.suspend(() => {
          const user = usersById.get(id);
          return user
            ? Effect.succeed(user)
            : Effect.fail(new ForgeNotFoundError({ entity: "User", key: id }));
        }),

      listUsers: () => Effect.sync(() => Array.from(usersById.values())),

      updateUser: (username, patch) =>
        Effect.gen(function* () {
          const key = username.toLowerCase();
          const existing = usersByName.get(key);
          if (!existing) {
            return yield* new ForgeNotFoundError({ entity: "User", key: username });
          }
          const updated: User = {
            ...existing,
            displayName: patch.displayName ?? existing.displayName,
            email: patch.email ?? existing.email,
            passwordHash:
              patch.passwordHash !== undefined
                ? patch.passwordHash
                : (existing.passwordHash ?? null),
            visibility: patch.visibility ?? existing.visibility ?? "public",
          };
          usersById.set(updated.id, updated);
          usersByName.set(key, updated);
          return updated;
        }),

      createRepo: (input) =>
        Effect.gen(function* () {
          const key = `${input.owner.toLowerCase()}/${input.name.toLowerCase()}`;
          if (reposByKey.has(key)) {
            return yield* new ForgeConflictError({
              entity: "Repository",
              message: `Repository "${input.owner}/${input.name}" already exists`,
            });
          }
          const now = yield* nowIso;
          const repo: Repository = {
            id: yield* nextId,
            owner: input.owner,
            name: input.name,
            description: input.description ?? "",
            defaultBranch: input.defaultBranch ?? "main",
            isPrivate: input.isPrivate ?? false,
            createdAt: now,
            updatedAt: now,
          };
          reposByKey.set(key, repo);
          return repo;
        }),

      getRepo: (owner, name) =>
        Effect.suspend(() => {
          const repo = reposByKey.get(`${owner.toLowerCase()}/${name.toLowerCase()}`);
          return repo
            ? Effect.succeed(repo)
            : Effect.fail(
                new ForgeNotFoundError({ entity: "Repository", key: `${owner}/${name}` }),
              );
        }),

      listReposByOwner: (owner) =>
        Effect.sync(() => {
          const lower = owner.toLowerCase();
          return Array.from(reposByKey.values()).filter((r) => r.owner.toLowerCase() === lower);
        }),

      listAllRepos: () => Effect.sync(() => Array.from(reposByKey.values())),

      createIssue: (input) =>
        Effect.gen(function* () {
          const number = allocNumber(input.repoId);
          const now = yield* nowIso;
          const issue: Issue = {
            id: yield* nextId,
            repoId: input.repoId,
            number,
            title: input.title,
            body: input.body ?? "",
            state: "open",
            authorUsername: input.authorUsername,
            labels: [...(input.labels ?? [])],
            createdAt: now,
            updatedAt: now,
          };
          let map = issuesByRepo.get(input.repoId);
          if (!map) {
            map = new Map();
            issuesByRepo.set(input.repoId, map);
          }
          map.set(number, issue);
          return issue;
        }),

      listIssues: (repoId, state) =>
        Effect.sync(() => {
          const all = Array.from(issuesByRepo.get(repoId)?.values() ?? []);
          return state ? all.filter((i) => i.state === state) : all;
        }),

      getIssue: (repoId, number) =>
        Effect.suspend(() => {
          const issue = issuesByRepo.get(repoId)?.get(number);
          return issue
            ? Effect.succeed(issue)
            : Effect.fail(new ForgeNotFoundError({ entity: "Issue", key: `${repoId}#${number}` }));
        }),

      updateIssue: (repoId, number, patch) =>
        Effect.gen(function* () {
          const map = issuesByRepo.get(repoId);
          const existing = map?.get(number);
          if (!existing || !map) {
            return yield* new ForgeNotFoundError({ entity: "Issue", key: `${repoId}#${number}` });
          }
          const updated: Issue = {
            ...existing,
            title: patch.title ?? existing.title,
            body: patch.body ?? existing.body,
            state: patch.state ?? existing.state,
            labels: patch.labels ? [...patch.labels] : existing.labels,
            updatedAt: yield* nowIso,
          };
          map.set(number, updated);
          return updated;
        }),

      createPullRequest: (input) =>
        Effect.gen(function* () {
          const number = allocNumber(input.repoId);
          const now = yield* nowIso;
          const pr: PullRequest = {
            id: yield* nextId,
            repoId: input.repoId,
            number,
            title: input.title,
            body: input.body ?? "",
            state: "open",
            authorUsername: input.authorUsername,
            headRef: input.headRef,
            baseRef: input.baseRef,
            mergeCommitOid: null,
            mergedBy: null,
            createdAt: now,
            updatedAt: now,
          };
          let map = pullsByRepo.get(input.repoId);
          if (!map) {
            map = new Map();
            pullsByRepo.set(input.repoId, map);
          }
          map.set(number, pr);
          return pr;
        }),

      listPullRequests: (repoId, state) =>
        Effect.sync(() => {
          const all = Array.from(pullsByRepo.get(repoId)?.values() ?? []);
          return state ? all.filter((p) => p.state === state) : all;
        }),

      getPullRequest: (repoId, number) =>
        Effect.suspend(() => {
          const pr = pullsByRepo.get(repoId)?.get(number);
          return pr
            ? Effect.succeed(pr)
            : Effect.fail(
                new ForgeNotFoundError({ entity: "PullRequest", key: `${repoId}!${number}` }),
              );
        }),

      updatePullRequest: (repoId, number, patch) =>
        Effect.gen(function* () {
          const map = pullsByRepo.get(repoId);
          const existing = map?.get(number);
          if (!existing || !map) {
            return yield* new ForgeNotFoundError({
              entity: "PullRequest",
              key: `${repoId}!${number}`,
            });
          }
          const updated: PullRequest = {
            ...existing,
            title: patch.title ?? existing.title,
            body: patch.body ?? existing.body,
            state: patch.state ?? existing.state,
            mergeCommitOid:
              patch.mergeCommitOid !== undefined ? patch.mergeCommitOid : existing.mergeCommitOid,
            mergedBy: patch.mergedBy !== undefined ? patch.mergedBy : (existing.mergedBy ?? null),
            updatedAt: yield* nowIso,
          };
          map.set(number, updated);
          return updated;
        }),

      addComment: (input) =>
        Effect.gen(function* () {
          const comment: Comment = {
            id: yield* nextId,
            repoId: input.repoId,
            targetType: input.targetType,
            targetNumber: input.targetNumber,
            authorUsername: input.authorUsername,
            body: input.body,
            createdAt: yield* nowIso,
          };
          comments.push(comment);
          return comment;
        }),

      listComments: (repoId, targetType, targetNumber) =>
        Effect.sync(() =>
          comments.filter(
            (c) =>
              c.repoId === repoId && c.targetType === targetType && c.targetNumber === targetNumber,
          ),
        ),

      saveAccessToken: (record) =>
        Effect.sync(() => {
          tokensByHash.set(record.tokenHash, record);
        }),

      findAccessTokenByHash: (tokenHash) => Effect.sync(() => tokensByHash.get(tokenHash)),

      listAccessTokens: (userId) =>
        Effect.sync(() => Array.from(tokensByHash.values()).filter((t) => t.userId === userId)),

      deleteAccessToken: (userId, tokenId) =>
        Effect.sync(() => {
          for (const [hash, rec] of tokensByHash) {
            if (rec.userId === userId && rec.id === tokenId) {
              tokensByHash.delete(hash);
            }
          }
        }),

      listWebhooks: (repoId) => Effect.sync(() => [...(webhooksByRepo.get(repoId) ?? [])]),

      createWebhook: (repoId, url, events, options) =>
        Effect.gen(function* () {
          const isSystem = options?.isSystem ?? repoId === "*";
          const hook: Webhook = {
            id: yield* nextId,
            repoId,
            url,
            events: [...events],
            active: options?.active ?? true,
            secret: options?.secret ?? null,
            isSystem,
            createdAt: yield* nowIso,
          };
          const list = webhooksByRepo.get(repoId) ?? [];
          list.push(hook);
          webhooksByRepo.set(repoId, list);
          return hook;
        }),

      listSystemWebhooks: () =>
        Effect.sync(() => {
          const out: Array<Webhook> = [];
          for (const list of webhooksByRepo.values()) {
            for (const hook of list) {
              if (hook.isSystem || hook.repoId === "*") {
                out.push(hook);
              }
            }
          }
          return out;
        }),

      updateWebhook: (id, patch) =>
        Effect.gen(function* () {
          for (const [repoId, list] of webhooksByRepo) {
            const idx = list.findIndex((h) => h.id === id);
            if (idx >= 0) {
              const existing = list[idx]!;
              const updated: Webhook = {
                ...existing,
                url: patch.url ?? existing.url,
                events: patch.events ? [...patch.events] : existing.events,
                active: patch.active ?? existing.active,
                secret: patch.secret !== undefined ? patch.secret : (existing.secret ?? null),
              };
              list[idx] = updated;
              webhooksByRepo.set(repoId, list);
              return updated;
            }
          }
          return yield* new ForgeNotFoundError({ entity: "Webhook", key: id });
        }),
    };
  },
);

export const makeInMemoryBlobStore = (): BlobStoreShape => {
  const blobs = new Map<string, StoredBlob>();
  return {
    get: (key) => Effect.sync(() => blobs.get(key)),
    put: (key, data, contentType = "application/octet-stream") =>
      Effect.sync(() => {
        blobs.set(key, { data, contentType });
      }),
    delete: (key) =>
      Effect.sync(() => {
        blobs.delete(key);
      }),
  };
};

export const InMemoryBlobStoreLive: Layer.Layer<BlobStore> = Layer.sync(
  BlobStore,
  makeInMemoryBlobStore,
);

export const NoopWebhookDispatcherLive: Layer.Layer<WebhookDispatcher> = Layer.succeed(
  WebhookDispatcher,
  {
    dispatch: () => Effect.void,
  },
);

export const makeInMemoryCollaborationStore = (): CollaborationStoreShape => {
  const reviews: Array<PullRequestReview> = [];
  const rulesByRepo = new Map<string, Map<string, BranchProtectionRule>>();

  return {
    addPullRequestReview: (input) =>
      Effect.gen(function* () {
        const review: PullRequestReview = {
          id: yield* nextId,
          repoId: input.repoId,
          pullNumber: input.pullNumber,
          authorUsername: input.authorUsername,
          state: input.state,
          body: input.body ?? "",
          commitOid: input.commitOid ?? null,
          official: input.official ?? false,
          dismissed: input.dismissed ?? false,
          createdAt: yield* nowIso,
        };
        reviews.push(review);
        return review;
      }),

    listPullRequestReviews: (repoId, pullNumber) =>
      Effect.sync(() => reviews.filter((r) => r.repoId === repoId && r.pullNumber === pullNumber)),

    dismissStaleReviews: (repoId, pullNumber) =>
      Effect.sync(() => {
        for (let i = 0; i < reviews.length; i++) {
          const r = reviews[i]!;
          if (r.repoId === repoId && r.pullNumber === pullNumber && r.state === "approved") {
            reviews[i] = { ...r, dismissed: true };
          }
        }
      }),

    upsertBranchProtection: (input) =>
      Effect.gen(function* () {
        let map = rulesByRepo.get(input.repoId);
        if (!map) {
          map = new Map();
          rulesByRepo.set(input.repoId, map);
        }
        const existing = map.get(input.branchPattern);
        const now = yield* nowIso;
        const rule: BranchProtectionRule = {
          id: existing?.id ?? (yield* nextId),
          repoId: input.repoId,
          branchPattern: input.branchPattern,
          requireApprovals: input.requireApprovals ?? existing?.requireApprovals ?? 0,
          allowForcePush: input.allowForcePush ?? existing?.allowForcePush ?? false,
          enablePush: input.enablePush ?? existing?.enablePush ?? true,
          enableStatusCheck: input.enableStatusCheck ?? existing?.enableStatusCheck ?? false,
          statusCheckContexts: input.statusCheckContexts
            ? [...input.statusCheckContexts]
            : [...(existing?.statusCheckContexts ?? [])],
          blockOnRejectedReviews:
            input.blockOnRejectedReviews ?? existing?.blockOnRejectedReviews ?? true,
          dismissStaleApprovals:
            input.dismissStaleApprovals ?? existing?.dismissStaleApprovals ?? false,
          enableMergeWhitelist:
            input.enableMergeWhitelist ?? existing?.enableMergeWhitelist ?? false,
          mergeWhitelistUsernames: input.mergeWhitelistUsernames
            ? [...input.mergeWhitelistUsernames]
            : [...(existing?.mergeWhitelistUsernames ?? [])],
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        map.set(input.branchPattern, rule);
        return rule;
      }),

    listBranchProtections: (repoId) =>
      Effect.sync(() => Array.from(rulesByRepo.get(repoId)?.values() ?? [])),

    deleteBranchProtection: (repoId, branchPattern) =>
      Effect.sync(() => {
        rulesByRepo.get(repoId)?.delete(branchPattern);
      }),
  };
};

export const InMemoryCollaborationStoreLive: Layer.Layer<CollaborationStore> = Layer.sync(
  CollaborationStore,
  makeInMemoryCollaborationStore,
);

export const makeInMemoryMultiTenantStore = (): MultiTenantStoreShape => {
  const orgsByName = new Map<string, Organization>();
  const teamsByOrg = new Map<string, Map<string, Team>>();
  const collaboratorsByRepo = new Map<string, Map<string, RepoCollaborator>>();
  const releasesByRepo = new Map<string, Map<string, Release>>();

  return {
    createOrg: (input) =>
      Effect.gen(function* () {
        const key = input.name.toLowerCase();
        if (orgsByName.has(key)) {
          return yield* new ForgeConflictError({
            entity: "Organization",
            message: `Organization "${input.name}" already exists`,
          });
        }
        const org: Organization = {
          id: yield* nextId,
          name: input.name,
          displayName: input.displayName ?? input.name,
          description: input.description ?? "",
          createdAt: yield* nowIso,
        };
        orgsByName.set(key, org);
        return org;
      }),

    getOrgByName: (name) =>
      Effect.suspend(() => {
        const org = orgsByName.get(name.toLowerCase());
        return org
          ? Effect.succeed(org)
          : Effect.fail(new ForgeNotFoundError({ entity: "Organization", key: name }));
      }),

    listOrgs: () => Effect.sync(() => Array.from(orgsByName.values())),

    createTeam: (input) =>
      Effect.gen(function* () {
        let orgTeams = teamsByOrg.get(input.orgId);
        if (!orgTeams) {
          orgTeams = new Map();
          teamsByOrg.set(input.orgId, orgTeams);
        }
        const key = input.name.toLowerCase();
        if (orgTeams.has(key)) {
          return yield* new ForgeConflictError({
            entity: "Team",
            message: `Team "${input.name}" already exists in organization`,
          });
        }
        const team: Team = {
          id: yield* nextId,
          orgId: input.orgId,
          name: input.name,
          description: input.description ?? "",
          permission: input.permission ?? "read",
          members: [],
          createdAt: yield* nowIso,
        };
        orgTeams.set(key, team);
        return team;
      }),

    listTeams: (orgId) => Effect.sync(() => Array.from(teamsByOrg.get(orgId)?.values() ?? [])),

    addTeamMember: (orgId, teamName, username) =>
      Effect.suspend(() => {
        const orgTeams = teamsByOrg.get(orgId);
        const key = teamName.toLowerCase();
        const existing = orgTeams?.get(key);
        if (!existing || !orgTeams) {
          return Effect.fail(
            new ForgeNotFoundError({ entity: "Team", key: `${orgId}/${teamName}` }),
          );
        }
        const lowerUser = username.toLowerCase();
        const alreadyMember = existing.members.some((m) => m.toLowerCase() === lowerUser);
        if (alreadyMember) {
          return Effect.succeed(existing);
        }
        const updated: Team = {
          ...existing,
          members: [...existing.members, username],
        };
        orgTeams.set(key, updated);
        return Effect.succeed(updated);
      }),

    upsertCollaborator: (repoId, username, permission) =>
      Effect.gen(function* () {
        let repoCollabs = collaboratorsByRepo.get(repoId);
        if (!repoCollabs) {
          repoCollabs = new Map();
          collaboratorsByRepo.set(repoId, repoCollabs);
        }
        const key = username.toLowerCase();
        const existing = repoCollabs.get(key);
        const collab: RepoCollaborator = {
          id: existing?.id ?? (yield* nextId),
          repoId,
          username: existing?.username ?? username,
          permission,
          createdAt: existing?.createdAt ?? (yield* nowIso),
        };
        repoCollabs.set(key, collab);
        return collab;
      }),

    listCollaborators: (repoId) =>
      Effect.sync(() => Array.from(collaboratorsByRepo.get(repoId)?.values() ?? [])),

    createRelease: (input) =>
      Effect.gen(function* () {
        let repoReleases = releasesByRepo.get(input.repoId);
        if (!repoReleases) {
          repoReleases = new Map();
          releasesByRepo.set(input.repoId, repoReleases);
        }
        for (const existing of repoReleases.values()) {
          if (existing.tagName === input.tagName) {
            return yield* new ForgeConflictError({
              entity: "Release",
              message: `Release for tag "${input.tagName}" already exists`,
            });
          }
        }
        const release: Release = {
          id: yield* nextId,
          repoId: input.repoId,
          tagName: input.tagName,
          title: input.title,
          body: input.body ?? "",
          draft: input.draft ?? false,
          prerelease: input.prerelease ?? false,
          authorUsername: input.authorUsername,
          assets: [],
          createdAt: yield* nowIso,
        };
        repoReleases.set(release.id, release);
        return release;
      }),

    getRelease: (repoId, releaseId) =>
      Effect.suspend(() => {
        const release = releasesByRepo.get(repoId)?.get(releaseId);
        return release
          ? Effect.succeed(release)
          : Effect.fail(
              new ForgeNotFoundError({ entity: "Release", key: `${repoId}/${releaseId}` }),
            );
      }),

    listReleases: (repoId) =>
      Effect.sync(() => Array.from(releasesByRepo.get(repoId)?.values() ?? [])),

    addReleaseAsset: (repoId, input) =>
      Effect.gen(function* () {
        const repoReleases = releasesByRepo.get(repoId);
        const release = repoReleases?.get(input.releaseId);
        if (!release || !repoReleases) {
          return yield* new ForgeNotFoundError({
            entity: "Release",
            key: `${repoId}/${input.releaseId}`,
          });
        }
        const asset: ReleaseAsset = {
          id: yield* nextId,
          releaseId: input.releaseId,
          name: input.name,
          contentType: input.contentType,
          size: input.size,
          blobKey: input.blobKey,
          createdAt: yield* nowIso,
        };
        const filtered = release.assets.filter((a) => a.name !== input.name);
        const updated: Release = {
          ...release,
          assets: [...filtered, asset],
        };
        repoReleases.set(release.id, updated);
        return asset;
      }),
  };
};

export const InMemoryMultiTenantStoreLive: Layer.Layer<MultiTenantStore> = Layer.sync(
  MultiTenantStore,
  makeInMemoryMultiTenantStore,
);

export const makeInMemoryCommitStatusStore = (): CommitStatusStoreShape => {
  const statusesByCommit = new Map<string, Map<string, CommitStatus>>();

  const commitKey = (repoId: string, commitOid: string): string => `${repoId}:${commitOid}`;

  return {
    setStatus: (input) =>
      Effect.gen(function* () {
        const key = commitKey(input.repoId, input.commitOid);
        let byContext = statusesByCommit.get(key);
        if (!byContext) {
          byContext = new Map();
          statusesByCommit.set(key, byContext);
        }
        const existing = byContext.get(input.context);
        const now = yield* nowIso;
        const status: CommitStatus = {
          id: existing?.id ?? (yield* nextId),
          repoId: input.repoId,
          commitOid: input.commitOid,
          context: input.context,
          state: input.state,
          description: input.description ?? existing?.description ?? "",
          targetUrl:
            input.targetUrl !== undefined ? input.targetUrl : (existing?.targetUrl ?? null),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        byContext.set(input.context, status);
        return status;
      }),

    listStatuses: (repoId, commitOid) =>
      Effect.sync(() =>
        Array.from(statusesByCommit.get(commitKey(repoId, commitOid))?.values() ?? []),
      ),
  };
};

export const InMemoryCommitStatusStoreLive: Layer.Layer<CommitStatusStore> = Layer.sync(
  CommitStatusStore,
  makeInMemoryCommitStatusStore,
);

export const NoopGitEventDispatcherLive: Layer.Layer<GitEventDispatcher> = Layer.succeed(
  GitEventDispatcher,
  {
    emit: () => Effect.void,
  },
);

export const makeMutableGitEventDispatcher = (): {
  readonly layer: Layer.Layer<GitEventDispatcher>;
  readonly setDispatcher: (dispatcher: GitEventDispatcherShape) => void;
} => {
  let current: GitEventDispatcherShape = { emit: () => Effect.void };
  return {
    layer: Layer.succeed(GitEventDispatcher, {
      emit: (event) => Effect.suspend(() => current.emit(event)),
    }),
    setDispatcher: (dispatcher) => {
      current = dispatcher;
    },
  };
};

export const makeInMemoryGitEventBus: Effect.Effect<GitEventBusShape> = Effect.map(
  Ref.make<ReadonlyArray<GitEventHandler>>([]),
  (handlersRef): GitEventBusShape => ({
    publish: (event) =>
      Effect.flatMap(Ref.get(handlersRef), (handlers) =>
        Effect.forEach(handlers, (handler) => handler(event), { discard: true }),
      ),
    subscribe: (handler) =>
      Effect.gen(function* () {
        yield* Ref.update(handlersRef, (list) => [...list, handler]);
        yield* Effect.addFinalizer(() =>
          Ref.update(handlersRef, (list) => list.filter((h) => h !== handler)),
        );
      }),
  }),
);

export const InMemoryGitEventBusLive: Layer.Layer<GitEventBus> = Layer.effect(
  GitEventBus,
  makeInMemoryGitEventBus,
);

export const makeInMemoryEnvironmentStore = (): EnvironmentStoreShape => {
  const envsByRepo = new Map<string, Map<string, Environment>>();
  const deploymentsByRepo = new Map<string, Map<string, Deployment>>();

  return {
    upsertEnvironment: (input) =>
      Effect.gen(function* () {
        let map = envsByRepo.get(input.repoId);
        if (!map) {
          map = new Map();
          envsByRepo.set(input.repoId, map);
        }
        const key = input.name.toLowerCase();
        const existing = map.get(key);
        const env: Environment = {
          id: existing?.id ?? (yield* nextId),
          repoId: input.repoId,
          name: input.name,
          requireApproval: input.requireApproval ?? existing?.requireApproval ?? false,
          reviewers: input.reviewers ? [...input.reviewers] : [...(existing?.reviewers ?? [])],
          createdAt: existing?.createdAt ?? (yield* nowIso),
        };
        map.set(key, env);
        return env;
      }),

    getEnvironment: (repoId, name) =>
      Effect.suspend(() => {
        const env = envsByRepo.get(repoId)?.get(name.toLowerCase());
        return env
          ? Effect.succeed(env)
          : Effect.fail(
              new ForgeNotFoundError({ entity: "Environment", key: `${repoId}/${name}` }),
            );
      }),

    listEnvironments: (repoId) =>
      Effect.sync(() => Array.from(envsByRepo.get(repoId)?.values() ?? [])),

    createDeployment: (input) =>
      Effect.gen(function* () {
        let map = deploymentsByRepo.get(input.repoId);
        if (!map) {
          map = new Map();
          deploymentsByRepo.set(input.repoId, map);
        }
        const now = yield* nowIso;
        const deployment: Deployment = {
          id: yield* nextId,
          repoId: input.repoId,
          environment: input.environment,
          commitOid: input.commitOid,
          ref: input.ref,
          status: input.status ?? "running",
          requestedBy: input.requestedBy,
          approvedBy: input.approvedBy ?? null,
          summary: input.summary ?? "",
          createdAt: now,
          updatedAt: now,
        };
        map.set(deployment.id, deployment);
        return deployment;
      }),

    getDeployment: (repoId, deploymentId) =>
      Effect.suspend(() => {
        const dep = deploymentsByRepo.get(repoId)?.get(deploymentId);
        return dep
          ? Effect.succeed(dep)
          : Effect.fail(
              new ForgeNotFoundError({ entity: "Deployment", key: `${repoId}/${deploymentId}` }),
            );
      }),

    updateDeployment: (repoId, deploymentId, patch) =>
      Effect.gen(function* () {
        const map = deploymentsByRepo.get(repoId);
        const existing = map?.get(deploymentId);
        if (!existing || !map) {
          return yield* new ForgeNotFoundError({
            entity: "Deployment",
            key: `${repoId}/${deploymentId}`,
          });
        }
        const updated: Deployment = {
          ...existing,
          status: patch.status ?? existing.status,
          approvedBy: patch.approvedBy !== undefined ? patch.approvedBy : existing.approvedBy,
          summary: patch.summary ?? existing.summary,
          updatedAt: yield* nowIso,
        };
        map.set(deploymentId, updated);
        return updated;
      }),

    listDeployments: (repoId, environment) =>
      Effect.sync(() => {
        const all = Array.from(deploymentsByRepo.get(repoId)?.values() ?? []);
        const filtered = environment
          ? all.filter((d) => d.environment.toLowerCase() === environment.toLowerCase())
          : all;
        return filtered.reverse();
      }),
  };
};

export const InMemoryEnvironmentStoreLive: Layer.Layer<EnvironmentStore> = Layer.sync(
  EnvironmentStore,
  makeInMemoryEnvironmentStore,
);

export const makeInMemoryAuditStore = (): AuditStoreShape => {
  const entriesByRepo = new Map<string, Array<AuditLogEntry>>();

  return {
    record: (input) =>
      Effect.gen(function* () {
        const entry: AuditLogEntry = {
          id: yield* nextId,
          repoId: input.repoId,
          actor: input.actor,
          actorType: input.actorType ?? "human",
          action: input.action,
          target: input.target,
          metadata: { ...input.metadata },
          createdAt: yield* nowIso,
        };
        const list = entriesByRepo.get(input.repoId) ?? [];
        list.push(entry);
        entriesByRepo.set(input.repoId, list);
        return entry;
      }),

    listByRepo: (repoId, limit) =>
      Effect.sync(() => {
        const list = [...(entriesByRepo.get(repoId) ?? [])].reverse();
        return limit !== undefined ? list.slice(0, limit) : list;
      }),
  };
};

export const InMemoryAuditStoreLive: Layer.Layer<AuditStore> = Layer.sync(
  AuditStore,
  makeInMemoryAuditStore,
);

export const TokenAuthServiceLive: Layer.Layer<AuthService, never, MetadataStore> = Layer.effect(
  AuthService,
  Effect.gen(function* () {
    const metadata = yield* MetadataStore;

    const createTokenInternal = (
      userId: string,
      name: string,
      scopes: ReadonlyArray<string> = ["repo", "user"],
      isService = false,
    ) =>
      Effect.gen(function* () {
        const rawBytes = new Uint8Array(24);
        globalThis.crypto.getRandomValues(rawBytes);
        const token = `ef_${bytesToHex(rawBytes)}`;
        const tokenHash = yield* sha256Hex(token);
        const record: AccessTokenRecord = {
          id: yield* nextId,
          userId,
          name,
          tokenHash,
          scopes: [...scopes],
          isService,
          createdAt: yield* nowIso,
        };
        yield* metadata.saveAccessToken(record);
        return { token, record };
      });

    const authenticateWithRecord = (authorizationHeader: string | undefined) =>
      Effect.gen(function* () {
        if (!authorizationHeader) {
          return yield* new ForgeUnauthorizedError({ message: "Missing Authorization header" });
        }
        if (authorizationHeader.startsWith("Basic ")) {
          const decoded = atob(authorizationHeader.slice(6).trim());
          const colon = decoded.indexOf(":");
          const username = colon >= 0 ? decoded.slice(0, colon) : "";
          const password = colon >= 0 ? decoded.slice(colon + 1) : decoded;
          if (!password) {
            return yield* new ForgeUnauthorizedError({ message: "Missing Basic credentials" });
          }
          if (username) {
            const user = yield* Effect.catch(metadata.getUserByUsername(username), () =>
              Effect.succeed(undefined),
            );
            if (user?.passwordHash) {
              const ok = yield* verifyPassword(password, user.passwordHash);
              if (ok) return { user, isService: false };
            }
          }
          const hash = yield* sha256Hex(password);
          const record = yield* metadata.findAccessTokenByHash(hash);
          if (!record) {
            return yield* new ForgeUnauthorizedError({ message: "Invalid credentials" });
          }
          const user = yield* metadata.getUserById(record.userId);
          return { user, isService: record.isService === true };
        }

        let token: string | undefined;
        if (authorizationHeader.startsWith("Bearer ")) {
          token = authorizationHeader.slice(7).trim();
        } else if (authorizationHeader.startsWith("token ")) {
          token = authorizationHeader.slice(6).trim();
        }
        if (!token) {
          return yield* new ForgeUnauthorizedError({
            message: "Unsupported Authorization scheme",
          });
        }
        const hash = yield* sha256Hex(token);
        const record = yield* metadata.findAccessTokenByHash(hash);
        if (!record) {
          return yield* new ForgeUnauthorizedError({ message: "Invalid access token" });
        }
        const user = yield* metadata.getUserById(record.userId);
        return { user, isService: record.isService === true };
      });

    return {
      createToken: (userId, name, scopes = ["repo", "user"], options) =>
        createTokenInternal(userId, name, scopes, options?.isService ?? false),

      createServiceToken: (userId, name, scopes = ["all"]) =>
        createTokenInternal(userId, name, scopes, true),

      authenticateBasic: (username, password) =>
        Effect.gen(function* () {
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

      authenticate: (authorizationHeader) =>
        Effect.map(authenticateWithRecord(authorizationHeader), ({ user }) => user),

      authenticateActor: (authorizationHeader) =>
        Effect.map(authenticateWithRecord(authorizationHeader), ({ user, isService }): Actor => ({
          login: user.username,
          isAdmin: user.isAdmin,
          isService,
        })),
    };
  }),
);
