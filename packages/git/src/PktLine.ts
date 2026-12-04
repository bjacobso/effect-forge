import { Effect } from "effect";
import { concatBytes } from "./Crypto.js";
import { GitProtocolError } from "./Errors.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const FLUSH_PKT = encoder.encode("0000");
export const DELIM_PKT = encoder.encode("0001");

export const encodePktLine = (payload: string | Uint8Array): Uint8Array => {
  const body = typeof payload === "string" ? encoder.encode(payload) : payload;
  const len = body.byteLength + 4;
  const prefix = encoder.encode(len.toString(16).padStart(4, "0"));
  return concatBytes([prefix, body]);
};

export const encodeSidebandPktLine = (channel: 1 | 2 | 3, data: Uint8Array): Uint8Array => {
  const body = new Uint8Array(data.byteLength + 1);
  body[0] = channel;
  body.set(data, 1);
  return encodePktLine(body);
};

export type PktLine =
  | { readonly _tag: "Flush" }
  | { readonly _tag: "Delim" }
  | { readonly _tag: "Data"; readonly raw: Uint8Array; readonly text: string };

export interface ParsedPktSection {
  readonly lines: ReadonlyArray<PktLine>;
  readonly nextOffset: number;
}

/**
 * Parses pkt-lines until either EOF or (when `stopAtFlush` is true) the first `0000` flush packet.
 * Setting `stopAtFlush: true` is essential for `git-receive-pack` where a binary packfile
 * immediately follows the command section's flush packet.
 */
export const parsePktLines = (
  input: Uint8Array,
  options?: { readonly startOffset?: number; readonly stopAtFlush?: boolean },
): Effect.Effect<ParsedPktSection, GitProtocolError> =>
  Effect.try({
    try: () => {
      const lines: Array<PktLine> = [];
      let offset = options?.startOffset ?? 0;
      const stopAtFlush = options?.stopAtFlush ?? false;

      while (offset < input.length) {
        if (offset + 4 > input.length) {
          throw new Error(`Truncated pkt-line length at offset ${offset}`);
        }
        const lenHex = decoder.decode(input.subarray(offset, offset + 4));
        const len = Number.parseInt(lenHex, 16);
        if (Number.isNaN(len)) {
          throw new Error(`Invalid pkt-line hex length "${lenHex}" at offset ${offset}`);
        }
        offset += 4;
        if (len === 0) {
          lines.push({ _tag: "Flush" });
          if (stopAtFlush) break;
          continue;
        }
        if (len === 1) {
          lines.push({ _tag: "Delim" });
          continue;
        }
        if (len < 4) {
          throw new Error(`Invalid pkt-line length ${len} at offset ${offset - 4}`);
        }
        const payloadLen = len - 4;
        if (offset + payloadLen > input.length) {
          throw new Error(
            `Truncated pkt-line payload: expected ${payloadLen} bytes at offset ${offset}`,
          );
        }
        const raw = input.subarray(offset, offset + payloadLen);
        lines.push({
          _tag: "Data",
          raw,
          text: decoder.decode(raw),
        });
        offset += payloadLen;
      }

      return { lines, nextOffset: offset };
    },
    catch: (cause) =>
      new GitProtocolError({ message: "Failed to parse Git pkt-line stream", cause }),
  });
