import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  type ForgeGitEvent,
  ForgeService,
  ForgeServiceLive,
  GitEventBus,
  InMemoryGitEventBusLive,
  InMemoryMetadataStoreLive,
  makeHttpWebhookDispatcherLive,
  makeSequenceIdGeneratorLayer,
  nextId,
  NoopWebhookDispatcherLive,
  nowIso,
  nowUnixSeconds,
  verifyWebhookSignature,
} from "../src/index.js";

describe("@effect-forge/core Phase 9 Runtime, GitEventBus, and HttpClient Webhooks", () => {
  it("produces deterministic IDs and timestamps with TestClock + makeSequenceIdGeneratorLayer", async () => {
    const metadata = InMemoryMetadataStoreLive;
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forge = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive)),
    );
    const layer = Layer.mergeAll(forge, TestClock.layer(), makeSequenceIdGeneratorLayer("det"));

    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          // Advance TestClock to 2026-01-02T03:04:05.000Z
          const targetMs = Date.parse("2026-01-02T03:04:05.000Z");
          yield* TestClock.setTime(targetMs);

          const iso = yield* nowIso;
          const unix = yield* nowUnixSeconds;
          const firstId = yield* nextId;

          const svc = yield* ForgeService;
          const user = yield* svc.createUser({ username: "det-user", email: "det@example.com" });
          const repo = yield* svc.createRepo({
            owner: "det-user",
            name: "det-repo",
            autoInit: true,
          });
          const commits = yield* svc.listCommits("det-user", "det-repo", "main");

          return { iso, unix, firstId, user, repo, commits };
        }),
        layer,
      ),
    );

    expect(res.iso).toBe("2026-01-02T03:04:05.000Z");
    expect(res.unix).toBe(Math.floor(Date.parse("2026-01-02T03:04:05.000Z") / 1000));
    expect(res.firstId).toBe("det-1");
    expect(res.user.id).toBe("det-2");
    expect(res.user.createdAt).toBe("2026-01-02T03:04:05.000Z");
    expect(res.repo.id).toBe("det-3");
    expect(res.repo.createdAt).toBe("2026-01-02T03:04:05.000Z");
    expect(res.commits[0]?.author.timestamp).toBe(res.unix);
  });

  it("publishes Push events to GitEventBus and unsubscribes automatically on Scope close", async () => {
    const metadata = InMemoryMetadataStoreLive;
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const bus = InMemoryGitEventBusLive;
    const forge = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive, bus)),
    );
    const layer = Layer.merge(forge, bus);

    const received: Array<ForgeGitEvent> = [];

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* ForgeService;
          const eventBus = yield* GitEventBus;

          // Subscribe inside a bounded Scope
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* eventBus.subscribe((event) =>
                Effect.sync(() => {
                  received.push(event);
                }),
              );
              yield* svc.provisionRepo({
                owner: "acme",
                name: "bus-demo",
                files: { "README.md": "# Bus Demo\n" },
              });
            }),
          );

          // After Scope closes, handler is unsubscribed
          yield* svc.commitFiles("acme", "bus-demo", {
            branch: "main",
            files: { "after.txt": "after scope close\n" },
            author: {
              name: "Acme",
              email: "acme@example.com",
              timestamp: 1733260800,
              timezone: "+0000",
            },
            message: "Second commit\n",
          });
        }),
        layer,
      ),
    );

    expect(received).toHaveLength(1);
    expect(received[0]?._tag).toBe("Push");
    if (received[0]?._tag === "Push") {
      expect(received[0].name).toBe("bus-demo");
    }
  });

  it("delivers signed webhooks through Effect HttpClient when provided", async () => {
    const secret = "http-client-secret";
    const captured: Array<{
      url: string;
      event: string | undefined;
      sig: string | undefined;
      body: string;
    }> = [];

    const mockHttpClient = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const bodyText =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          captured.push({
            url: request.url,
            event: request.headers["x-forge-event"],
            sig: request.headers["x-forge-signature-256"],
            body: bodyText,
          });
          return HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }));
        }),
      ),
    );

    const metadata = InMemoryMetadataStoreLive;
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const webhooks = makeHttpWebhookDispatcherLive({ secret, maxRetries: 0 }).pipe(
      Layer.provide(Layer.merge(metadata, mockHttpClient)),
    );
    const forge = ForgeServiceLive.pipe(Layer.provide(Layer.mergeAll(metadata, git, webhooks)));

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* ForgeService;
          yield* svc.createRepo({ owner: "acme", name: "client-hooks", autoInit: true });
          yield* svc.createWebhook("acme", "client-hooks", "https://hooks.test/receive", [
            "issues.opened",
          ]);
          yield* svc.createIssue("acme", "client-hooks", {
            title: "HttpClient delivery test",
            authorUsername: "acme",
          });
        }),
        forge,
      ),
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://hooks.test/receive");
    expect(captured[0]?.event).toBe("issues.opened");
    expect(captured[0]?.sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    const ok = await Effect.runPromise(
      verifyWebhookSignature(secret, captured[0]?.body ?? "", captured[0]?.sig ?? ""),
    );
    expect(ok).toBe(true);
  });
});
