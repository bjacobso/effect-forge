import {
  ActionsServiceLive,
  makeEffectStepRunnerLayer,
  subscribeActionsToGitEventBus,
} from "@effect-forge/actions";
import {
  FactoryEventStore,
  ForgeService,
  ForgeServiceLive,
  InMemoryFactoryEventStoreLive,
  InMemoryGitEventBusLive,
  InMemoryMetadataStoreLive,
  NoopWebhookDispatcherLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer, Stream } from "effect";
import { LanguageModel } from "effect/ai";
import { describe, expect, it } from "vitest";
import {
  AgentService,
  AgentServiceLive,
  AgentStore,
  makeEffectAiAgentRunnerLayer,
  makeHttpAgentRunnerLayer,
  makeInMemoryAgentStore,
  makeScriptedAgentRunnerLayer,
} from "../src/index.js";

const VALIDATE_WORKFLOW = `
name: ci
on: [push, pull_request]
jobs:
  validate:
    runs-on: effect-isolate
    steps:
      - uses: effect/validate-json
`;

const makeBaseLayers = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const busLayer = InMemoryGitEventBusLive;
  const eventStoreLayer = InMemoryFactoryEventStoreLive;
  const forgeLayer = ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        InMemoryMetadataStoreLive,
        gitLayer,
        NoopWebhookDispatcherLive,
        busLayer,
        eventStoreLayer,
      ),
    ),
  );
  const actionsLayer = ActionsServiceLive.pipe(
    Layer.provide(Layer.mergeAll(makeEffectStepRunnerLayer(), forgeLayer, eventStoreLayer)),
  );
  return { gitLayer, busLayer, eventStoreLayer, forgeLayer, actionsLayer };
};

