import { Effect } from "effect";
import { GitPackError } from "./Errors.js";

const HEX_DIGITS = "0123456789abcdef";

export const bytesToHex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_DIGITS[b >>> 4]! + HEX_DIGITS[b & 0x0f]!;
  }
  return out;
};

export const hexToBytes = (hex: string): Uint8Array => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

export const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
};

export const sha1Bytes = (data: Uint8Array): Effect.Effect<Uint8Array> =>
  Effect.promise(async () => {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const digest = await globalThis.crypto.subtle.digest("SHA-1", copy.buffer);
    return new Uint8Array(digest);
  });

export const sha1Hex = (data: Uint8Array): Effect.Effect<string> =>
  Effect.map(sha1Bytes(data), bytesToHex);

export const deflateZlib = (data: Uint8Array): Effect.Effect<Uint8Array, GitPackError> =>
  Effect.tryPromise({
    try: async () => {
      const cs = new CompressionStream("deflate");
      const writer = cs.writable.getWriter();
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const writePromise = writer.write(copy).then(() => writer.close());
      const reader = cs.readable.getReader();
      const chunks: Array<Uint8Array> = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      await writePromise;
      return concatBytes(chunks);
    },
    catch: (cause) => new GitPackError({ message: "Failed to zlib-deflate payload", cause }),
  });
