import type { ForgeStorageError } from "@effect-forge/core";
import { Context, Effect, Layer } from "effect";

export const ACTIVITY_STREAMS_CONTEXT = "https://www.w3.org/ns/activitystreams";
export const FORGEFED_CONTEXT = "https://forgefed.org/ns";
export const SECURITY_CONTEXT = "https://w3id.org/security/v1";
export const ACTIVITY_JSON_CONTENT_TYPE = "application/activity+json; charset=utf-8";
export const JRD_CONTENT_TYPE = "application/jrd+json; charset=utf-8";

export type SupportedActivityType = "Follow" | "Like" | "Create" | "Offer";

export interface WebFingerLink {
  readonly rel: string;
  readonly type?: string | undefined;
  readonly href?: string | undefined;
}

export interface WebFingerResponse {
  readonly subject: string;
  readonly aliases: ReadonlyArray<string>;
  readonly links: ReadonlyArray<WebFingerLink>;
}

export interface ActorPublicKey {
  readonly id: string;
  readonly owner: string;
  readonly publicKeyPem: string;
}

export interface PersonActorDocument {
  readonly "@context": ReadonlyArray<string>;
  readonly id: string;
  readonly type: "Person";
  readonly preferredUsername: string;
  readonly name: string;
  readonly inbox: string;
  readonly outbox: string;
  readonly followers: string;
  readonly publicKey?: ActorPublicKey | undefined;
}

export interface RepositoryActorDocument {
  readonly "@context": ReadonlyArray<string>;
  readonly id: string;
  readonly type: "Repository";
  readonly name: string;
  readonly attributedTo: string;
  readonly inbox: string;
  readonly outbox: string;
  readonly followers: string;
  readonly cloneUrl: string;
}

export interface ActivityPayload {
  readonly "@context"?: unknown;
  readonly id?: string | undefined;
  readonly type?: string | undefined;
  readonly actor?: string | undefined;
  readonly object?: unknown;
  readonly target?: string | undefined;
  readonly published?: string | undefined;
  readonly summary?: string | undefined;
  readonly [key: string]: unknown;
}

export interface StoredActivity {
  readonly id: string;
  readonly type: SupportedActivityType;
  readonly actor: string;
  readonly object: unknown;
  readonly target?: string | undefined;
  readonly receivedAt: string;
  readonly raw: ActivityPayload;
}

export interface OrderedCollectionDocument {
  readonly "@context": ReadonlyArray<string>;
  readonly id: string;
  readonly type: "OrderedCollection";
  readonly totalItems: number;
  readonly orderedItems: ReadonlyArray<ActivityPayload>;
}

export interface FederationStoreShape {
  readonly recordInboxActivity: (
    activity: StoredActivity,
  ) => Effect.Effect<void, ForgeStorageError>;
  readonly listInboxActivities: () => Effect.Effect<
    ReadonlyArray<StoredActivity>,
    ForgeStorageError
  >;
  readonly addOutboxActivity: (
    username: string,
    activity: ActivityPayload,
  ) => Effect.Effect<void, ForgeStorageError>;
  readonly listOutboxActivities: (
    username: string,
  ) => Effect.Effect<ReadonlyArray<ActivityPayload>, ForgeStorageError>;
  readonly addFollower: (
    target: string,
    follower: string,
  ) => Effect.Effect<void, ForgeStorageError>;
  readonly listFollowers: (
    target: string,
  ) => Effect.Effect<ReadonlyArray<string>, ForgeStorageError>;
  readonly addStar: (repoTarget: string, actor: string) => Effect.Effect<void, ForgeStorageError>;
  readonly listStars: (
    repoTarget: string,
  ) => Effect.Effect<ReadonlyArray<string>, ForgeStorageError>;
  readonly setActorPublicKey: (
    username: string,
    publicKeyPem: string,
  ) => Effect.Effect<void, ForgeStorageError>;
  readonly getActorPublicKey: (
    username: string,
  ) => Effect.Effect<string | undefined, ForgeStorageError>;
}

export class FederationStore extends Context.Service<FederationStore, FederationStoreShape>()(
  "@effect-forge/federation/FederationStore",
) {}