describe("@effect-forge/agents", () => {
  it("runs ScriptedAgentRunner end-to-end with branch creation, Actions checks, Change open, multi-turn follow-up, event replay, and cancel", async () => {
    const { busLayer, eventStoreLayer, forgeLayer, actionsLayer } = makeBaseLayers();
    const agentLayer = AgentServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(forgeLayer, actionsLayer, eventStoreLayer, makeScriptedAgentRunnerLayer()),
      ),
    );
    const fullLayer = Layer.mergeAll(
      forgeLayer,
      actionsLayer,
      busLayer,
      eventStoreLayer,
      agentLayer,
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* subscribeActionsToGitEventBus;
          const forge = yield* ForgeService;
          const agents = yield* AgentService;
          const factoryEvents = yield* FactoryEventStore;

          yield* forge.createUser({ username: "ben", email: "ben@example.com" });
          yield* forge.provisionRepo({
            owner: "ben",
            name: "acme-config",
            files: {
              "config/account.json": '{"name":"Acme","tier":"starter"}\n',
              ".forge/workflows/validate.yml": VALIDATE_WORKFLOW,
            },
          });

          // Turn 1: start session with autoOpenChange
          const turn1 = yield* agents.startSession({
            owner: "ben",
            repo: "acme-config",
            prompt: "Upgrade account tier to enterprise",
            autoOpenChange: true,
            actor: "ben",
          });

          const lastSeqTurn1 = turn1.events[turn1.events.length - 1]?.seq ?? 0;

          // Turn 2: follow-up message on the SAME branch
          const turn2 = yield* agents.sendMessage(
            turn1.session.id,
            "Add SOC2 compliance flag",
            "ben",
          );

          const replayedAfterTurn1 = yield* agents.getEvents(turn1.session.id, lastSeqTurn1);
          const streamedAll = yield* Stream.runCollect(agents.streamEvents(turn1.session.id));
          const sessions = yield* agents.listSessions("ben", "acme-config");

          // Cancel session and verify subsequent sendMessage is rejected
          const cancelled = yield* agents.cancelSession(turn1.session.id);
          const sendAfterCancel = yield* agents
            .sendMessage(turn1.session.id, "Should fail", "ben")
            .pipe(Effect.flip);

          const allFactoryEvents = yield* factoryEvents.listSince(0);
          return {
            turn1,
            turn2,
            replayedAfterTurn1,
            streamedAll,
            sessions,
            cancelled,
            sendAfterCancel,
            allFactoryEvents,
          };
        }),
      ).pipe(Effect.provide(fullLayer)),
    );

    expect(result.turn1.session.branch).toMatch(/^agent\//);
    expect(result.turn1.session.status).toBe("completed");
    expect(result.turn1.session.headSha).toBeTruthy();
    expect(result.turn1.session.changeNumber).toBe(1);
    expect(result.turn1.events.some((e) => e.type === "tool_call")).toBe(true);
    expect(result.turn1.events.some((e) => e.type === "commit_created")).toBe(true);
    expect(result.turn1.events.some((e) => e.type === "change_opened")).toBe(true);
    expect(result.turn1.events.some((e) => e.type === "checks_updated")).toBe(true);
    expect(result.turn1.events.some((e) => e.type === "assistant_message")).toBe(true);

    // Turn 2 stayed on the same branch and produced a new commit SHA
    expect(result.turn2.session.branch).toBe(result.turn1.session.branch);
    expect(result.turn2.session.headSha).not.toBe(result.turn1.session.headSha);
    expect(result.replayedAfterTurn1.some((e) => e.type === "user_message")).toBe(true);
    expect(result.replayedAfterTurn1.some((e) => e.type === "commit_created")).toBe(true);
    expect(result.streamedAll.length).toBe(result.turn2.events.length);
    expect(result.sessions).toHaveLength(1);

    expect(result.cancelled.status).toBe("cancelled");
    expect(result.sendAfterCancel._tag).toBe("AgentValidationError");
    expect(
      result.allFactoryEvents.some(
        (e) =>
          e.event.type === "agent.updated" &&
          e.event.repo === "ben/acme-config" &&
          e.event.sessionId === result.turn1.session.id &&
          e.event.status === "completed",
      ),
    ).toBe(true);
  });

  it("runs EffectAiAgentRunner with a mock effect/ai LanguageModel invoking repository tools", async () => {
    const { forgeLayer } = makeBaseLayers();

    const mockLanguageModelLayer = Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () =>
          Effect.succeed([
            {
              type: "tool-call",
              id: "call-1",
              name: "list_files",
              params: {},
            },
            {
              type: "tool-call",
              id: "call-2",
              name: "commit_files",
              params: {
                message: "ai: add feature flag",
                files: { "config/flags.json": '{"aiEnabled":true}\n' },
              },
            },
            {
              type: "tool-call",
              id: "call-3",
              name: "open_change",
              params: {
                title: "Enable AI feature flag",
                body: "Added config/flags.json via Effect AI runner",
              },
            },
            {
              type: "text",
              text: "I inspected the repository, committed config/flags.json, and opened Change #1.",
            },
          ]),
        streamText: () => Stream.empty,
      }),
    );

    const runnerLayer = makeEffectAiAgentRunnerLayer({ modelName: "mock-claude" }).pipe(
      Layer.provide(mockLanguageModelLayer),
    );
    const agentLayer = AgentServiceLive.pipe(Layer.provide(Layer.merge(forgeLayer, runnerLayer)));
    const fullLayer = Layer.merge(forgeLayer, agentLayer);

    const { session, events } = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const agents = yield* AgentService;
        yield* forge.createUser({ username: "ada", email: "ada@example.com" });
        yield* forge.provisionRepo({
          owner: "ada",
          name: "ai-repo",
          files: { "README.md": "# AI Repo\n" },
        });
        return yield* agents.startSession({
          owner: "ada",
          repo: "ai-repo",
          prompt: "Add an AI feature flag and open a Change",
          actor: "ada",
        });
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(session.status).toBe("completed");
    expect(session.runner).toBe("effect-ai");
    expect(session.model).toBe("mock-claude");
    expect(session.headSha).toBeTruthy();
    expect(session.changeNumber).toBe(1);
    expect(events.some((e) => e.type === "tool_call" && e.payload["tool"] === "list_files")).toBe(
      true,
    );
    expect(events.some((e) => e.type === "tool_call" && e.payload["tool"] === "commit_files")).toBe(
      true,
    );
    expect(events.some((e) => e.type === "commit_created")).toBe(true);
    expect(events.some((e) => e.type === "change_opened")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "assistant_message" &&
          String(e.payload["content"]).includes("config/flags.json"),
      ),
    ).toBe(true);
  });

  it("dispatches turns remotely via HttpAgentRunner and persists sessions across AgentStore instances", async () => {
    const { forgeLayer } = makeBaseLayers();
    const sharedStore = await Effect.runPromise(makeInMemoryAgentStore);
    const storeLayer = Layer.succeed(AgentStore, sharedStore);

    const receivedUrls: Array<string> = [];
    const mockFetcher: typeof globalThis.fetch = async (input, init) => {
      receivedUrls.push(typeof input === "string" ? input : input.toString());
      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      return new Response(
        JSON.stringify({
          events: [{ type: "tool_call", payload: { tool: "remote_edit" } }],
          commit: {
            message: `remote: ${body.prompt ?? ""}`,
            files: { "remote.txt": "written by remote sandbox\n" },
          },
          assistantMessage: "Remote HTTP agent completed the edit.",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const httpRunnerLayer = makeHttpAgentRunnerLayer({
      endpoint: "https://agent-sandbox.example.test/turn",
      headers: { authorization: "Bearer test-token" },
      fetcher: mockFetcher,
      model: "remote-v1",
    });

    const firstAgentLayer = AgentServiceLive.pipe(
      Layer.provide(Layer.mergeAll(forgeLayer, storeLayer, httpRunnerLayer)),
    );

    const created = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const agents = yield* AgentService;
        yield* forge.createUser({ username: "ops", email: "ops@example.com" });
        yield* forge.provisionRepo({
          owner: "ops",
          name: "infra",
          files: { "README.md": "# Infra\n" },
        });
        return yield* agents.startSession({
          owner: "ops",
          repo: "infra",
          prompt: "Create remote.txt",
          actor: "ops",
        });
      }).pipe(Effect.provide(Layer.merge(forgeLayer, firstAgentLayer))),
    );

    expect(receivedUrls).toEqual(["https://agent-sandbox.example.test/turn"]);
    expect(created.session.status).toBe("completed");
    expect(created.session.headSha).toBeTruthy();

    // New AgentService instance backed by the same AgentStore (simulating restart)
    const secondAgentLayer = AgentServiceLive.pipe(
      Layer.provide(Layer.merge(forgeLayer, storeLayer)),
    );
    const { loaded, loadedEvents } = await Effect.runPromise(
      Effect.gen(function* () {
        const agents = yield* AgentService;
        const loaded = yield* agents.getSession(created.session.id);
        const loadedEvents = yield* agents.getEvents(created.session.id);
        return { loaded, loadedEvents };
      }).pipe(Effect.provide(Layer.merge(forgeLayer, secondAgentLayer))),
    );

    expect(loaded.id).toBe(created.session.id);
    expect(loaded.headSha).toBe(created.session.headSha);
    expect(loadedEvents.some((e) => e.type === "commit_created")).toBe(true);
    expect(loadedEvents.some((e) => e.type === "assistant_message")).toBe(true);
  });
});
