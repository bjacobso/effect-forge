import { bytesToHex } from "@effect-forge/git";
import { Duration, Effect, Layer, Schedule } from "effect";
import { ForgeStorageError } from "./Errors.js";
import type { Webhook } from "./Schema.js";
import { MetadataStore, WebhookDispatcher, type WebhookEvent } from "./Services.js";

const textEncoder = new TextEncoder();

const toOwnedBytes = (input: string | Uint8Array): Uint8Array<ArrayBuffer> => {
  if (typeof input === "string") {
    const encoded = textEncoder.encode(input);
    const out = new Uint8Array(encoded.byteLength);
    out.set(encoded);
    return out;
  }
  const out = new Uint8Array(input.byteLength);
  out.set(input);
  return out;
};

export const signWebhookPayload = (
  secret: string,
  payload: string | Uint8Array,
): Effect.Effect<string> =>
  Effect.promise(async () => {
    const keyBytes = toOwnedBytes(secret);
    const payloadBytes = toOwnedBytes(payload);
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await globalThis.crypto.subtle.sign("HMAC", key, payloadBytes);
    return `sha256=${bytesToHex(new Uint8Array(sig))}`;
  });

export const verifyWebhookSignature = (
  secret: string,
  payload: string | Uint8Array,
  signature: string,
): Effect.Effect<boolean> =>
  Effect.map(signWebhookPayload(secret, payload), (expected) => {
    const a = textEncoder.encode(expected);
    const b = textEncoder.encode(signature);
    if (a.byteLength !== b.byteLength) return false;
    let diff = 0;
    for (let i = 0; i < a.byteLength; i++) {
      diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
    }
    return diff === 0;
  });

export interface HttpWebhookDispatcherOptions {
  readonly secret?: string | undefined;
  readonly getSecret?: ((webhook: Webhook) => string) | undefined;
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly onDeliveryError?: ((webhook: Webhook, error: ForgeStorageError) => void) | undefined;
}

const matchesEvent = (webhook: Webhook, eventName: string): boolean =>
  webhook.active && (webhook.events.includes(eventName) || webhook.events.includes("*"));

export const makeHttpWebhookDispatcherLive = (
  options: HttpWebhookDispatcherOptions = {},
): Layer.Layer<WebhookDispatcher, never, MetadataStore> =>
  Layer.effect(
    WebhookDispatcher,
    Effect.gen(function* () {
      const metadata = yield* MetadataStore;
      const maxRetries = options.maxRetries ?? 3;
      const baseDelayMs = options.baseDelayMs ?? 100;
      const fetchImpl = options.fetch ?? globalThis.fetch;

      const deliverToHook = (hook: Webhook, event: WebhookEvent, body: string) =>
        Effect.gen(function* () {
          const secret = options.getSecret?.(hook) ?? options.secret ?? hook.id;
          const signature = yield* signWebhookPayload(secret, body);

          const attempt = Effect.tryPromise({
            try: async () => {
              const res = await fetchImpl(hook.url, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Forge-Event": event.event,
                  "X-Forge-Signature-256": signature,
                },
                body,
              });
              if (!res.ok) {
                throw new Error(`Webhook delivery failed with HTTP ${res.status}`);
              }
            },
            catch: (cause) =>
              new ForgeStorageError({
                message: `Failed to deliver webhook ${hook.id} to ${hook.url}`,
                cause,
              }),
          });

          const retried =
            maxRetries > 0
              ? Effect.retry(attempt, {
                  schedule: Schedule.exponential(Duration.millis(baseDelayMs)),
                  times: maxRetries,
                })
              : attempt;

          yield* Effect.catch(retried, (err) =>
            Effect.sync(() => {
              options.onDeliveryError?.(hook, err);
            }),
          );
        });

      return {
        dispatch: (event) =>
          Effect.gen(function* () {
            const hooks = yield* Effect.catch(metadata.listWebhooks(event.repoId), () =>
              Effect.succeed([] as ReadonlyArray<Webhook>),
            );
            const matching = hooks.filter((h) => matchesEvent(h, event.event));
            if (matching.length === 0) return;

            const body = JSON.stringify({
              event: event.event,
              repoId: event.repoId,
              payload: event.payload,
            });

            yield* Effect.forEach(matching, (hook) => deliverToHook(hook, event, body), {
              concurrency: "unbounded",
              discard: true,
            });
          }),
      };
    }),
  );

export const HttpWebhookDispatcherLive: Layer.Layer<WebhookDispatcher, never, MetadataStore> =
  makeHttpWebhookDispatcherLive();
