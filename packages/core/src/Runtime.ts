import { bytesToHex } from "@effect-forge/git";
import { Clock, Context, Effect, Layer, Option } from "effect";

const textEncoder = new TextEncoder();

const toOwnedBytes = (input: string | Uint8Array): Uint8Array<ArrayBuffer> => {
  const raw = typeof input === "string" ? textEncoder.encode(input) : input;
  const out = new Uint8Array(raw.byteLength);
  out.set(raw);
  return out;
};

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

export const nowUtcString: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, (ms) =>
  new Date(ms).toUTCString(),
);

export const nowUnixSeconds: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (ms) =>
  Math.floor(ms / 1000),
);

export const nextId: Effect.Effect<string> = Effect.flatMap(
  Effect.serviceOption(IdGenerator),
  (opt) =>
    Option.isSome(opt) ? opt.value.nextId : Effect.sync(() => globalThis.crypto.randomUUID()),
);

export const matchesGlob = (pattern: string, value: string): boolean => {
  if (pattern === "*" || pattern === value) return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
};

export const sha256Hex = (input: string | Uint8Array): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", toOwnedBytes(input));
    return bytesToHex(new Uint8Array(digest));
  });

export const hmacSha256Hex = (
  secret: string,
  payload: string | Uint8Array,
): Effect.Effect<string> =>
  Effect.promise(async () => {
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      toOwnedBytes(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await globalThis.crypto.subtle.sign("HMAC", key, toOwnedBytes(payload));
    return bytesToHex(new Uint8Array(sig));
  });
