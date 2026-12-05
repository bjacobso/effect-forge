import { Clock, Context, Effect, Layer, Option } from "effect";

export interface IdGeneratorShape {
  readonly nextId: Effect.Effect<string>;
}

export class IdGenerator extends Context.Service<IdGenerator, IdGeneratorShape>()(
  "@effect-forge/core/IdGenerator",
) {}

export const DefaultIdGeneratorLive: Layer.Layer<IdGenerator> = Layer.succeed(IdGenerator, {
  nextId: Effect.sync(() => globalThis.crypto.randomUUID()),
});

export const makeSequenceIdGeneratorLayer = (prefix = "id"): Layer.Layer<IdGenerator> =>
  Layer.sync(IdGenerator, () => {
    let counter = 0;
    return {
      nextId: Effect.sync(() => {
        counter += 1;
        return `${prefix}-${counter}`;
      }),
    };
  });

export const nowMillis: Effect.Effect<number> = Clock.currentTimeMillis;

export const nowIso: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, (ms) =>
  new Date(ms).toISOString(),
);

export const nowUnixSeconds: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (ms) =>
  Math.floor(ms / 1000),
);

export const nextId: Effect.Effect<string> = Effect.flatMap(
  Effect.serviceOption(IdGenerator),
  (opt) =>
    Option.isSome(opt) ? opt.value.nextId : Effect.sync(() => globalThis.crypto.randomUUID()),
);
