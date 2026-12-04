import { Effect } from "effect";
import { GitPackError } from "./Errors.js";

/**
 * Pure-TS RFC 1950 (zlib) + RFC 1951 (DEFLATE) decompressor that reports the
 * exact number of compressed bytes consumed. Required for parsing Git packfiles
 * where zlib streams are concatenated back-to-back without explicit byte lengths.
 */

interface HuffmanTree {
  readonly counts: Int32Array;
  readonly symbols: Int32Array;
}

const MAX_BITS = 15;

const LENGTH_BASE = new Int32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]);
const LENGTH_EXTRA = new Int32Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);

const DIST_BASE = new Int32Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Int32Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

const CODE_LEN_ORDER = new Int32Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

const buildHuffman = (lengths: Int32Array, count: number): HuffmanTree => {
  const counts = new Int32Array(MAX_BITS + 1);
  for (let i = 0; i < count; i++) {
    counts[lengths[i]!] = (counts[lengths[i]!] ?? 0) + 1;
  }
  counts[0] = 0;
  const offsets = new Int32Array(MAX_BITS + 1);
  let sum = 0;
  for (let bits = 1; bits <= MAX_BITS; bits++) {
    offsets[bits] = sum;
    sum += counts[bits]!;
  }
  const symbols = new Int32Array(sum);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym]!;
    if (len !== 0) {
      const idx = offsets[len]!;
      symbols[idx] = sym;
      offsets[len] = idx + 1;
    }
  }
  return { counts, symbols };
};

const FIXED_LIT_TREE = (() => {
  const lens = new Int32Array(288);
  for (let i = 0; i <= 143; i++) lens[i] = 8;
  for (let i = 144; i <= 255; i++) lens[i] = 9;
  for (let i = 256; i <= 279; i++) lens[i] = 7;
  for (let i = 280; i <= 287; i++) lens[i] = 8;
  return buildHuffman(lens, 288);
})();

const FIXED_DIST_TREE = (() => {
  const lens = new Int32Array(32);
  lens.fill(5);
  return buildHuffman(lens, 32);
})();

class BitReader {
  private bitBuf = 0;
  private bitCount = 0;
  public bytePos: number;

  constructor(
    private readonly buf: Uint8Array,
    startOffset: number,
  ) {
    this.bytePos = startOffset;
  }

  readBits(n: number): number {
    while (this.bitCount < n) {
      if (this.bytePos >= this.buf.length) {
        throw new Error("Unexpected end of deflate stream");
      }
      this.bitBuf |= this.buf[this.bytePos++]! << this.bitCount;
      this.bitCount += 8;
    }
    const val = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return val;
  }

  alignToByte(): void {
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  readUint16LE(): number {
    if (this.bytePos + 2 > this.buf.length) {
      throw new Error("Unexpected end of stored deflate block");
    }
    const lo = this.buf[this.bytePos++]!;
    const hi = this.buf[this.bytePos++]!;
    return lo | (hi << 8);
  }

  readRawBytes(len: number): Uint8Array {
    if (this.bytePos + len > this.buf.length) {
      throw new Error("Unexpected end of stored deflate block payload");
    }
    const slice = this.buf.subarray(this.bytePos, this.bytePos + len);
    this.bytePos += len;
    return slice;
  }

  decodeSymbol(tree: HuffmanTree): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= MAX_BITS; len++) {
      code |= this.readBits(1);
      const count = tree.counts[len]!;
      if (code - count < first) {
        return tree.symbols[index + (code - first)]!;
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("Invalid Huffman code in deflate stream");
  }
}

class OutputBuffer {
  private buf: Uint8Array;
  public length = 0;

  constructor(initialCapacity = 1024) {
    this.buf = new Uint8Array(Math.max(64, initialCapacity));
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  pushByte(b: number): void {
    this.ensure(1);
    this.buf[this.length++] = b;
  }

  pushBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
  }

