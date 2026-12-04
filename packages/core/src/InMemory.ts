import { bytesToHex } from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { ForgeConflictError, ForgeNotFoundError, ForgeUnauthorizedError } from "./Errors.js";
import type {
  AccessTokenRecord,
  BranchProtectionRule,
  Comment,
  Issue,
  PullRequest,
  PullRequestReview,
  Repository,
  User,
  Webhook,
} from "./Schema.js";
import {
  AuthService,
  BlobStore,
  CollaborationStore,
  type CollaborationStoreShape,
  MetadataStore,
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

export const InMemoryBlobStoreLive: Layer.Layer<BlobStore> = Layer.sync(BlobStore, () => {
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
});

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
