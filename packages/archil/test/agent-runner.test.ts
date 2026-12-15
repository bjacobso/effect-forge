import {
  ActionsServiceLive,
  makeEffectStepRunnerLayer,
  subscribeActionsToGitEventBus,
} from "@effect-forge/actions";
import {
  AgentRunner,
  AgentService,
  AgentServiceLive,
  makeAgentRunnerRegistryLayer,
} from "@effect-forge/agents";
import {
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
  type ArchilAgentRunnerShape,
  makeArchilAgentRunner,
  makeArchilAgentRunnerLayer,
} from "../src/AgentRunner.js";
import { ArchilClient } from "../src/Client.js";
import { makeMockArchilClientLayer } from "../src/MockClient.js";

const VALIDATE_WORKFLOW = `
name: ci
on: [push, pull_request]
jobs:
  validate:
    runs-on: effect-isolate
    steps:
      - uses: effect/validate-json
`;

const makeBaseForgeLayers = () => {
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

describe("@effect-forge/archil AgentRunner", () => {
  it("persists one CoW-forked Archil disk across multiple turns, runs exec, and commits changes back to ForgeService", async () => {
    const { busLayer, eventStoreLayer, forgeLayer, actionsLayer } = makeBaseForgeLayers();
    const archilLayer = makeMockArchilClientLayer();

    let turnIndex = 0;
    const mockModelLayer = Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => {
          turnIndex += 1;
          if (turnIndex === 1) {
            return Effect.succeed([
              {
                type: "tool-call",
                id: "t1-1",
                name: "list_files",
                params: {},
              },
              {
                type: "tool-call",
                id: "t1-2",
                name: "write_file",
                params: {
                  path: "config/feature.json",
                  content: '{"archil":true,"turn":1}\n',
                },
              },
              {
                type: "tool-call",
                id: "t1-3",
                name: "exec",
                params: {
                  command:
                    'echo "persist-from-turn-1" > .agent-scratch.txt && echo "repo=$FORGE_REPO"',
                },
              },
              {
                type: "tool-call",
                id: "t1-4",
                name: "commit_changes",
                params: {
                  message: "archil(turn 1): add config/feature.json",
                  paths: ["config/feature.json"],
                },
              },
              {
                type: "text",
                text: "Turn 1 wrote config/feature.json, saved scratch state on the Archil disk, and committed.",
              },
            ]);
          }

          // Turn 2: reads scratch file written by exec in Turn 1, generates a file via exec,
          // commits it, checks CI statuses, and opens a Change.
          return Effect.succeed([
            {
              type: "tool-call",
              id: "t2-1",
              name: "read_file",
              params: { path: ".agent-scratch.txt" },
            },
            {
              type: "tool-call",
              id: "t2-2",
              name: "exec",
              params: {
                command: 'cat .agent-scratch.txt && echo "built-in-turn-2" > GENERATED.txt',
              },
            },
            {
              type: "tool-call",
              id: "t2-3",
              name: "commit_changes",
              params: {
                message: "archil(turn 2): add GENERATED.txt from exec",
                paths: ["GENERATED.txt"],
              },
            },
            {
              type: "tool-call",
              id: "t2-4",
              name: "list_checks",
              params: {},
            },
            {
              type: "tool-call",
              id: "t2-5",
              name: "open_change",
              params: {
                title: "Add Archil feature config and generated artifact",
                body: "Created across two turns on a persistent Archil disk.",
              },
            },
            {
              type: "text",
              text: "Turn 2 verified Turn 1 disk state, generated GENERATED.txt via exec, committed, and opened Change #1.",
            },
          ]);
        },
        streamText: () => Stream.empty,
      }),
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const archil = yield* ArchilClient;
          const runner: ArchilAgentRunnerShape = yield* makeArchilAgentRunner({
            name: "archil",
            modelName: "mock-archil-llm",
          });
          const registryLayer = makeAgentRunnerRegistryLayer({ archil: runner }, "archil");
          const agentLayer = AgentServiceLive.pipe(
            Layer.provide(Layer.mergeAll(forgeLayer, actionsLayer, eventStoreLayer, registryLayer)),
          );

          return yield* Effect.gen(function* () {
            yield* subscribeActionsToGitEventBus;
            const forge = yield* ForgeService;
            const agents = yield* AgentService;

            yield* forge.createUser({ username: "ben", email: "ben@example.com" });
            yield* forge.provisionRepo({
              owner: "ben",
              name: "archil-demo",
              files: {
                "README.md": "# Archil Demo\n",
                ".forge/workflows/validate.yml": VALIDATE_WORKFLOW,
              },
            });

            // Turn 1
            const turn1 = yield* agents.startSession({
              owner: "ben",
              repo: "archil-demo",
              prompt: "Add feature config and keep scratch state",
              runner: "archil",
              actor: "ben",
            });
            const diskAfterTurn1 = yield* runner.getSessionDisk(turn1.session.id);

            // Turn 2 on the SAME session
            const turn2 = yield* agents.sendMessage(
              turn1.session.id,
              "Verify scratch state, generate artifact, and open a Change",
              "ben",
            );
            const diskAfterTurn2 = yield* runner.getSessionDisk(turn1.session.id);

            // Verify committed files exist in ForgeService on the agent branch
            const decoder = new TextDecoder();
            const featureBytes = yield* forge.readFile(
              "ben",
              "archil-demo",
              turn2.session.branch,
              "config/feature.json",
            );
            const generatedBytes = yield* forge.readFile(
              "ben",
              "archil-demo",
              turn2.session.branch,
              "GENERATED.txt",
            );

            // Verify base disk was NOT mutated by session writes (CoW isolation)
            const baseDisks = yield* archil.listDisks({ name: "forge-agent-base-ben-archil-demo" });
            const baseFeatureFile =
              baseDisks[0] !== undefined
                ? yield* archil.readTextFile(baseDisks[0].id, "config/feature.json")
                : null;

            return {
              turn1,
              turn2,
              diskAfterTurn1,
              diskAfterTurn2,
              featureText: decoder.decode(featureBytes),
              generatedText: decoder.decode(generatedBytes),
              baseDiskCount: baseDisks.length,
              baseFeatureFile,
            };
          }).pipe(
            Effect.provide(
              Layer.mergeAll(forgeLayer, actionsLayer, busLayer, eventStoreLayer, agentLayer),
            ),
          );
        }),
      ).pipe(Effect.provide(Layer.merge(archilLayer, mockModelLayer))),
    );

    // Same persistent disk reused across Turn 1 and Turn 2
    expect(result.diskAfterTurn1).toBeDefined();
    expect(result.diskAfterTurn2).toBeDefined();
    expect(result.diskAfterTurn2?.id).toBe(result.diskAfterTurn1?.id);
    expect(result.diskAfterTurn1?.parentDiskId).toBeTruthy();

    // Base disk stayed clean (CoW isolation)
    expect(result.baseDiskCount).toBe(1);
    expect(result.baseFeatureFile).toBeNull();

    // Turn 1 & Turn 2 commits landed on the agent branch in ForgeService
    expect(result.turn1.session.status).toBe("completed");
    expect(result.turn2.session.status).toBe("completed");
    expect(result.turn2.session.headSha).not.toBe(result.turn1.session.headSha);
    expect(result.turn2.session.changeNumber).toBe(1);
    expect(result.featureText).toBe('{"archil":true,"turn":1}\n');
    expect(result.generatedText).toBe("built-in-turn-2\n");

    // Verify Turn 2 exec saw Turn 1 scratch file and Turn 1 exec saw FORGE_REPO
    const execResults = result.turn2.events.filter(
      (e) => e.type === "tool_result" && e.payload["tool"] === "exec",
    );
    expect(execResults).toHaveLength(2);
    expect(String(execResults[0]?.payload["stdout"])).toContain("repo=ben/archil-demo");
    expect(String(execResults[1]?.payload["stdout"])).toContain("persist-from-turn-1");
    expect(result.turn2.events.some((e) => e.type === "change_opened")).toBe(true);
    expect(result.turn2.events.some((e) => e.type === "checks_updated")).toBe(true);
  });

  it("supports instant CoW workspace branching via forkSessionDisk without affecting the original session disk", async () => {
    const { forgeLayer } = makeBaseForgeLayers();
    const archilLayer = makeMockArchilClientLayer();

    const mockModelLayer = Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () =>
          Effect.succeed([
            {
              type: "tool-call",
              id: "f-1",
              name: "write_file",
              params: {
                path: "src/app.ts",
                content: 'export const version = "v1";\n',
              },
            },
            {
              type: "text",
              text: "Wrote src/app.ts on the session disk.",
            },
          ]),
        streamText: () => Stream.empty,
      }),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const archil = yield* ArchilClient;
        const runner = yield* makeArchilAgentRunner({ name: "archil" });
        const runnerLayer = Layer.succeed(AgentRunner, runner);
        const agentLayer = AgentServiceLive.pipe(
          Layer.provide(Layer.merge(forgeLayer, runnerLayer)),
        );

        const { session } = yield* Effect.gen(function* () {
          const forge = yield* ForgeService;
          const agents = yield* AgentService;
          yield* forge.createUser({ username: "ada", email: "ada@example.com" });
          yield* forge.provisionRepo({
            owner: "ada",
            name: "cow-lab",
            files: { "README.md": "# CoW Lab\n" },
          });
          return yield* agents.startSession({
            owner: "ada",
            repo: "cow-lab",
            prompt: "Write v1 of src/app.ts",
            actor: "ada",
          });
        }).pipe(Effect.provide(Layer.merge(forgeLayer, agentLayer)));

        const originalDisk = yield* runner.getSessionDisk(session.id);
        const forkedDisk = yield* runner.forkSessionDisk(session.id, "experiment-v2");

        // Fork inherits files written during the session
        const inheritedApp = yield* archil.readTextFile(forkedDisk.id, "src/app.ts");

        // Mutate the forked disk and verify original session disk is unaffected
        yield* archil.writeFile(forkedDisk.id, "src/app.ts", 'export const version = "v2-fork";\n');
        yield* archil.writeFile(forkedDisk.id, "EXPERIMENT.md", "# Experiment\n");

        const originalAppAfterForkWrite = yield* archil.readTextFile(
          originalDisk!.id,
          "src/app.ts",
        );
        const originalExperimentFile = yield* archil.readTextFile(
          originalDisk!.id,
          "EXPERIMENT.md",
        );
        const forkedAppAfterWrite = yield* archil.readTextFile(forkedDisk.id, "src/app.ts");

        // Unknown session ID fails with typed ArchilError
        const missingErr = yield* runner
          .forkSessionDisk("does-not-exist", "bad-fork")
          .pipe(Effect.flip);

        return {
          originalDisk,
          forkedDisk,
          inheritedApp,
          originalAppAfterForkWrite,
          originalExperimentFile,
          forkedAppAfterWrite,
          missingErr,
        };
      }).pipe(Effect.provide(Layer.merge(archilLayer, mockModelLayer))),
    );

    expect(outcome.originalDisk).toBeDefined();
    expect(outcome.forkedDisk.name).toBe("experiment-v2");
    expect(outcome.forkedDisk.parentDiskId).toBe(outcome.originalDisk?.id);
    expect(outcome.forkedDisk.id).not.toBe(outcome.originalDisk?.id);
    expect(outcome.inheritedApp).toBe('export const version = "v1";\n');
    expect(outcome.originalAppAfterForkWrite).toBe('export const version = "v1";\n');
    expect(outcome.originalExperimentFile).toBeNull();
    expect(outcome.forkedAppAfterWrite).toBe('export const version = "v2-fork";\n');
    expect(outcome.missingErr._tag).toBe("ArchilError");
    expect(outcome.missingErr.code).toBe("SessionDiskNotFound");
  });

  it("works directly via makeArchilAgentRunnerLayer with AgentServiceLive", async () => {
    const { forgeLayer } = makeBaseForgeLayers();
    const archilLayer = makeMockArchilClientLayer();
    const mockModelLayer = Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () =>
          Effect.succeed([
            {
              type: "tool-call",
              id: "l-1",
              name: "exec",
              params: { command: 'echo "hello archil" > hello.txt' },
            },
            {
              type: "tool-call",
              id: "l-2",
              name: "commit_changes",
              params: { message: "add hello.txt via layer" },
            },
            {
              type: "text",
              text: "Committed hello.txt from Archil layer runner.",
            },
          ]),
        streamText: () => Stream.empty,
      }),
    );

    const archilRunnerLayer = makeArchilAgentRunnerLayer({
      name: "archil",
      modelName: "archil-layer-model",
    }).pipe(Layer.provide(Layer.merge(archilLayer, mockModelLayer)));

    const agentLayer = AgentServiceLive.pipe(
      Layer.provide(Layer.merge(forgeLayer, archilRunnerLayer)),
    );

    const { session, committedText } = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const agents = yield* AgentService;
        yield* forge.createUser({ username: "ops", email: "ops@example.com" });
        yield* forge.provisionRepo({
          owner: "ops",
          name: "layer-repo",
          files: { "README.md": "# Layer Repo\n" },
        });
        const turn = yield* agents.startSession({
          owner: "ops",
          repo: "layer-repo",
          prompt: "Create hello.txt",
          actor: "ops",
        });
        const bytes = yield* forge.readFile("ops", "layer-repo", turn.session.branch, "hello.txt");
        return { session: turn.session, committedText: new TextDecoder().decode(bytes) };
      }).pipe(Effect.provide(Layer.merge(forgeLayer, agentLayer))),
    );

    expect(session.status).toBe("completed");
    expect(session.runner).toBe("archil");
    expect(session.model).toBe("archil-layer-model");
    expect(committedText).toBe("hello archil\n");
  });
});