  copyFromHistory(distance: number, length: number): void {
    if (distance <= 0 || distance > this.length) {
      throw new Error(`Invalid deflate back-reference distance ${distance}`);
    }
    this.ensure(length);
    let src = this.length - distance;
    for (let i = 0; i < length; i++) {
      this.buf[this.length++] = this.buf[src++]!;
    }
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

const decodeDynamicTrees = (
  reader: BitReader,
): { readonly litTree: HuffmanTree; readonly distTree: HuffmanTree } => {
  const hlit = reader.readBits(5) + 257;
  const hdist = reader.readBits(5) + 1;
  const hclen = reader.readBits(4) + 4;

  const codeLenLengths = new Int32Array(19);
  for (let i = 0; i < hclen; i++) {
    codeLenLengths[CODE_LEN_ORDER[i]!] = reader.readBits(3);
  }
  const codeLenTree = buildHuffman(codeLenLengths, 19);

  const total = hlit + hdist;
  const lengths = new Int32Array(total);
  let i = 0;
  while (i < total) {
    const sym = reader.decodeSymbol(codeLenTree);
    if (sym < 16) {
      lengths[i++] = sym;
    } else if (sym === 16) {
      if (i === 0) throw new Error("Invalid repeat code 16 at start of lengths");
      const repeat = reader.readBits(2) + 3;
      const prev = lengths[i - 1]!;
      for (let r = 0; r < repeat; r++) lengths[i++] = prev;
    } else if (sym === 17) {
      const repeat = reader.readBits(3) + 3;
      for (let r = 0; r < repeat; r++) lengths[i++] = 0;
    } else if (sym === 18) {
      const repeat = reader.readBits(7) + 11;
      for (let r = 0; r < repeat; r++) lengths[i++] = 0;
    } else {
      throw new Error(`Unexpected code-length symbol ${sym}`);
    }
  }

  const litTree = buildHuffman(lengths.subarray(0, hlit), hlit);
  const distTree = buildHuffman(lengths.subarray(hlit, total), hdist);
  return { litTree, distTree };
};

export interface InflateResult {
  readonly data: Uint8Array;
  readonly bytesRead: number;
}

export const inflateZlibWithLength = (
  buf: Uint8Array,
  offset = 0,
  expectedSize?: number,
): Effect.Effect<InflateResult, GitPackError> =>
  Effect.try({
    try: () => {
      if (offset + 6 > buf.length) {
        throw new Error("Truncated zlib header");
      }
      const cmf = buf[offset]!;
      const flg = buf[offset + 1]!;
      if ((cmf & 0x0f) !== 8) {
        throw new Error(`Unsupported zlib compression method: ${cmf & 0x0f}`);
      }
      if (((cmf << 8) | flg) % 31 !== 0) {
        throw new Error("Invalid zlib header checksum");
      }
      let start = offset + 2;
      if ((flg & 0x20) !== 0) {
        // Preset dictionary ID (4 bytes)
        start += 4;
      }

      const reader = new BitReader(buf, start);
      const out = new OutputBuffer(expectedSize ?? 1024);

      let isFinal = 0;
      while (isFinal === 0) {
        isFinal = reader.readBits(1);
        const blockType = reader.readBits(2);

        if (blockType === 0) {
          reader.alignToByte();
          const len = reader.readUint16LE();
          const nlen = reader.readUint16LE();
          if ((len ^ 0xffff) !== nlen) {
            throw new Error("Invalid stored block length check");
          }
          out.pushBytes(reader.readRawBytes(len));
        } else if (blockType === 1 || blockType === 2) {
          const trees =
            blockType === 1
              ? { litTree: FIXED_LIT_TREE, distTree: FIXED_DIST_TREE }
              : decodeDynamicTrees(reader);

          for (;;) {
            const sym = reader.decodeSymbol(trees.litTree);
            if (sym < 256) {
              out.pushByte(sym);
            } else if (sym === 256) {
              break;
            } else {
              const lenIdx = sym - 257;
              if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) {
                throw new Error(`Invalid deflate length symbol ${sym}`);
              }
              const len = LENGTH_BASE[lenIdx]! + reader.readBits(LENGTH_EXTRA[lenIdx]!);
              const distSym = reader.decodeSymbol(trees.distTree);
              if (distSym < 0 || distSym >= DIST_BASE.length) {
                throw new Error(`Invalid deflate distance symbol ${distSym}`);
              }
              const dist = DIST_BASE[distSym]! + reader.readBits(DIST_EXTRA[distSym]!);
              out.copyFromHistory(dist, len);
            }
          }
        } else {
          throw new Error(`Invalid deflate block type ${blockType}`);
        }
      }

      reader.alignToByte();
      // Consume 4-byte Adler-32 trailer
      if (reader.bytePos + 4 > buf.length) {
        throw new Error("Truncated zlib Adler-32 trailer");
      }
      reader.bytePos += 4;

      return {
        data: out.toUint8Array(),
        bytesRead: reader.bytePos - offset,
      };
    },
    catch: (cause) =>
      new GitPackError({
        message: `Failed to inflate zlib stream at offset ${offset}`,
        offset,
        cause,
      }),
  });
