import { Effect } from "effect";
import { concatBytes } from "./Crypto.js";
import { type GitError, GitProtocolError } from "./Errors.js";
import type { Oid } from "./Object.js";
import {
  DELIM_PKT,
  encodePktLine,
  encodeSidebandPktLine,
  FLUSH_PKT,
  parsePktLines,
} from "./PktLine.js";
import type { GitRef } from "./Storage.js";

export type GitProtocolVersion = 1 | 2;

export interface GitProtocolOptions {
  readonly protocolVersion?: GitProtocolVersion | undefined;
}

export interface ProtocolV2Request {
  readonly command: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly args: ReadonlyArray<string>;
}

export interface LsRefsArgs {
  readonly peel: boolean;
  readonly symrefs: boolean;
  readonly unborn: boolean;
  readonly refPrefixes: ReadonlyArray<string>;
}

export interface FetchV2Args {
  readonly wants: ReadonlyArray<Oid>;
  readonly haves: ReadonlySet<Oid>;
  readonly done: boolean;
}

const OID_RE = /^[0-9a-f]{40}$/;
const MAX_SIDEBAND_CHUNK = 65_515;
const textDecoder = new TextDecoder();

/**
 * Parses the HTTP `Git-Protocol` header value (e.g. `"version=2"` or `"version=2:..."`)
 * into a `GitProtocolVersion`. Defaults to `1` for missing or unknown values.
 */
export const parseGitProtocolHeader = (header: string | undefined): GitProtocolVersion => {
  if (!header) return 1;
  const parts = header.split(":").map((part) => part.trim());
  return parts.includes("version=2") ? 2 : 1;
};

/**
 * Encodes the Git Protocol v2 capability advertisement for `GET /info/refs?service=git-upload-pack`.
 */
export const encodeProtocolV2InfoRefs = (
  service: "git-upload-pack" | "git-receive-pack",
): { readonly contentType: string; readonly body: Uint8Array } => {
  const chunks: Array<Uint8Array> = [
    encodePktLine(`# service=${service}\n`),
    FLUSH_PKT,
    encodePktLine("version 2\n"),
    encodePktLine("agent=effect-forge/0.1\n"),
    encodePktLine("ls-refs=unborn\n"),
    encodePktLine("fetch\n"),
    encodePktLine("object-format=sha1\n"),
    FLUSH_PKT,
  ];
  return {
    contentType: `application/x-${service}-advertisement`,
    body: concatBytes(chunks),
  };
};

/**
 * Parses a Git Protocol v2 command request pkt-line stream.
 */
export const parseProtocolV2Request = (
  requestBody: Uint8Array,
): Effect.Effect<ProtocolV2Request, GitProtocolError> =>
  Effect.gen(function* () {
    const { lines } = yield* parsePktLines(requestBody);
    let command: string | undefined;
    const capabilities: Array<string> = [];
    const args: Array<string> = [];
    let inArgs = false;

    for (const line of lines) {
      if (line._tag === "Flush") {
        break;
      }
      if (line._tag === "Delim") {
        inArgs = true;
        continue;
      }
      const text = line.text.replace(/\r?\n$/, "");
      if (!inArgs) {
        if (text.startsWith("command=")) {
          command = text.slice("command=".length).trim();
        } else if (text.length > 0) {
          capabilities.push(text);
        }
      } else if (text.length > 0) {
        args.push(text);
      }
    }

    if (!command) {
      return yield* new GitProtocolError({
        message: "Missing protocol v2 command line",
      });
    }

    return { command, capabilities, args };
  });

export const parseLsRefsArgs = (args: ReadonlyArray<string>): LsRefsArgs => {
  let peel = false;
  let symrefs = false;
  let unborn = false;
  const refPrefixes: Array<string> = [];

  for (const arg of args) {
    if (arg === "peel") {
      peel = true;
    } else if (arg === "symrefs") {
      symrefs = true;
    } else if (arg === "unborn") {
      unborn = true;
    } else if (arg.startsWith("ref-prefix ")) {
      refPrefixes.push(arg.slice("ref-prefix ".length));
    }
  }

  return { peel, symrefs, unborn, refPrefixes };
};

export const parseFetchV2Args = (args: ReadonlyArray<string>): FetchV2Args => {
  const wants: Array<Oid> = [];
  const haves = new Set<Oid>();
  let done = false;

  for (const arg of args) {
    if (arg === "done") {
      done = true;
    } else if (arg.startsWith("want ")) {
      const oid = arg.slice("want ".length).trim();
      if (OID_RE.test(oid)) wants.push(oid);
    } else if (arg.startsWith("have ")) {
      const oid = arg.slice("have ".length).trim();
      if (OID_RE.test(oid)) haves.add(oid);
    }
  }

  return { wants, haves, done };
};

export const parseTagObjectTarget = (content: Uint8Array): Oid | undefined => {
  const text = textDecoder.decode(content);
  const firstLine = text.split("\n", 1)[0] ?? "";
  if (firstLine.startsWith("object ")) {
    const oid = firstLine.slice("object ".length).trim();
    if (OID_RE.test(oid)) return oid;
  }
  return undefined;
};

const matchesPrefixes = (name: string, prefixes: ReadonlyArray<string>): boolean =>
  prefixes.length === 0 || prefixes.some((prefix) => name.startsWith(prefix));

