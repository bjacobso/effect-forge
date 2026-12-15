import { Context, Layer, Schema } from "effect";
import { type AgentRunnerShape, defaultScriptedAgentRunner } from "./Runners.js";

export const AgentRunnerDescriptorSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  model: Schema.NullOr(Schema.String),
});
export type AgentRunnerDescriptor = typeof AgentRunnerDescriptorSchema.Type;

export interface AgentRunnerRegistryShape {
  readonly defaultRunnerId: string;
  readonly listRunners: () => ReadonlyArray<AgentRunnerDescriptor>;
  readonly getRunner: (id?: string | undefined) => AgentRunnerShape | undefined;
}

export class AgentRunnerRegistry extends Context.Service<
  AgentRunnerRegistry,
  AgentRunnerRegistryShape
>()("@effect-forge/agents/AgentRunnerRegistry") {}

/**
 * Builds an `AgentRunnerRegistryShape` from a map of named `AgentRunnerShape`
 * implementations.
 */
export const makeAgentRunnerRegistry = (
  runners: Readonly<Record<string, AgentRunnerShape>>,
  defaultId?: string | undefined,
): AgentRunnerRegistryShape => {
  const entries = Object.entries(runners);
  const resolvedDefaultId =
    defaultId && runners[defaultId] !== undefined
      ? defaultId
      : (entries[0]?.[0] ?? defaultScriptedAgentRunner.name);

  const orderedEntries = [
    ...entries.filter(([id]) => id === resolvedDefaultId),
    ...entries.filter(([id]) => id !== resolvedDefaultId),
  ];

  const descriptors: ReadonlyArray<AgentRunnerDescriptor> = orderedEntries.map(([id, runner]) => ({
    id,
    name: runner.name,
    model: runner.model ?? null,
  }));

  return {
    defaultRunnerId: resolvedDefaultId,
    listRunners: () => descriptors,
    getRunner: (id) => {
      if (id !== undefined && runners[id] !== undefined) {
        return runners[id];
      }
      if (id !== undefined) {
        // Also allow matching by runner.name
        const byName = entries.find(([, r]) => r.name === id);
        if (byName) {
          return byName[1];
        }
        return undefined;
      }
      return runners[resolvedDefaultId] ?? entries[0]?.[1];
    },
  };
};

/**
 * Layer providing `AgentRunnerRegistry` with multiple registered runners
 * (e.g. `scripted`, `openrouter`, `acp:claude`, `acp-remote`).
 */
export const makeAgentRunnerRegistryLayer = (
  runners: Readonly<Record<string, AgentRunnerShape>>,
  defaultId?: string | undefined,
): Layer.Layer<AgentRunnerRegistry> =>
  Layer.succeed(AgentRunnerRegistry, makeAgentRunnerRegistry(runners, defaultId));
