import { Effect } from "effect";
import { bytesToHex, concatBytes, hexToBytes, sha1Hex } from "./Crypto.js";
import { GitCorruptObjectError } from "./Errors.js";

export type GitObjectType = "blob" | "tree" | "commit" | "tag";
export type Oid = string;

export const ZERO_OID: Oid = "0".repeat(40);

export interface RawGitObject {
  readonly type: GitObjectType;
  readonly content: Uint8Array;
  readonly oid: Oid;
}

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
  readonly timestamp: number; // Unix seconds
  readonly timezone: string; // e.g. "+0000"
}

export interface GitTreeEntry {
  readonly mode: string; // "100644" | "100755" | "040000" | "120000" | "160000"
  readonly name: string;
  readonly oid: Oid;
  readonly kind: "blob" | "tree" | "symlink" | "commit";
}

export interface GitCommit {
  readonly oid: Oid;
  readonly tree: Oid;
  readonly parents: ReadonlyArray<Oid>;
  readonly author: GitIdentity;
  readonly committer: GitIdentity;
  readonly message: string;
}

export interface GitTag {
  readonly oid: Oid;
  readonly target: Oid;
  readonly targetType: GitObjectType;
  readonly tagName: string;
  readonly tagger?: GitIdentity | undefined;
  readonly message: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const hashGitObject = (
  type: GitObjectType,
  content: Uint8Array,
): Effect.Effect<RawGitObject> => {
  const header = encoder.encode(`${type} ${content.byteLength}\0`);
  const full = concatBytes([header, content]);
  return Effect.map(sha1Hex(full), (oid) => ({ type, content, oid }));
};

export const serializeLooseObject = (type: GitObjectType, content: Uint8Array): Uint8Array => {
  const header = encoder.encode(`${type} ${content.byteLength}\0`);
  return concatBytes([header, content]);
};

export const parseLooseObject = (
  raw: Uint8Array,
): Effect.Effect<RawGitObject, GitCorruptObjectError> =>
  Effect.gen(function* () {
    const nulIdx = raw.indexOf(0);
    if (nulIdx < 0) {
      return yield* new GitCorruptObjectError({ message: "Missing NUL byte in loose object" });
    }
    const header = decoder.decode(raw.subarray(0, nulIdx));
    const spaceIdx = header.indexOf(" ");
    if (spaceIdx < 0) {
      return yield* new GitCorruptObjectError({ message: `Malformed object header: ${header}` });
    }
    const type = header.slice(0, spaceIdx);
    const size = Number.parseInt(header.slice(spaceIdx + 1), 10);
    if (type !== "blob" && type !== "tree" && type !== "commit" && type !== "tag") {
      return yield* new GitCorruptObjectError({ message: `Unknown object type: ${type}` });
    }
    const content = raw.slice(nulIdx + 1);
    if (content.byteLength !== size) {
      return yield* new GitCorruptObjectError({
        message: `Object size mismatch: header=${size}, actual=${content.byteLength}`,
      });
    }
    const oid = yield* sha1Hex(raw);
    return { type, content, oid };
  });

const modeToKind = (mode: string): GitTreeEntry["kind"] => {
  if (mode === "40000" || mode === "040000") return "tree";
  if (mode === "120000") return "symlink";
  if (mode === "160000") return "commit";
  return "blob";
};

const normalizeMode = (mode: string): string => (mode === "40000" ? "040000" : mode);

const treeSortKey = (entry: { readonly name: string; readonly mode: string }): string =>
  modeToKind(entry.mode) === "tree" ? `${entry.name}/` : entry.name;

export const encodeTree = (
  entries: ReadonlyArray<Pick<GitTreeEntry, "mode" | "name" | "oid">>,
): Uint8Array => {
  const sorted = [...entries].sort((a, b) => {
    const ka = treeSortKey(a);
    const kb = treeSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const chunks: Array<Uint8Array> = [];
  for (const entry of sorted) {
    // Git stores directory mode without leading zero ("40000") in binary tree objects
    const wireMode = entry.mode === "040000" ? "40000" : entry.mode;
    chunks.push(encoder.encode(`${wireMode} ${entry.name}\0`));
    chunks.push(hexToBytes(entry.oid));
  }
  return concatBytes(chunks);
};

export const parseTree = (
  content: Uint8Array,
): Effect.Effect<ReadonlyArray<GitTreeEntry>, GitCorruptObjectError> =>
  Effect.try({
    try: () => {
      const entries: Array<GitTreeEntry> = [];
      let i = 0;
      while (i < content.length) {
        const spaceIdx = content.indexOf(0x20, i);
        if (spaceIdx < 0) throw new Error("Missing space in tree entry");
        const mode = decoder.decode(content.subarray(i, spaceIdx));
        const nulIdx = content.indexOf(0x00, spaceIdx + 1);
        if (nulIdx < 0) throw new Error("Missing NUL in tree entry");
        const name = decoder.decode(content.subarray(spaceIdx + 1, nulIdx));
        if (nulIdx + 21 > content.length) throw new Error("Truncated SHA-1 in tree entry");
        const oid = bytesToHex(content.subarray(nulIdx + 1, nulIdx + 21));
        entries.push({
          mode: normalizeMode(mode),
          name,
          oid,
          kind: modeToKind(mode),
        });
        i = nulIdx + 21;
      }
      return entries;
    },
    catch: (cause) => new GitCorruptObjectError({ message: "Failed to parse Git tree", cause }),
  });

const formatIdentity = (id: GitIdentity): string =>
  `${id.name} <${id.email}> ${id.timestamp} ${id.timezone}`;

const parseIdentity = (raw: string): GitIdentity => {
  const match = /^(.+?)\s+<([^>]*)>\s+(\d+)\s+([+-]\d{4})$/.exec(raw.trim());
  if (!match) {
    return { name: raw.trim(), email: "", timestamp: 0, timezone: "+0000" };
  }
  return {
    name: match[1]!,
    email: match[2]!,
    timestamp: Number.parseInt(match[3]!, 10),
    timezone: match[4]!,
  };
};

export const encodeCommit = (commit: Omit<GitCommit, "oid">): Uint8Array => {
  const lines: Array<string> = [`tree ${commit.tree}`];
  for (const parent of commit.parents) {
    lines.push(`parent ${parent}`);
  }
  lines.push(`author ${formatIdentity(commit.author)}`);
  lines.push(`committer ${formatIdentity(commit.committer)}`);
  lines.push("");
  return encoder.encode(`${lines.join("\n")}\n${commit.message}`);
};

export const parseCommit = (
  oid: Oid,
  content: Uint8Array,
): Effect.Effect<GitCommit, GitCorruptObjectError> =>
  Effect.try({
    try: () => {
      const text = decoder.decode(content);
      const sepIdx = text.indexOf("\n\n");
      const headerBlock = sepIdx >= 0 ? text.slice(0, sepIdx) : text;
      const message = sepIdx >= 0 ? text.slice(sepIdx + 2) : "";

      let tree = "";
      const parents: Array<Oid> = [];
      let author: GitIdentity = { name: "", email: "", timestamp: 0, timezone: "+0000" };
      let committer: GitIdentity = { name: "", email: "", timestamp: 0, timezone: "+0000" };

      for (const line of headerBlock.split("\n")) {
        if (line.startsWith("tree ")) {
          tree = line.slice(5).trim();
        } else if (line.startsWith("parent ")) {
          parents.push(line.slice(7).trim());
        } else if (line.startsWith("author ")) {
          author = parseIdentity(line.slice(7));
        } else if (line.startsWith("committer ")) {
          committer = parseIdentity(line.slice(10));
        }
      }

      if (tree.length !== 40) {
        throw new Error(`Invalid commit tree OID: ${tree}`);
      }
      return { oid, tree, parents, author, committer, message };
    },
    catch: (cause) =>
      new GitCorruptObjectError({ message: `Failed to parse commit ${oid}`, oid, cause }),
  });