export interface ProtocolV2Handlers {
  readonly listRefs: (repoId: string) => Effect.Effect<ReadonlyArray<GitRef>, GitError>;
  readonly getHead: (repoId: string) => Effect.Effect<string, GitError>;
  readonly hasObject: (repoId: string, oid: Oid) => Effect.Effect<boolean, GitError>;
  readonly peelTag: (repoId: string, oid: Oid) => Effect.Effect<Oid | undefined, GitError>;
  readonly buildPackForWants: (
    repoId: string,
    wants: ReadonlyArray<Oid>,
    haves: ReadonlySet<Oid>,
  ) => Effect.Effect<Uint8Array, GitError>;
}

const encodePackfileSection = (pack: Uint8Array): Array<Uint8Array> => {
  const chunks: Array<Uint8Array> = [encodePktLine("packfile\n")];
  for (let off = 0; off < pack.byteLength; off += MAX_SIDEBAND_CHUNK) {
    const slice = pack.subarray(off, Math.min(off + MAX_SIDEBAND_CHUNK, pack.byteLength));
    chunks.push(encodeSidebandPktLine(1, slice));
  }
  chunks.push(FLUSH_PKT);
  return chunks;
};

/**
 * Executes a Git Protocol v2 command (`ls-refs` or `fetch`) using the supplied repository handlers.
 */
export const executeProtocolV2 = (
  handlers: ProtocolV2Handlers,
  repoId: string,
  service: "git-upload-pack" | "git-receive-pack",
  requestBody: Uint8Array,
): Effect.Effect<{ readonly contentType: string; readonly body: Uint8Array }, GitError> =>
  Effect.gen(function* () {
    if (service !== "git-upload-pack") {
      return yield* new GitProtocolError({
        message: `Protocol v2 is not supported for service ${service}`,
      });
    }

    const req = yield* parseProtocolV2Request(requestBody);

    if (req.command === "ls-refs") {
      const parsedArgs = parseLsRefsArgs(req.args);
      const allRefs = yield* handlers.listRefs(repoId);
      const headRef = yield* handlers.getHead(repoId);
      const headOid = allRefs.find((r) => r.name === headRef)?.oid;
      const chunks: Array<Uint8Array> = [];

      if (matchesPrefixes("HEAD", parsedArgs.refPrefixes)) {
        if (headOid) {
          const symrefAttr = parsedArgs.symrefs ? ` symref-target:${headRef}` : "";
          chunks.push(encodePktLine(`${headOid} HEAD${symrefAttr}\n`));
        } else if (parsedArgs.unborn) {
          const symrefAttr = parsedArgs.symrefs ? ` symref-target:${headRef}` : "";
          chunks.push(encodePktLine(`unborn HEAD${symrefAttr}\n`));
        }
      }

      for (const ref of allRefs) {
        if (!matchesPrefixes(ref.name, parsedArgs.refPrefixes)) continue;
        let peeledAttr = "";
        if (parsedArgs.peel) {
          const peeled = yield* handlers.peelTag(repoId, ref.oid);
          if (peeled) {
            peeledAttr = ` peeled:${peeled}`;
          }
        }
        chunks.push(encodePktLine(`${ref.oid} ${ref.name}${peeledAttr}\n`));
      }

      chunks.push(FLUSH_PKT);
      return {
        contentType: "application/x-git-upload-pack-result",
        body: concatBytes(chunks),
      };
    }

    if (req.command === "fetch") {
      const parsedArgs = parseFetchV2Args(req.args);

      if (parsedArgs.wants.length === 0) {
        return {
          contentType: "application/x-git-upload-pack-result",
          body: concatBytes([
            encodePktLine("acknowledgments\n"),
            encodePktLine("NAK\n"),
            FLUSH_PKT,
          ]),
        };
      }

      if (parsedArgs.done) {
        const pack = yield* handlers.buildPackForWants(repoId, parsedArgs.wants, parsedArgs.haves);
        return {
          contentType: "application/x-git-upload-pack-result",
          body: concatBytes(encodePackfileSection(pack)),
        };
      }

      // Negotiation round (client did not send `done`)
      const commonHaves: Array<Oid> = [];
      for (const haveOid of parsedArgs.haves) {
        if (yield* handlers.hasObject(repoId, haveOid)) {
          commonHaves.push(haveOid);
        }
      }

      if (commonHaves.length === 0) {
        return {
          contentType: "application/x-git-upload-pack-result",
          body: concatBytes([
            encodePktLine("acknowledgments\n"),
            encodePktLine("NAK\n"),
            FLUSH_PKT,
          ]),
        };
      }

      const pack = yield* handlers.buildPackForWants(
        repoId,
        parsedArgs.wants,
        new Set(commonHaves),
      );
      const chunks: Array<Uint8Array> = [encodePktLine("acknowledgments\n")];
      for (const oid of commonHaves) {
        chunks.push(encodePktLine(`ACK ${oid}\n`));
      }
      chunks.push(encodePktLine("ready\n"));
      chunks.push(DELIM_PKT);
      chunks.push(...encodePackfileSection(pack));

      return {
        contentType: "application/x-git-upload-pack-result",
        body: concatBytes(chunks),
      };
    }

    return yield* new GitProtocolError({
      message: `Unsupported protocol v2 command: ${req.command}`,
    });
  });
