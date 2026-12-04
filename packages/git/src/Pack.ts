import { Effect } from "effect";
import { bytesToHex, concatBytes, deflateZlib, sha1Bytes } from "./Crypto.js";
import { type GitError, GitPackError } from "./Errors.js";
import { type GitObjectType, hashGitObject, type Oid, type RawGitObject } from "./Object.js";
import { inflateZlibWithLength } from "./Zlib.js";

const OBJ_COMMIT = 1;
const OBJ_TREE = 2;
const OBJ_BLOB = 3;
const OBJ_TAG = 4;
const OBJ_OFS_DELTA = 6;
const OBJ_REF_DELTA = 7;

const typeNumToName = (num: number): GitObjectType | undefined => {
  switch (num) {
    case OBJ_COMMIT:
      return "commit";
    case OBJ_TREE:
      return "tree";
    case OBJ_BLOB:
      return "blob";
    case OBJ_TAG:
      return "tag";
    default:
      return undefined;
  }
};

const nameToTypeNum = (name: GitObjectType): number => {
  switch (name) {
    case "commit":
      return OBJ_COMMIT;
    case "tree":
      return OBJ_TREE;
    case "blob":
      return OBJ_BLOB;
    case "tag":
      return OBJ_TAG;
  }
};

const readDeltaVarint = (buf: Uint8Array, start: number): { value: number; offset: number } => {
  let offset = start;
  let value = 0;
  let shift = 0;
  for (;;) {
    if (offset >= buf.length) throw new Error("Truncated delta varint");
    const b = buf[offset++]!;
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { value, offset };
};

export const applyDelta = (base: Uint8Array, delta: Uint8Array): Uint8Array => {
  const src = readDeltaVarint(delta, 0);
  if (src.value !== base.byteLength) {
    throw new Error(`Delta base size mismatch: expected ${src.value}, got ${base.byteLength}`);
  }
  const dst = readDeltaVarint(delta, src.offset);
  const out = new Uint8Array(dst.value);
  let outPos = 0;
  let pos = dst.offset;

  while (pos < delta.length) {
    const cmd = delta[pos++]!;
    if ((cmd & 0x80) !== 0) {
      let copyOffset = 0;
      let copySize = 0;
      if ((cmd & 0x01) !== 0) copyOffset |= delta[pos++]!;
      if ((cmd & 0x02) !== 0) copyOffset |= delta[pos++]! << 8;
      if ((cmd & 0x04) !== 0) copyOffset |= delta[pos++]! << 16;
      if ((cmd & 0x08) !== 0) copyOffset |= delta[pos++]! << 24;
      if ((cmd & 0x10) !== 0) copySize |= delta[pos++]!;
      if ((cmd & 0x20) !== 0) copySize |= delta[pos++]! << 8;
      if ((cmd & 0x40) !== 0) copySize |= delta[pos++]! << 16;
      if (copySize === 0) copySize = 0x10000;
      out.set(base.subarray(copyOffset, copyOffset + copySize), outPos);
      outPos += copySize;
    } else if (cmd > 0) {
      out.set(delta.subarray(pos, pos + cmd), outPos);
      pos += cmd;
      outPos += cmd;
    } else {
      throw new Error("Reserved delta opcode 0x00");
    }
  }

  if (outPos !== dst.value) {
    throw new Error(`Delta output size mismatch: expected ${dst.value}, got ${outPos}`);
  }
  return out;
};

const readPackObjectHeader = (
  buf: Uint8Array,
  start: number,
): { typeNum: number; size: number; offset: number } => {
  let offset = start;
  if (offset >= buf.length) throw new Error("Truncated pack object header");
  let b = buf[offset++]!;
  const typeNum = (b >>> 4) & 0x07;
  let size = b & 0x0f;
  let shift = 4;
  while ((b & 0x80) !== 0) {
    if (offset >= buf.length) throw new Error("Truncated pack object size");
    b = buf[offset++]!;
    size |= (b & 0x7f) << shift;
    shift += 7;
  }
  return { typeNum, size, offset };
};

const readOfsDeltaOffset = (
  buf: Uint8Array,
  start: number,
): { deltaOffset: number; offset: number } => {
  let offset = start;
  if (offset >= buf.length) throw new Error("Truncated OFS_DELTA offset");
  let b = buf[offset++]!;
  let deltaOffset = b & 0x7f;
  while ((b & 0x80) !== 0) {
    if (offset >= buf.length) throw new Error("Truncated OFS_DELTA offset varint");
    b = buf[offset++]!;
    deltaOffset = ((deltaOffset + 1) << 7) | (b & 0x7f);
  }
  return { deltaOffset, offset };
};

const encodePackObjectHeader = (typeNum: number, size: number): Uint8Array => {
  const bytes: Array<number> = [];
  let remaining = size;
  let first = (typeNum << 4) | (remaining & 0x0f);
  remaining >>>= 4;
  if (remaining > 0) first |= 0x80;
  bytes.push(first);
  while (remaining > 0) {
    let next = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) next |= 0x80;
    bytes.push(next);
  }
  return new Uint8Array(bytes);
};

