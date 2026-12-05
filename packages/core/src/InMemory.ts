import { bytesToHex } from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { ForgeConflictError, ForgeNotFoundError, ForgeUnauthorizedError } from "./Errors.js";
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
  GitEventDispatcher,
  type GitEventDispatcherShape,
  MetadataStore,
  MultiTenantStore,
  type MultiTenantStoreShape,
  type StoredBlob,
  WebhookDispatcher,
} from "./Services.js";

const nowIso = () => new Date().toISOString();
const newId = () => globalThis.crypto.randomUUID();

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
        Effect.suspend(() => {
          const key = input.username.toLowerCase();
          if (usersByName.has(key)) {
            return Effect.fail(
              new ForgeConflictError({
                entity: "User",
                message: `User "${input.username}" already exists`,
              }),
            );
          }
          const user: User = {
            id: newId(),
            username: input.username,
            email: input.email,
            displayName: input.displayName ?? input.username,
            isAdmin: input.isAdmin ?? false,
            createdAt: nowIso(),
          };
          usersById.set(user.id, user);
          usersByName.set(key, user);
          return Effect.succeed(user);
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

      createRepo: (input) =>
        Effect.suspend(() => {
          const key = `${input.owner.toLowerCase()}/${input.name.toLowerCase()}`;
          if (reposByKey.has(key)) {
            return Effect.fail(
              new ForgeConflictError({
                entity: "Repository",
                message: `Repository "${input.owner}/${input.name}" already exists`,
              }),
            );
          }
          const now = nowIso();
          const repo: Repository = {
            id: newId(),
            owner: input.owner,
            name: input.name,
            description: input.description ?? "",
            defaultBranch: input.defaultBranch ?? "main",
            isPrivate: input.isPrivate ?? false,
            createdAt: now,
            updatedAt: now,
          };
          reposByKey.set(key, repo);
          return Effect.succeed(repo);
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

      createIssue: (input) =>
        Effect.sync(() => {
          const number = allocNumber(input.repoId);
          const now = nowIso();
          const issue: Issue = {
            id: newId(),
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
        Effect.suspend(() => {
          const map = issuesByRepo.get(repoId);
          const existing = map?.get(number);
          if (!existing || !map) {
            return Effect.fail(
              new ForgeNotFoundError({ entity: "Issue", key: `${repoId}#${number}` }),
            );
          }
          const updated: Issue = {
            ...existing,
            title: patch.title ?? existing.title,
            body: patch.body ?? existing.body,
            state: patch.state ?? existing.state,
            labels: patch.labels ? [...patch.labels] : existing.labels,
            updatedAt: nowIso(),
          };
          map.set(number, updated);
          return Effect.succeed(updated);
        }),

      createPullRequest: (input) =>
        Effect.sync(() => {
          const number = allocNumber(input.repoId);
          const now = nowIso();
          const pr: PullRequest = {
            id: newId(),
            repoId: input.repoId,
            number,
            title: input.title,
            body: input.body ?? "",
            state: "open",
            authorUsername: input.authorUsername,
            headRef: input.headRef,
            baseRef: input.baseRef,
            mergeCommitOid: null,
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
        Effect.suspend(() => {
          const map = pullsByRepo.get(repoId);
          const existing = map?.get(number);
          if (!existing || !map) {
            return Effect.fail(
              new ForgeNotFoundError({ entity: "PullRequest", key: `${repoId}!${number}` }),
            );
          }
          const updated: PullRequest = {
            ...existing,
            title: patch.title ?? existing.title,
            body: patch.body ?? existing.body,
            state: patch.state ?? existing.state,
            mergeCommitOid:
              patch.mergeCommitOid !== undefined ? patch.mergeCommitOid : existing.mergeCommitOid,
            updatedAt: nowIso(),
          };
          map.set(number, updated);
          return Effect.succeed(updated);
        }),

      addComment: (input) =>
        Effect.sync(() => {
          const comment: Comment = {
            id: newId(),
            repoId: input.repoId,
            targetType: input.targetType,
            targetNumber: input.targetNumber,
            authorUsername: input.authorUsername,
            body: input.body,
            createdAt: nowIso(),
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

      listWebhooks: (repoId) => Effect.sync(() => [...(webhooksByRepo.get(repoId) ?? [])]),

      createWebhook: (repoId, url, events) =>
        Effect.sync(() => {
          const hook: Webhook = {
            id: newId(),
            repoId,
            url,
            events: [...events],
            active: true,
            createdAt: nowIso(),
          };
          const list = webhooksByRepo.get(repoId) ?? [];
          list.push(hook);
          webhooksByRepo.set(repoId, list);
          return hook;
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
      Effect.sync(() => {
        const review: PullRequestReview = {
          id: newId(),
          repoId: input.repoId,
          pullNumber: input.pullNumber,
          authorUsername: input.authorUsername,
          state: input.state,
          body: input.body ?? "",
          createdAt: nowIso(),
        };
        reviews.push(review);
        return review;
      }),

    listPullRequestReviews: (repoId, pullNumber) =>
      Effect.sync(() => reviews.filter((r) => r.repoId === repoId && r.pullNumber === pullNumber)),

    upsertBranchProtection: (input) =>
      Effect.sync(() => {
        let map = rulesByRepo.get(input.repoId);
        if (!map) {
          map = new Map();
          rulesByRepo.set(input.repoId, map);
        }
        const existing = map.get(input.branchPattern);
        const now = nowIso();
        const rule: BranchProtectionRule = {
          id: existing?.id ?? newId(),
          repoId: input.repoId,
          branchPattern: input.branchPattern,
          requireApprovals: input.requireApprovals ?? existing?.requireApprovals ?? 0,
          allowForcePush: input.allowForcePush ?? existing?.allowForcePush ?? false,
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
      Effect.suspend(() => {
        const key = input.name.toLowerCase();
        if (orgsByName.has(key)) {
          return Effect.fail(
            new ForgeConflictError({
              entity: "Organization",
              message: `Organization "${input.name}" already exists`,
            }),
          );
        }
        const org: Organization = {
          id: newId(),
          name: input.name,
          displayName: input.displayName ?? input.name,
          description: input.description ?? "",
          createdAt: nowIso(),
        };
        orgsByName.set(key, org);
        return Effect.succeed(org);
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
      Effect.suspend(() => {
        let orgTeams = teamsByOrg.get(input.orgId);
        if (!orgTeams) {
          orgTeams = new Map();
          teamsByOrg.set(input.orgId, orgTeams);
        }
        const key = input.name.toLowerCase();
        if (orgTeams.has(key)) {
          return Effect.fail(
            new ForgeConflictError({
              entity: "Team",
              message: `Team "${input.name}" already exists in organization`,
            }),
          );
        }
        const team: Team = {
          id: newId(),
          orgId: input.orgId,
          name: input.name,
          description: input.description ?? "",
          permission: input.permission ?? "read",
          members: [],
          createdAt: nowIso(),
        };
        orgTeams.set(key, team);
        return Effect.succeed(team);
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
      Effect.sync(() => {
        let repoCollabs = collaboratorsByRepo.get(repoId);
        if (!repoCollabs) {
          repoCollabs = new Map();
          collaboratorsByRepo.set(repoId, repoCollabs);
        }
        const key = username.toLowerCase();
        const existing = repoCollabs.get(key);
        const collab: RepoCollaborator = {
          id: existing?.id ?? newId(),
          repoId,
          username: existing?.username ?? username,
          permission,
          createdAt: existing?.createdAt ?? nowIso(),
        };
        repoCollabs.set(key, collab);
        return collab;
      }),

    listCollaborators: (repoId) =>
      Effect.sync(() => Array.from(collaboratorsByRepo.get(repoId)?.values() ?? [])),

    createRelease: (input) =>
      Effect.suspend(() => {
        let repoReleases = releasesByRepo.get(input.repoId);
        if (!repoReleases) {
          repoReleases = new Map();
          releasesByRepo.set(input.repoId, repoReleases);
        }
        for (const existing of repoReleases.values()) {
          if (existing.tagName === input.tagName) {
            return Effect.fail(
              new ForgeConflictError({
                entity: "Release",
                message: `Release for tag "${input.tagName}" already exists`,
              }),
            );
          }
        }
        const release: Release = {
          id: newId(),
          repoId: input.repoId,
          tagName: input.tagName,
          title: input.title,
          body: input.body ?? "",
          draft: input.draft ?? false,
          prerelease: input.prerelease ?? false,
          authorUsername: input.authorUsername,
          assets: [],
          createdAt: nowIso(),
        };
        repoReleases.set(release.id, release);
        return Effect.succeed(release);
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
      Effect.suspend(() => {
        const repoReleases = releasesByRepo.get(repoId);
        const release = repoReleases?.get(input.releaseId);
        if (!release || !repoReleases) {
          return Effect.fail(
            new ForgeNotFoundError({ entity: "Release", key: `${repoId}/${input.releaseId}` }),
          );
        }
        const asset: ReleaseAsset = {
          id: newId(),
          releaseId: input.releaseId,
          name: input.name,
          contentType: input.contentType,
          size: input.size,
          blobKey: input.blobKey,
          createdAt: nowIso(),
        };
        const filtered = release.assets.filter((a) => a.name !== input.name);
        const updated: Release = {
          ...release,
          assets: [...filtered, asset],
        };
        repoReleases.set(release.id, updated);
        return Effect.succeed(asset);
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
      Effect.sync(() => {
        const key = commitKey(input.repoId, input.commitOid);
        let byContext = statusesByCommit.get(key);
        if (!byContext) {
          byContext = new Map();
          statusesByCommit.set(key, byContext);
        }
        const existing = byContext.get(input.context);
        const now = nowIso();
        const status: CommitStatus = {
          id: existing?.id ?? newId(),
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

export const makeInMemoryEnvironmentStore = (): EnvironmentStoreShape => {
  const envsByRepo = new Map<string, Map<string, Environment>>();
  const deploymentsByRepo = new Map<string, Map<string, Deployment>>();

  return {
    upsertEnvironment: (input) =>
      Effect.sync(() => {
        let map = envsByRepo.get(input.repoId);
        if (!map) {
          map = new Map();
          envsByRepo.set(input.repoId, map);
        }
        const key = input.name.toLowerCase();
        const existing = map.get(key);
        const env: Environment = {
          id: existing?.id ?? newId(),
          repoId: input.repoId,
          name: input.name,
          requireApproval: input.requireApproval ?? existing?.requireApproval ?? false,
          reviewers: input.reviewers ? [...input.reviewers] : [...(existing?.reviewers ?? [])],
          createdAt: existing?.createdAt ?? nowIso(),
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
      Effect.sync(() => {
        let map = deploymentsByRepo.get(input.repoId);
        if (!map) {
          map = new Map();
          deploymentsByRepo.set(input.repoId, map);
        }
        const now = nowIso();
        const deployment: Deployment = {
          id: newId(),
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
      Effect.suspend(() => {
        const map = deploymentsByRepo.get(repoId);
        const existing = map?.get(deploymentId);
        if (!existing || !map) {
          return Effect.fail(
            new ForgeNotFoundError({ entity: "Deployment", key: `${repoId}/${deploymentId}` }),
          );
        }
        const updated: Deployment = {
          ...existing,
          status: patch.status ?? existing.status,
          approvedBy: patch.approvedBy !== undefined ? patch.approvedBy : existing.approvedBy,
          summary: patch.summary ?? existing.summary,
          updatedAt: nowIso(),
        };
        map.set(deploymentId, updated);
        return Effect.succeed(updated);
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
      Effect.sync(() => {
        const entry: AuditLogEntry = {
          id: newId(),
          repoId: input.repoId,
          actor: input.actor,
          actorType: input.actorType ?? "human",
          action: input.action,
          target: input.target,
          metadata: { ...input.metadata },
          createdAt: nowIso(),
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

    return {
      createToken: (userId, name, scopes = ["repo", "user"]) =>
        Effect.gen(function* () {
          const rawBytes = new Uint8Array(24);
          globalThis.crypto.getRandomValues(rawBytes);
          const token = `ef_${bytesToHex(rawBytes)}`;
          const tokenHash = yield* sha256Hex(token);
          const record: AccessTokenRecord = {
            id: newId(),
            userId,
            name,
            tokenHash,
            scopes: [...scopes],
            createdAt: nowIso(),
          };
          yield* metadata.saveAccessToken(record);
          return { token, record };
        }),

      authenticate: (authorizationHeader) =>
        Effect.gen(function* () {
          if (!authorizationHeader) {
            return yield* new ForgeUnauthorizedError({ message: "Missing Authorization header" });
          }
          let token: string | undefined;
          if (authorizationHeader.startsWith("Bearer ")) {
            token = authorizationHeader.slice(7).trim();
          } else if (authorizationHeader.startsWith("token ")) {
            token = authorizationHeader.slice(6).trim();
          } else if (authorizationHeader.startsWith("Basic ")) {
            const decoded = atob(authorizationHeader.slice(6).trim());
            const colon = decoded.indexOf(":");
            token = colon >= 0 ? decoded.slice(colon + 1) : decoded;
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
          return yield* metadata.getUserById(record.userId);
        }),
    };
  }),
);
