import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDigestHeader,
  FederationRoutesLive,
  FederationStore,
  generateRsaKeyPair,
  makeInMemoryFederationStore,
  type OrderedCollectionDocument,
  type PersonActorDocument,
  type RepositoryActorDocument,
  signHttpRequest,
  verifyDigestHeader,
  verifyHttpRequest,
  type WebFingerResponse,
} from "../src/index.js";

describe("@effect-forge/federation", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  const createHandler = () => {
    const store = makeInMemoryFederationStore();
    const layer = FederationRoutesLive.pipe(Layer.provide(Layer.succeed(FederationStore, store)));
    const app = HttpRouter.toWebHandler(layer);
    disposers.push(app.dispose);
    return { handler: app.handler, store };
  };

  it("signs and verifies HTTP requests with HMAC-SHA256 and Digest headers", async () => {
    const body = JSON.stringify({ type: "Follow", actor: "https://remote.example/users/bob" });
    const secret = "super-secret-federation-key";

    const digest = await Effect.runPromise(computeDigestHeader(body));
    expect(digest).toMatch(/^SHA-256=/);
    expect(await Effect.runPromise(verifyDigestHeader(body, digest))).toBe(true);
    expect(await Effect.runPromise(verifyDigestHeader("tampered", digest))).toBe(false);

    const signed = await Effect.runPromise(
      signHttpRequest({
        method: "POST",
        path: "/federation/inbox",
        headers: { host: "forge.example" },
        body,
        keyId: "https://remote.example/users/bob#hmac",
        algorithm: "hmac-sha256",
        key: secret,
      }),
    );

    expect(signed.digestHeader).toBe(digest);
    expect(signed.signatureHeader).toContain('algorithm="hmac-sha256"');

    const valid = await Effect.runPromise(
      verifyHttpRequest({
        method: "POST",
        path: "/federation/inbox",
        headers: signed.headers,
        body,
        key: secret,
        expectedAlgorithm: "hmac-sha256",
      }),
    );
    expect(valid).toBe(true);

    // Tampered body must fail verification
    const tamperedBody = await Effect.runPromise(
      verifyHttpRequest({
        method: "POST",
        path: "/federation/inbox",
        headers: signed.headers,
        body: '{"type":"Delete"}',
        key: secret,
      }),
    );
    expect(tamperedBody).toBe(false);

    // Wrong key must fail verification
    const wrongKey = await Effect.runPromise(
      verifyHttpRequest({
        method: "POST",
        path: "/federation/inbox",
        headers: signed.headers,
        body,
        key: "wrong-secret",
      }),
    );
    expect(wrongKey).toBe(false);
  });

  it("signs and verifies HTTP requests with RSA-SHA256 PEM keys", async () => {
    const keyPair = await Effect.runPromise(generateRsaKeyPair());
    expect(keyPair.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(keyPair.privateKeyPem).toContain("BEGIN PRIVATE KEY");

    const body = JSON.stringify({ type: "Like", actor: "https://remote.example/users/carol" });
    const signed = await Effect.runPromise(
      signHttpRequest({
        method: "POST",
        path: "/federation/inbox",
        headers: { host: "forge.example" },
        body,
        keyId: "https://remote.example/users/carol#main-key",
        algorithm: "rsa-sha256",
        key: keyPair.privateKeyPem,
      }),
    );

    const verifiedWithPem = await Effect.runPromise(
      verifyHttpRequest({
        method: "POST",
        path: "/federation/inbox",
        headers: signed.headers,
        body,
        key: keyPair.publicKeyPem,
        expectedAlgorithm: "rsa-sha256",
      }),
    );
    expect(verifiedWithPem).toBe(true);

    const verifiedWithWrongPath = await Effect.runPromise(
      verifyHttpRequest({
        method: "POST",
        path: "/federation/other",
        headers: signed.headers,
        body,
        key: keyPair.publicKey,
      }),
    );
    expect(verifiedWithWrongPath).toBe(false);
  });

  it("serves WebFinger, Person/Repository Actor documents, Inbox activities, and Outbox", async () => {
    const { handler, store } = createHandler();
    const keyPair = await Effect.runPromise(generateRsaKeyPair());
    await Effect.runPromise(store.setActorPublicKey("alice", keyPair.publicKeyPem));

    // WebFinger
    const wfBad = await handler(new Request("http://forge.example/.well-known/webfinger"));
    expect(wfBad.status).toBe(400);

    const wfRes = await handler(
      new Request("http://forge.example/.well-known/webfinger?resource=acct:alice@forge.example", {
        headers: { host: "forge.example" },
      }),
    );
    expect(wfRes.status).toBe(200);
    const wf = (await wfRes.json()) as WebFingerResponse;
    expect(wf.subject).toBe("acct:alice@forge.example");
    expect(
      wf.links.some(
        (l) => l.rel === "self" && l.href === "http://forge.example/federation/actors/alice",
      ),
    ).toBe(true);

    // Person Actor
    const actorRes = await handler(
      new Request("http://forge.example/federation/actors/alice", {
        headers: { host: "forge.example" },
      }),
    );
    expect(actorRes.status).toBe(200);
    const actor = (await actorRes.json()) as PersonActorDocument;
    expect(actor.type).toBe("Person");
    expect(actor.preferredUsername).toBe("alice");
    expect(actor.publicKey?.publicKeyPem).toBe(keyPair.publicKeyPem);

    // Repository Actor
    const repoRes = await handler(
      new Request("http://forge.example/federation/repos/alice/demo", {
        headers: { host: "forge.example" },
      }),
    );
    expect(repoRes.status).toBe(200);
    const repo = (await repoRes.json()) as RepositoryActorDocument;
    expect(repo.type).toBe("Repository");
    expect(repo.name).toBe("alice/demo");
    expect(repo.cloneUrl).toBe("http://forge.example/alice/demo.git");

    // Inbox: Follow
    const followRes = await handler(
      new Request("http://forge.example/federation/inbox", {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          type: "Follow",
          actor: "https://remote.example/users/bob",
          object: "http://forge.example/federation/actors/alice",
        }),
      }),
    );
    expect(followRes.status).toBe(202);

    // Inbox: Like (star)
    const likeRes = await handler(
      new Request("http://forge.example/federation/inbox", {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          type: "Like",
          actor: "https://remote.example/users/bob",
          object: "http://forge.example/federation/repos/alice/demo",
        }),
      }),
    );
    expect(likeRes.status).toBe(202);

    // Inbox: Create (Ticket)
    const createRes = await handler(
      new Request("http://forge.example/federation/inbox", {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          type: "Create",
          actor: "http://forge.example/federation/actors/alice",
          object: {
            type: "Ticket",
            summary: "Support ForgeFed federation",
            content: "Track ActivityPub inbox support",
          },
        }),
      }),
    );
    expect(createRes.status).toBe(202);

    // Inbox: Offer (PullRequest)
    const offerRes = await handler(
      new Request("http://forge.example/federation/inbox", {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          type: "Offer",
          actor: "http://forge.example/federation/actors/alice",
          target: "http://forge.example/federation/repos/alice/demo",
          object: {
            type: "PullRequest",
            summary: "Add HTTP Signatures",
          },
        }),
      }),
    );
    expect(offerRes.status).toBe(202);

    // Unsupported activity rejected
    const badActivityRes = await handler(
      new Request("http://forge.example/federation/inbox", {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          type: "Delete",
          actor: "https://remote.example/users/bob",
        }),
      }),
    );
    expect(badActivityRes.status).toBe(400);

    // Verify store state
    const followers = await Effect.runPromise(
      store.listFollowers("http://forge.example/federation/actors/alice"),
    );
    expect(followers).toEqual(["https://remote.example/users/bob"]);

    const stars = await Effect.runPromise(
      store.listStars("http://forge.example/federation/repos/alice/demo"),
    );
    expect(stars).toEqual(["https://remote.example/users/bob"]);

    const inboxActivities = await Effect.runPromise(store.listInboxActivities());
    expect(inboxActivities.map((a) => a.type)).toEqual(["Follow", "Like", "Create", "Offer"]);

    // Outbox
    const outboxRes = await handler(
      new Request("http://forge.example/federation/actors/alice/outbox", {
        headers: { host: "forge.example" },
      }),
    );
    expect(outboxRes.status).toBe(200);
    const outbox = (await outboxRes.json()) as OrderedCollectionDocument;
    expect(outbox.type).toBe("OrderedCollection");
    expect(outbox.totalItems).toBe(2);
    expect(outbox.orderedItems.map((i) => i.type)).toEqual(["Create", "Offer"]);
  });
});
