import { bytesToHex, hexToBytes } from "@effect-forge/git";
import { Context, Effect, Layer, Option } from "effect";
import { ForgeStorageError } from "./Errors.js";
import { nextId, nowIso } from "./Runtime.js";
import type { SecretMetadata } from "./Schema.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const DEFAULT_DEV_SECRETS_KEY = "effect-forge-dev-secrets-key-change-in-production";

const resolveEnvSecretsKey = (): string => {
  const proc = (
    globalThis as { readonly process?: { readonly env?: Record<string, string | undefined> } }
  ).process;
  return proc?.env?.FORGE_SECRETS_KEY || DEFAULT_DEV_SECRETS_KEY;
};

const toOwnedBytes = (input: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(input.byteLength);
  out.set(input);
  return out;
};

const deriveAesGcmKey = (keyMaterial: string): Effect.Effect<CryptoKey, ForgeStorageError> =>
  Effect.tryPromise({
    try: async () => {
      const encoded = toOwnedBytes(textEncoder.encode(keyMaterial));
      const hash = await globalThis.crypto.subtle.digest("SHA-256", encoded);
      return await globalThis.crypto.subtle.importKey(
        "raw",
        hash,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    },
    catch: (cause) =>
      new ForgeStorageError({
        message: "Failed to derive AES-256-GCM key",
        cause,
      }),
  });

export interface EncryptedSecretPayload {
  readonly ciphertext: string;
  readonly iv: string;
}

export const encryptSecret = (
  plaintext: string,
  keyMaterial: string,
): Effect.Effect<EncryptedSecretPayload, ForgeStorageError> =>
  Effect.gen(function* () {
    const key = yield* deriveAesGcmKey(keyMaterial);
    return yield* Effect.tryPromise({
      try: async () => {
        const iv = new Uint8Array(12);
        globalThis.crypto.getRandomValues(iv);
        const data = toOwnedBytes(textEncoder.encode(plaintext));
        const encrypted = await globalThis.crypto.subtle.encrypt(
          { name: "AES-GCM", iv },
          key,
          data,
        );
        return {
          ciphertext: bytesToHex(new Uint8Array(encrypted)),
          iv: bytesToHex(iv),
        };
      },
      catch: (cause) =>
        new ForgeStorageError({
          message: "Failed to encrypt secret with AES-256-GCM",
          cause,
        }),
    });
  });

export const decryptSecret = (
  ciphertext: string,
  iv: string,
  keyMaterial: string,
): Effect.Effect<string, ForgeStorageError> =>
  Effect.gen(function* () {
    const key = yield* deriveAesGcmKey(keyMaterial);
    return yield* Effect.tryPromise({
      try: async () => {
        const ivBytes = toOwnedBytes(hexToBytes(iv));
        const cipherBytes = toOwnedBytes(hexToBytes(ciphertext));
        const decrypted = await globalThis.crypto.subtle.decrypt(
          { name: "AES-GCM", iv: ivBytes },
          key,
          cipherBytes,
        );
        return textDecoder.decode(new Uint8Array(decrypted));
      },
      catch: (cause) =>
        new ForgeStorageError({
          message: "Failed to decrypt secret with AES-256-GCM",
          cause,
        }),
    });
  });

export const redactSecrets = (text: string, secretValues: ReadonlyArray<string>): string => {
  const uniqueNonEmpty = Array.from(
    new Set(secretValues.filter((v) => typeof v === "string" && v.length > 0)),
  ).sort((a, b) => b.length - a.length);

  let result = text;
  for (const secret of uniqueNonEmpty) {
    result = result.split(secret).join("***");
  }
  return result;
};

const PBKDF2_ITERATIONS = 100_000;

export const hashPassword = (password: string): Effect.Effect<string, ForgeStorageError> =>
  Effect.tryPromise({
    try: async () => {
      const salt = new Uint8Array(16);
      globalThis.crypto.getRandomValues(salt);
      const keyMaterial = await globalThis.crypto.subtle.importKey(
        "raw",
        toOwnedBytes(textEncoder.encode(password)),
        "PBKDF2",
        false,
        ["deriveBits"],
      );
      const bits = await globalThis.crypto.subtle.deriveBits(
        { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
        keyMaterial,
        256,
      );
      return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
    },
    catch: (cause) =>
      new ForgeStorageError({
        message: "Failed to hash password with PBKDF2-SHA256",
        cause,
      }),
  });

export const verifyPassword = (
  password: string,
  hash: string,
): Effect.Effect<boolean, ForgeStorageError> =>
  Effect.tryPromise({
    try: async () => {
      const parts = hash.split("$");
      if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
      const iterations = Number.parseInt(parts[1] ?? "", 10);
      const saltHex = parts[2] ?? "";
      const expectedHex = parts[3] ?? "";
      if (!Number.isFinite(iterations) || iterations <= 0 || !saltHex || !expectedHex) {
        return false;
      }
      const salt = toOwnedBytes(hexToBytes(saltHex));
      const keyMaterial = await globalThis.crypto.subtle.importKey(
        "raw",
        toOwnedBytes(textEncoder.encode(password)),
        "PBKDF2",
        false,
        ["deriveBits"],
      );
      const bits = await globalThis.crypto.subtle.deriveBits(
        { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
        keyMaterial,
        256,
      );
      const actualHex = bytesToHex(new Uint8Array(bits));
      if (actualHex.length !== expectedHex.length) return false;
      let diff = 0;
      for (let i = 0; i < actualHex.length; i++) {
        diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
      }
      return diff === 0;
    },
    catch: (cause) =>
      new ForgeStorageError({
        message: "Failed to verify password with PBKDF2-SHA256",
        cause,
      }),
  });

export interface SecretsKeyShape {
  readonly key: string;
}

export class SecretsKey extends Context.Service<SecretsKey, SecretsKeyShape>()(
  "@effect-forge/core/SecretsKey",
) {}

export const makeSecretsKeyLayer = (key?: string): Layer.Layer<SecretsKey> =>
  Layer.sync(SecretsKey, () => ({
    key: key || resolveEnvSecretsKey(),
  }));

export const DefaultSecretsKeyLive: Layer.Layer<SecretsKey> = makeSecretsKeyLayer();

export interface SetSecretInput {
  readonly repoId: string;
  readonly name: string;
  readonly value: string;
  readonly environment?: string | null | undefined;
}

export interface SecretsStoreShape {
  readonly setSecret: (input: SetSecretInput) => Effect.Effect<SecretMetadata, ForgeStorageError>;
  readonly listSecretNames: (
    repoId: string,
    environment?: string | null,
  ) => Effect.Effect<ReadonlyArray<SecretMetadata>, ForgeStorageError>;
  readonly getDecryptedSecrets: (
    repoId: string,
    environment?: string | null,
  ) => Effect.Effect<Readonly<Record<string, string>>, ForgeStorageError>;
  readonly deleteSecret: (
    repoId: string,
    name: string,
    environment?: string | null,
  ) => Effect.Effect<void, ForgeStorageError>;
}

export class SecretsStore extends Context.Service<SecretsStore, SecretsStoreShape>()(
  "@effect-forge/core/SecretsStore",
) {}

interface StoredEncryptedSecret {
  readonly metadata: SecretMetadata;
  readonly ciphertext: string;
  readonly iv: string;
}

export const makeInMemorySecretsStore = (keyMaterial?: string): SecretsStoreShape => {
  const key = keyMaterial || resolveEnvSecretsKey();
  const entries = new Map<string, StoredEncryptedSecret>();

  const makeKey = (repoId: string, name: string, environment: string | null): string =>
    `${repoId}:${environment ?? ""}:${name}`;

  return {
    setSecret: (input) =>
      Effect.gen(function* () {
        const env = input.environment ?? null;
        const mapKey = makeKey(input.repoId, input.name, env);
        const existing = entries.get(mapKey);
        const now = yield* nowIso;
        const id = existing?.metadata.id ?? (yield* nextId);
        const encrypted = yield* encryptSecret(input.value, key);
        const metadata: SecretMetadata = {
          id,
          repoId: input.repoId,
          name: input.name,
          environment: env,
          createdAt: existing?.metadata.createdAt ?? now,
          updatedAt: now,
        };
        entries.set(mapKey, {
          metadata,
          ciphertext: encrypted.ciphertext,
          iv: encrypted.iv,
        });
        return metadata;
      }),

    listSecretNames: (repoId, environment) =>
      Effect.sync(() => {
        const out: Array<SecretMetadata> = [];
        for (const entry of entries.values()) {
          if (entry.metadata.repoId !== repoId) continue;
          if (environment !== undefined && entry.metadata.environment !== environment) continue;
          out.push(entry.metadata);
        }
        return out;
      }),

    getDecryptedSecrets: (repoId, environment = null) =>
      Effect.gen(function* () {
        const resolved: Record<string, string> = {};
        // First apply repo-wide secrets (environment === null)
        for (const entry of entries.values()) {
          if (entry.metadata.repoId === repoId && entry.metadata.environment === null) {
            resolved[entry.metadata.name] = yield* decryptSecret(entry.ciphertext, entry.iv, key);
          }
        }
        // Then overlay environment-scoped secrets when an environment is requested
        if (environment) {
          for (const entry of entries.values()) {
            if (entry.metadata.repoId === repoId && entry.metadata.environment === environment) {
              resolved[entry.metadata.name] = yield* decryptSecret(entry.ciphertext, entry.iv, key);
            }
          }
        }
        return resolved;
      }),

    deleteSecret: (repoId, name, environment = null) =>
      Effect.sync(() => {
        entries.delete(makeKey(repoId, name, environment));
      }),
  };
};

export const InMemorySecretsStoreLive: Layer.Layer<SecretsStore> = Layer.effect(
  SecretsStore,
  Effect.gen(function* () {
    const keyOpt = yield* Effect.serviceOption(SecretsKey);
    const key = Option.isSome(keyOpt) ? keyOpt.value.key : resolveEnvSecretsKey();
    return makeInMemorySecretsStore(key);
  }),
);
