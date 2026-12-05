import { concatBytes } from "@effect-forge/git";
import { Effect } from "effect";
import { ForgeStorageError } from "./Errors.js";
import { nowUnixSeconds } from "./Runtime.js";

export type ArchiveFormat = "tar.gz" | "zip";

export interface ArchiveFileEntry {
  readonly path: string;
  readonly content: Uint8Array;
  readonly mode?: number | undefined;
  readonly mtime?: number | undefined;
}

const textEncoder = new TextEncoder();

const normalizeArchivePath = (rawPath: string): string =>
  rawPath.replace(/^\/+/, "").replace(/\/+/g, "/");

const writeAscii = (buf: Uint8Array, offset: number, str: string, maxLen: number): void => {
  const bytes = textEncoder.encode(str);
  const len = Math.min(bytes.byteLength, maxLen);
  for (let i = 0; i < len; i++) {
    buf[offset + i] = bytes[i]!;
  }
};

const writeOctal = (buf: Uint8Array, offset: number, value: number, width: number): void => {
  const str = Math.max(0, Math.floor(value))
    .toString(8)
    .padStart(width - 1, "0");
  writeAscii(buf, offset, str.slice(-(width - 1)), width - 1);
  buf[offset + width - 1] = 0;
};

const splitUstarPath = (path: string): { readonly name: string; readonly prefix: string } => {
  const encoded = textEncoder.encode(path);
  if (encoded.byteLength <= 100) {
    return { name: path, prefix: "" };
  }
  const slashIdx = path.lastIndexOf("/", 155);
  if (slashIdx > 0 && textEncoder.encode(path.slice(slashIdx + 1)).byteLength <= 100) {
    return {
      prefix: path.slice(0, slashIdx),
      name: path.slice(slashIdx + 1),
    };
  }
  return { name: path.slice(-100), prefix: "" };
};

export const createTarArchive = (
  files: ReadonlyArray<ArchiveFileEntry>,
  defaultMtime = 0,
): Uint8Array => {
  const chunks: Array<Uint8Array> = [];

  for (const file of files) {
    const cleanPath = normalizeArchivePath(file.path);
    if (cleanPath.length === 0) continue;

    const { name, prefix } = splitUstarPath(cleanPath);
    const header = new Uint8Array(512);

    writeAscii(header, 0, name, 100);
    writeOctal(header, 100, file.mode ?? 0o644, 8);
    writeOctal(header, 108, 0, 8);
    writeOctal(header, 116, 0, 8);
    writeOctal(header, 124, file.content.byteLength, 12);
    writeOctal(header, 136, file.mtime ?? defaultMtime, 12);

    // Fill checksum field with spaces before computing checksum
    for (let i = 148; i < 156; i++) {
      header[i] = 0x20;
    }

    // Typeflag '0' = regular file
    header[156] = 0x30;

    // USTAR indicator & version
    writeAscii(header, 257, "ustar\0", 6);
    writeAscii(header, 263, "00", 2);

    if (prefix.length > 0) {
      writeAscii(header, 345, prefix, 155);
    }

    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += header[i]!;
    }
    const chksumStr = checksum.toString(8).padStart(6, "0");
    writeAscii(header, 148, chksumStr, 6);
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    if (file.content.byteLength > 0) {
      chunks.push(file.content);
      const remainder = file.content.byteLength % 512;
      if (remainder !== 0) {
        chunks.push(new Uint8Array(512 - remainder));
      }
    }
  }

  // Two 512-byte zero blocks mark end of archive
  chunks.push(new Uint8Array(1024));
  return concatBytes(chunks);
};

export const createTarGzArchive = (
  files: ReadonlyArray<ArchiveFileEntry>,
): Effect.Effect<Uint8Array, ForgeStorageError> =>
  Effect.flatMap(nowUnixSeconds, (defaultMtime) =>
    Effect.tryPromise({
      try: async () => {
        const tarBytes = createTarArchive(files, defaultMtime);
        const ownedTar = new Uint8Array(tarBytes.byteLength);
        ownedTar.set(tarBytes);

        const cs = new CompressionStream("gzip");
        const writer = cs.writable.getWriter();
        const writePromise = writer.write(ownedTar).then(() => writer.close());

        const reader = cs.readable.getReader();
        const outChunks: Array<Uint8Array> = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) outChunks.push(value);
        }
        await writePromise;
        return concatBytes(outChunks);
      },
      catch: (cause) =>
        new ForgeStorageError({
          message: "Failed to create tar.gz archive",
          cause,
        }),
    }),
  );

// IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const toDosDateTime = (
  mtimeSeconds: number,
): { readonly dosTime: number; readonly dosDate: number } => {
  const date = new Date(mtimeSeconds * 1000);
  const year = Math.max(1980, date.getUTCFullYear()) - 1980;
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = (year << 9) | (month << 5) | day;
  return { dosTime, dosDate };
};

export const createZipArchive = (
  files: ReadonlyArray<ArchiveFileEntry>,
  defaultMtime = 0,
): Uint8Array => {
  const localChunks: Array<Uint8Array> = [];
  const centralChunks: Array<Uint8Array> = [];
  let localOffset = 0;
  let entryCount = 0;

  for (const file of files) {
    const cleanPath = normalizeArchivePath(file.path);
    if (cleanPath.length === 0) continue;

    const nameBytes = textEncoder.encode(cleanPath);
    const size = file.content.byteLength;
    const checksum = crc32(file.content);
    const { dosTime, dosDate } = toDosDateTime(file.mtime ?? defaultMtime);

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const ldv = new DataView(localHeader.buffer);
    ldv.setUint32(0, 0x04034b50, true); // Local file header signature
    ldv.setUint16(4, 20, true); // Version needed to extract (2.0)
    ldv.setUint16(6, 0x0800, true); // General purpose bit flag (UTF-8)
    ldv.setUint16(8, 0, true); // Compression method (0 = STORE)
    ldv.setUint16(10, dosTime, true);
    ldv.setUint16(12, dosDate, true);
    ldv.setUint32(14, checksum, true);
    ldv.setUint32(18, size, true); // Compressed size
    ldv.setUint32(22, size, true); // Uncompressed size
    ldv.setUint16(26, nameBytes.byteLength, true);
    ldv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cdv = new DataView(centralHeader.buffer);
    cdv.setUint32(0, 0x02014b50, true); // Central file header signature
    cdv.setUint16(4, 0x0314, true); // Version made by (Unix, 2.0)
    cdv.setUint16(6, 20, true); // Version needed to extract
    cdv.setUint16(8, 0x0800, true); // UTF-8 flag
    cdv.setUint16(10, 0, true); // Compression method (STORE)
    cdv.setUint16(12, dosTime, true);
    cdv.setUint16(14, dosDate, true);
    cdv.setUint32(16, checksum, true);
    cdv.setUint32(20, size, true);
    cdv.setUint32(24, size, true);
    cdv.setUint16(28, nameBytes.byteLength, true);
    cdv.setUint16(30, 0, true); // Extra field length
    cdv.setUint16(32, 0, true); // File comment length
    cdv.setUint16(34, 0, true); // Disk number start
    cdv.setUint16(36, 0, true); // Internal file attributes
    const unixMode = ((file.mode ?? 0o644) | 0o100000) << 16;
    cdv.setUint32(38, unixMode >>> 0, true); // External file attributes
    cdv.setUint32(42, localOffset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    localChunks.push(localHeader, file.content);
    centralChunks.push(centralHeader);
    localOffset += localHeader.byteLength + size;
    entryCount += 1;
  }

  const centralDirBytes = concatBytes(centralChunks);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true); // End of central directory signature
  edv.setUint16(4, 0, true); // Number of this disk
  edv.setUint16(6, 0, true); // Disk where central directory starts
  edv.setUint16(8, entryCount, true); // Entries on this disk
  edv.setUint16(10, entryCount, true); // Total entries
  edv.setUint32(12, centralDirBytes.byteLength, true); // Size of central directory
  edv.setUint32(16, localOffset, true); // Offset of central directory
  edv.setUint16(20, 0, true); // Comment length

  return concatBytes([...localChunks, centralDirBytes, eocd]);
};