export const parsePack = (
  packBytes: Uint8Array,
  resolveExternal?: (oid: Oid) => Effect.Effect<RawGitObject, GitError>,
): Effect.Effect<ReadonlyArray<RawGitObject>, GitError> =>
  Effect.gen(function* () {
    if (packBytes.byteLength < 32) {
      return yield* new GitPackError({ message: "Packfile too small (< 32 bytes)" });
    }
    if (
      packBytes[0] !== 0x50 ||
      packBytes[1] !== 0x41 ||
      packBytes[2] !== 0x43 ||
      packBytes[3] !== 0x4b
    ) {
      return yield* new GitPackError({ message: "Invalid packfile magic (expected PACK)" });
    }
    const view = new DataView(packBytes.buffer, packBytes.byteOffset, packBytes.byteLength);
    const version = view.getUint32(4, false);
    if (version !== 2 && version !== 3) {
      return yield* new GitPackError({ message: `Unsupported packfile version ${version}` });
    }
    const numObjects = view.getUint32(8, false);

    // Verify trailing 20-byte SHA-1 checksum
    const bodyWithoutChecksum = packBytes.subarray(0, packBytes.byteLength - 20);
    const expectedChecksum = bytesToHex(packBytes.subarray(packBytes.byteLength - 20));
    const actualChecksum = bytesToHex(yield* sha1Bytes(bodyWithoutChecksum));
    if (actualChecksum !== expectedChecksum) {
      return yield* new GitPackError({
        message: `Packfile checksum mismatch: expected ${expectedChecksum}, got ${actualChecksum}`,
      });
    }

    const byOffset = new Map<number, RawGitObject>();
    const byOid = new Map<Oid, RawGitObject>();
    const result: Array<RawGitObject> = [];

    let offset = 12;
    for (let i = 0; i < numObjects; i++) {
      const entryStart = offset;
      const header = yield* Effect.try({
        try: () => readPackObjectHeader(packBytes, offset),
        catch: (cause) =>
          new GitPackError({ message: `Malformed pack object header #${i}`, offset, cause }),
      });
      offset = header.offset;

      if (header.typeNum >= OBJ_COMMIT && header.typeNum <= OBJ_TAG) {
        const typeName = typeNumToName(header.typeNum)!;
        const inflated = yield* inflateZlibWithLength(packBytes, offset, header.size);
        offset += inflated.bytesRead;
        const obj = yield* hashGitObject(typeName, inflated.data);
        byOffset.set(entryStart, obj);
        byOid.set(obj.oid, obj);
        result.push(obj);
      } else if (header.typeNum === OBJ_OFS_DELTA) {
        const ofs = yield* Effect.try({
          try: () => readOfsDeltaOffset(packBytes, offset),
          catch: (cause) =>
            new GitPackError({ message: `Malformed OFS_DELTA offset #${i}`, offset, cause }),
        });
        offset = ofs.offset;
        const inflated = yield* inflateZlibWithLength(packBytes, offset, header.size);
        offset += inflated.bytesRead;
        const basePos = entryStart - ofs.deltaOffset;
        const baseObj = byOffset.get(basePos);
        if (!baseObj) {
          return yield* new GitPackError({
            message: `OFS_DELTA base object not found at offset ${basePos}`,
            offset: entryStart,
          });
        }
        const reconstructed = yield* Effect.try({
          try: () => applyDelta(baseObj.content, inflated.data),
          catch: (cause) =>
            new GitPackError({
              message: `Failed to apply OFS_DELTA at offset ${entryStart}`,
              offset: entryStart,
              cause,
            }),
        });
        const obj = yield* hashGitObject(baseObj.type, reconstructed);
        byOffset.set(entryStart, obj);
        byOid.set(obj.oid, obj);
        result.push(obj);
      } else if (header.typeNum === OBJ_REF_DELTA) {
        if (offset + 20 > packBytes.byteLength - 20) {
          return yield* new GitPackError({
            message: `Truncated REF_DELTA base OID at offset ${offset}`,
            offset,
          });
        }
        const baseOid = bytesToHex(packBytes.subarray(offset, offset + 20));
        offset += 20;
        const inflated = yield* inflateZlibWithLength(packBytes, offset, header.size);
        offset += inflated.bytesRead;
        let baseObj = byOid.get(baseOid);
        if (!baseObj && resolveExternal) {
          baseObj = yield* resolveExternal(baseOid);
        }
        if (!baseObj) {
          return yield* new GitPackError({
            message: `REF_DELTA base object ${baseOid} not found`,
            offset: entryStart,
          });
        }
        const reconstructed = yield* Effect.try({
          try: () => applyDelta(baseObj.content, inflated.data),
          catch: (cause) =>
            new GitPackError({
              message: `Failed to apply REF_DELTA against ${baseOid}`,
              offset: entryStart,
              cause,
            }),
        });
        const obj = yield* hashGitObject(baseObj.type, reconstructed);
        byOffset.set(entryStart, obj);
        byOid.set(obj.oid, obj);
        result.push(obj);
      } else {
        return yield* new GitPackError({
          message: `Unknown pack object type ${header.typeNum}`,
          offset: entryStart,
        });
      }
    }

    return result;
  });

export const buildPack = (
  objects: ReadonlyArray<RawGitObject>,
): Effect.Effect<Uint8Array, GitPackError> =>
  Effect.gen(function* () {
    const header = new Uint8Array(12);
    header[0] = 0x50; // P
    header[1] = 0x41; // A
    header[2] = 0x43; // C
    header[3] = 0x4b; // K
    const view = new DataView(header.buffer);
    view.setUint32(4, 2, false);
    view.setUint32(8, objects.length, false);

    const parts: Array<Uint8Array> = [header];
    for (const obj of objects) {
      const objHeader = encodePackObjectHeader(nameToTypeNum(obj.type), obj.content.byteLength);
      const compressed = yield* deflateZlib(obj.content);
      parts.push(objHeader, compressed);
    }

    const body = concatBytes(parts);
    const checksum = yield* sha1Bytes(body);
    return concatBytes([body, checksum]);
  });