export const makeInMemoryFederationStore = (): FederationStoreShape => {
  const inbox: Array<StoredActivity> = [];
  const outbox = new Map<string, Array<ActivityPayload>>();
  const followers = new Map<string, Set<string>>();
  const stars = new Map<string, Set<string>>();
  const publicKeys = new Map<string, string>();

  return {
    recordInboxActivity: (activity) =>
      Effect.sync(() => {
        inbox.push(activity);
      }),
    listInboxActivities: () => Effect.sync(() => [...inbox]),
    addOutboxActivity: (username, activity) =>
      Effect.sync(() => {
        const list = outbox.get(username) ?? [];
        list.push(activity);
        outbox.set(username, list);
      }),
    listOutboxActivities: (username) => Effect.sync(() => [...(outbox.get(username) ?? [])]),
    addFollower: (target, follower) =>
      Effect.sync(() => {
        const set = followers.get(target) ?? new Set<string>();
        set.add(follower);
        followers.set(target, set);
      }),
    listFollowers: (target) => Effect.sync(() => Array.from(followers.get(target) ?? [])),
    addStar: (repoTarget, actor) =>
      Effect.sync(() => {
        const set = stars.get(repoTarget) ?? new Set<string>();
        set.add(actor);
        stars.set(repoTarget, set);
      }),
    listStars: (repoTarget) => Effect.sync(() => Array.from(stars.get(repoTarget) ?? [])),
    setActorPublicKey: (username, publicKeyPem) =>
      Effect.sync(() => {
        publicKeys.set(username, publicKeyPem);
      }),
    getActorPublicKey: (username) => Effect.sync(() => publicKeys.get(username)),
  };
};

export const InMemoryFederationStoreLive = Layer.sync(FederationStore, makeInMemoryFederationStore);

export const buildWebFingerResponse = (
  username: string,
  host: string,
  origin: string,
): WebFingerResponse => {
  const actorUrl = `${origin}/federation/actors/${encodeURIComponent(username)}`;
  return {
    subject: `acct:${username}@${host}`,
    aliases: [actorUrl],
    links: [
      {
        rel: "self",
        type: "application/activity+json",
        href: actorUrl,
      },
      {
        rel: "http://webfinger.net/rel/profile-page",
        type: "text/html",
        href: `${origin}/${encodeURIComponent(username)}`,
      },
    ],
  };
};

export const buildPersonActor = (
  username: string,
  origin: string,
  options?: { readonly name?: string | undefined; readonly publicKeyPem?: string | undefined },
): PersonActorDocument => {
  const id = `${origin}/federation/actors/${encodeURIComponent(username)}`;
  return {
    "@context": [ACTIVITY_STREAMS_CONTEXT, FORGEFED_CONTEXT, SECURITY_CONTEXT],
    id,
    type: "Person",
    preferredUsername: username,
    name: options?.name ?? username,
    inbox: `${origin}/federation/inbox`,
    outbox: `${id}/outbox`,
    followers: `${id}/followers`,
    ...(options?.publicKeyPem !== undefined
      ? {
          publicKey: {
            id: `${id}#main-key`,
            owner: id,
            publicKeyPem: options.publicKeyPem,
          },
        }
      : {}),
  };
};

export const buildRepositoryActor = (
  owner: string,
  repo: string,
  origin: string,
): RepositoryActorDocument => {
  const id = `${origin}/federation/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return {
    "@context": [ACTIVITY_STREAMS_CONTEXT, FORGEFED_CONTEXT],
    id,
    type: "Repository",
    name: `${owner}/${repo}`,
    attributedTo: `${origin}/federation/actors/${encodeURIComponent(owner)}`,
    inbox: `${origin}/federation/inbox`,
    outbox: `${id}/outbox`,
    followers: `${id}/followers`,
    cloneUrl: `${origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
  };
};

export const buildOutboxCollection = (
  username: string,
  origin: string,
  items: ReadonlyArray<ActivityPayload>,
): OrderedCollectionDocument => ({
  "@context": [ACTIVITY_STREAMS_CONTEXT, FORGEFED_CONTEXT],
  id: `${origin}/federation/actors/${encodeURIComponent(username)}/outbox`,
  type: "OrderedCollection",
  totalItems: items.length,
  orderedItems: items,
});
