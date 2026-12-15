import { Context, Effect, Layer, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  type ArchilClientConfig,
  type ArchilCreateDiskOptions,
  type ArchilDisk,
  ArchilError,
  type ArchilExecOptions,
  type ArchilExecResult,
  type ArchilFileEntry,
  type ArchilForkOptions,
  type ArchilWriteFileOptions,
  DEFAULT_ARCHIL_REGION,
  deriveArchilS3BaseUrl,
  resolveArchilBaseUrl,
} from "./Schema.js";

export interface ArchilClientShape {
  /** Create a new Archil POSIX disk. */
  readonly createDisk: (options: ArchilCreateDiskOptions) => Effect.Effect<ArchilDisk, ArchilError>;

  /** Fetch metadata for an existing disk by ID. */
  readonly getDisk: (diskId: string) => Effect.Effect<ArchilDisk, ArchilError>;

  /** List disks in the account, optionally filtered by exact name. */
  readonly listDisks: (options?: {
    readonly name?: string | undefined;
    readonly limit?: number | undefined;
  }) => Effect.Effect<ReadonlyArray<ArchilDisk>, ArchilError>;

  /** Delete a disk by ID (idempotent: 404 succeeds). */
  readonly deleteDisk: (diskId: string) => Effect.Effect<void, ArchilError>;

  /**
   * Create an independent copy-on-write fork of `sourceDiskId`.
   * Writes on the returned forked disk never affect the source disk.
   */
  readonly fork: (
    sourceDiskId: string,
    options: ArchilForkOptions,
  ) => Effect.Effect<ArchilDisk, ArchilError>;

  /**
   * Run a shell command in an ephemeral microVM with `diskId` mounted at `/mnt/archil`.
   */
  readonly exec: (
    diskId: string,
    command: string,
    options?: ArchilExecOptions,
  ) => Effect.Effect<ArchilExecResult, ArchilError>;

  /**
   * Read a file from the disk as raw bytes (`Uint8Array`).
   * Returns `null` if the file does not exist (404 / NoSuchKey).
   */
  readonly readFile: (
    diskId: string,
    path: string,
  ) => Effect.Effect<Uint8Array | null, ArchilError>;

  /**
   * Read a file from the disk decoded as UTF-8 text.
   * Returns `null` if the file does not exist.
   */
  readonly readTextFile: (
    diskId: string,
    path: string,
  ) => Effect.Effect<string | null, ArchilError>;

  /**
   * Write a file (binary `Uint8Array` or UTF-8 `string`) to the disk.
   */
  readonly writeFile: (
    diskId: string,
    path: string,
    content: Uint8Array | string,
    options?: ArchilWriteFileOptions,
  ) => Effect.Effect<void, ArchilError>;

  /**
   * List files on the disk, optionally filtered by key prefix.
   */
  readonly listFiles: (
    diskId: string,
    prefix?: string,
  ) => Effect.Effect<ReadonlyArray<ArchilFileEntry>, ArchilError>;

  /**
   * Delete a file from the disk (idempotent: missing file succeeds).
   */
  readonly deleteFile: (diskId: string, path: string) => Effect.Effect<void, ArchilError>;
}

export class ArchilClient extends Context.Service<ArchilClient, ArchilClientShape>()(
  "@effect-forge/archil/ArchilClient",
) {}

// ---------------------------------------------------------------------------
// Internal helpers (100% Web-standard, Cloudflare Workers + Node safe)
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const normalizeObjectKey = (path: string): string => path.replace(/^\/+/, "");

const encodeObjectKey = (path: string): string =>
  normalizeObjectKey(path)
    .split("/")
    .filter((seg) => seg.length > 0)
    .map(encodeURIComponent)
    .join("/");

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const wrapExecCommand = (command: string, options?: ArchilExecOptions): string => {
  const parts: Array<string> = [];
  if (options?.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        parts.push(`export ${key}=${shellQuote(value)}`);
      }
    }
  }
  if (options?.cwd && options.cwd.length > 0) {
    const targetDir = options.cwd.startsWith("/")
      ? options.cwd
      : `/mnt/archil/${normalizeObjectKey(options.cwd)}`;
    parts.push(`cd ${shellQuote(targetDir)}`);
  }
  parts.push(command);
  return parts.join(" && ");
};

const decodeXmlEntities = (value: string): string =>
  value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const extractXmlTag = (xml: string, tag: string): string | undefined => {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match?.[1] !== undefined ? decodeXmlEntities(match[1]) : undefined;
};

interface ParsedListObjectsPage {
  readonly entries: ReadonlyArray<ArchilFileEntry>;
  readonly isTruncated: boolean;
  readonly nextContinuationToken?: string | undefined;
}

/** Parse S3 ListObjectsV2 XML returned by Archil's S3-compatible gateway. */
export const parseListObjectsV2Xml = (xml: string): ParsedListObjectsPage => {
  const entries: Array<ArchilFileEntry> = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null = contentsRegex.exec(xml);
  while (match !== null) {
    const block = match[1] ?? "";
    const key = extractXmlTag(block, "Key");
    if (key !== undefined) {
      const sizeStr = extractXmlTag(block, "Size");
      const etag = extractXmlTag(block, "ETag");
      const lastModified = extractXmlTag(block, "LastModified");
      entries.push({
        path: key,
        size: sizeStr !== undefined ? Number(sizeStr) || 0 : 0,
        ...(etag !== undefined ? { etag } : {}),
        ...(lastModified !== undefined ? { lastModified } : {}),
      });
    }
    match = contentsRegex.exec(xml);
  }
  const isTruncated = extractXmlTag(xml, "IsTruncated") === "true";
  const nextContinuationToken = extractXmlTag(xml, "NextContinuationToken");
  return {
    entries,
    isTruncated,
    ...(nextContinuationToken !== undefined ? { nextContinuationToken } : {}),
  };
};

interface RawDiskRecord {
  readonly id?: string | undefined;
  readonly diskId?: string | undefined;
  readonly name?: string | undefined;
  readonly region?: string | undefined;
  readonly status?: string | undefined;
  readonly createdAt?: string | undefined;
}

const toArchilDisk = (
  raw: RawDiskRecord,
  fallbackRegion: string,
  extra?: { readonly parentDiskId?: string | undefined; readonly branchName?: string | undefined },
): ArchilDisk => ({
  id: raw.id ?? raw.diskId ?? "",
  name: raw.name ?? "",
  region: raw.region ?? fallbackRegion,
  status: raw.status ?? "active",
  ...(raw.createdAt !== undefined ? { createdAt: raw.createdAt } : {}),
  ...(extra?.parentDiskId !== undefined ? { parentDiskId: extra.parentDiskId } : {}),
  ...(extra?.branchName !== undefined ? { branchName: extra.branchName } : {}),
});

/**
 * Create a live `ArchilClient` Layer backed by Archil's Control Plane REST API
 * and S3-compatible object gateway using `effect/http` `HttpClient`.
 *
 * 100% Cloudflare Workers + Node compatible (uses Web-standard APIs only).
 */
export const makeArchilClientLayer = (
  config: ArchilClientConfig,
): Layer.Layer<ArchilClient, ArchilError> =>
  Layer.effect(
    ArchilClient,
    Effect.gen(function* () {
      const region = config.region ?? DEFAULT_ARCHIL_REGION;
      const baseUrl = (config.baseUrl ?? resolveArchilBaseUrl(region) ?? "").replace(/\/+$/, "");
      if (baseUrl.length === 0) {
        return yield* Effect.fail(
          new ArchilError({
            operation: "configure",
            message: `Unknown Archil region "${region}" and no baseUrl override provided`,
          }),
        );
      }
      const s3BaseUrl = (config.s3BaseUrl ?? deriveArchilS3BaseUrl(baseUrl)).replace(/\/+$/, "");

      const maybeClient = yield* Effect.serviceOption(HttpClient.HttpClient);
      const getFetchClient = Effect.gen(function* () {
        return yield* HttpClient.HttpClient;
      }).pipe(Effect.provide(FetchHttpClient.layer));

      const httpClient =
        config.fetcher !== undefined
          ? yield* getFetchClient.pipe(Effect.provideService(FetchHttpClient.Fetch, config.fetcher))
          : Option.isSome(maybeClient)
            ? maybeClient.value
            : yield* getFetchClient;

      const authHeaders = {
        Authorization: `Bearer ${config.apiKey}`,
        "User-Agent": "effect-forge-archil/0.1.0",
      } as const;

      const controlJson = <T>(
        operation: string,
        req: HttpClientRequest.HttpClientRequest,
        diskId?: string,
      ): Effect.Effect<T, ArchilError> =>
        Effect.gen(function* () {
          const response = yield* httpClient
            .execute(req.pipe(HttpClientRequest.setHeaders(authHeaders)))
            .pipe(
              Effect.mapError(
                (err) =>
                  new ArchilError({
                    operation,
                    message: `Archil ${operation} transport error: ${String(err)}`,
                    ...(diskId !== undefined ? { diskId } : {}),
                    cause: err,
                  }),
              ),
            );

          if (response.status < 200 || response.status >= 300) {
            const bodyText = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
            return yield* Effect.fail(
              new ArchilError({
                operation,
                status: response.status,
                message: `Archil ${operation} failed with HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
                ...(diskId !== undefined ? { diskId } : {}),
              }),
            );
          }

          if (response.status === 204) {
            return undefined as T;
          }

          return yield* response.json.pipe(
            Effect.map((v) => v as T),
            Effect.mapError(
              (err) =>
                new ArchilError({
                  operation,
                  status: response.status,
                  message: `Archil ${operation} returned invalid JSON: ${String(err)}`,
                  ...(diskId !== undefined ? { diskId } : {}),
                  cause: err,
                }),
            ),
          );
        });

      const getDisk: ArchilClientShape["getDisk"] = (diskId) =>
        controlJson<{ readonly data?: RawDiskRecord } & RawDiskRecord>(
          "getDisk",
          HttpClientRequest.get(`${baseUrl}/api/disks/${encodeURIComponent(diskId)}`),
          diskId,
        ).pipe(Effect.map((res) => toArchilDisk(res.data ?? res, region)));

      const createDisk: ArchilClientShape["createDisk"] = (options) =>
        Effect.gen(function* () {
          const res = yield* controlJson<{ readonly data?: RawDiskRecord } & RawDiskRecord>(
            "createDisk",
            HttpClientRequest.post(`${baseUrl}/api/disks`).pipe(
              HttpClientRequest.setHeader("content-type", "application/json"),
              HttpClientRequest.bodyJsonUnsafe({ name: options.name }),
            ),
          );
          const payload = res.data ?? res;
          const diskId = payload.diskId ?? payload.id;
          if (!diskId) {
            return yield* Effect.fail(
              new ArchilError({
                operation: "createDisk",
                message: "Archil createDisk response did not include a diskId",
              }),
            );
          }
          if (payload.name && payload.status) {
            return toArchilDisk(payload, options.region ?? region);
          }
          return yield* getDisk(diskId);
        });

      const listDisks: ArchilClientShape["listDisks"] = (options) => {
        const params = new URLSearchParams();
        if (options?.name !== undefined) params.set("name", options.name);
        if (options?.limit !== undefined) params.set("limit", String(options.limit));
        const qs = params.toString();
        const url = `${baseUrl}/api/disks${qs ? `?${qs}` : ""}`;
        return controlJson<{ readonly data?: ReadonlyArray<RawDiskRecord> }>(
          "listDisks",
          HttpClientRequest.get(url),
        ).pipe(Effect.map((res) => (res.data ?? []).map((record) => toArchilDisk(record, region))));
      };

      const deleteDisk: ArchilClientShape["deleteDisk"] = (diskId) =>
        Effect.gen(function* () {
          const response = yield* httpClient
            .execute(
              HttpClientRequest.delete(`${baseUrl}/api/disks/${encodeURIComponent(diskId)}`).pipe(
                HttpClientRequest.setHeaders(authHeaders),
              ),
            )
            .pipe(
              Effect.mapError(
                (err) =>
                  new ArchilError({
                    operation: "deleteDisk",
                    diskId,
                    message: `Archil deleteDisk transport error: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );
          if (response.status === 404 || (response.status >= 200 && response.status < 300)) {
            return;
          }
          const bodyText = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
          return yield* Effect.fail(
            new ArchilError({
              operation: "deleteDisk",
              diskId,
              status: response.status,
              message: `Archil deleteDisk failed with HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
            }),
          );
        });

      const readFile: ArchilClientShape["readFile"] = (diskId, path) =>
        Effect.gen(function* () {
          const encodedKey = encodeObjectKey(path);
          const url = `${s3BaseUrl}/${encodeURIComponent(diskId)}/${encodedKey}`;
          const response = yield* httpClient
            .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(authHeaders)))
            .pipe(
              Effect.mapError(
                (err) =>
                  new ArchilError({
                    operation: "readFile",
                    diskId,
                    message: `Archil readFile(${path}) transport error: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );
          if (response.status === 404) {
            return null;
          }
          if (response.status < 200 || response.status >= 300) {
            const bodyText = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
            return yield* Effect.fail(
              new ArchilError({
                operation: "readFile",
                diskId,
                status: response.status,
                message: `Archil readFile(${path}) failed with HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
              }),
            );
          }
          const buf = yield* response.arrayBuffer.pipe(
            Effect.mapError(
              (err) =>
                new ArchilError({
                  operation: "readFile",
                  diskId,
                  message: `Archil readFile(${path}) body error: ${String(err)}`,
                  cause: err,
                }),
            ),
          );
          return new Uint8Array(buf);
        });

      const readTextFile: ArchilClientShape["readTextFile"] = (diskId, path) =>
        readFile(diskId, path).pipe(
          Effect.map((bytes) => (bytes === null ? null : textDecoder.decode(bytes))),
        );

      const writeFile: ArchilClientShape["writeFile"] = (diskId, path, content, options) =>
        Effect.gen(function* () {
          const encodedKey = encodeObjectKey(path);
          const url = `${s3BaseUrl}/${encodeURIComponent(diskId)}/${encodedKey}`;
          const bytes = typeof content === "string" ? textEncoder.encode(content) : content;
          const contentType =
            options?.contentType ??
            (typeof content === "string"
              ? "text/plain; charset=utf-8"
              : "application/octet-stream");
          const response = yield* httpClient
            .execute(
              HttpClientRequest.put(url).pipe(
                HttpClientRequest.setHeaders(authHeaders),
                HttpClientRequest.bodyUint8Array(bytes, contentType),
              ),
            )
            .pipe(
              Effect.mapError(
                (err) =>
                  new ArchilError({
                    operation: "writeFile",
                    diskId,
                    message: `Archil writeFile(${path}) transport error: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );
          if (response.status < 200 || response.status >= 300) {
            const bodyText = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
            return yield* Effect.fail(
              new ArchilError({
                operation: "writeFile",
                diskId,
                status: response.status,
                message: `Archil writeFile(${path}) failed with HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
              }),
            );
          }
        });

      const listFiles: ArchilClientShape["listFiles"] = (diskId, prefix) =>
        Effect.gen(function* () {
          const results: Array<ArchilFileEntry> = [];
          const seenTokens = new Set<string>();
          let continuationToken: string | undefined;

          for (;;) {
            const params = new URLSearchParams({ "list-type": "2" });
            if (prefix !== undefined && prefix.length > 0) {
              params.set("prefix", normalizeObjectKey(prefix));
            }
            if (continuationToken !== undefined) {
              params.set("continuation-token", continuationToken);
            }
            const url = `${s3BaseUrl}/${encodeURIComponent(diskId)}?${params.toString()}`;
            const response = yield* httpClient
              .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(authHeaders)))
              .pipe(
                Effect.mapError(
                  (err) =>
                    new ArchilError({
                      operation: "listFiles",
                      diskId,
                      message: `Archil listFiles transport error: ${String(err)}`,
                      cause: err,
                    }),
                ),
              );
            if (response.status < 200 || response.status >= 300) {
              const bodyText = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
              return yield* Effect.fail(
                new ArchilError({
                  operation: "listFiles",
                  diskId,
                  status: response.status,
                  message: `Archil listFiles failed with HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
                }),
              );
            }
            const xml = yield* response.text.pipe(
              Effect.mapError(
                (err) =>
                  new ArchilError({
                    operation: "listFiles",
                    diskId,
                    message: `Archil listFiles response text error: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );
            const page = parseListObjectsV2Xml(xml);
            results.push(...page.entries);
            const nextToken = page.isTruncated ? page.nextContinuationToken : undefined;
            if (!nextToken || seenTokens.has(nextToken)) {
              break;
            }
            seenTokens.add(nextToken);
            continuationToken = nextToken;
          }

          return results;
        });

      const deleteFile: ArchilClientShape["deleteFile"] = (diskId, path) =>
        Effect.gen(function* () {
          const encodedKey = encodeObjectKey(path);
          const url = `${s3BaseUrl}/${encodeURIComponent(diskId)}/${encodedKey}`;
          const response = yield* httpClient
            .execute(HttpClientRequest.delete(url).pipe(HttpClientRequest.setHeaders(authHeaders)))
            .pipe(
              Effect.mapError(
                (err) =>
                  new ArchilError({
                    operation: "deleteFile",
                    diskId,
                    message: `Archil deleteFile(${path}) transport error: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );
          if (response.status === 404 || (response.status >= 200 && response.status < 300)) {
            return;
          }
          const bodyText = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
          return yield* Effect.fail(
            new ArchilError({
              operation: "deleteFile",
              diskId,
              status: response.status,
              message: `Archil deleteFile(${path}) failed with HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
            }),
          );
        });

      const fork: ArchilClientShape["fork"] = (sourceDiskId, options) =>
        Effect.gen(function* () {
          if (options.fromCheckpoint !== undefined) {
            const idempotencyKey = options.idempotencyKey ?? globalThis.crypto.randomUUID();
            const res = yield* controlJson<
              {
                readonly data?: {
                  readonly id?: string | undefined;
                  readonly diskId?: string | undefined;
                  readonly branch_name?: string | undefined;
                  readonly name?: string | undefined;
                  readonly status?: string | undefined;
                  readonly createdAt?: string | undefined;
                };
              } & RawDiskRecord
            >(
              "fork",
              HttpClientRequest.post(
                `${baseUrl}/api/disks/${encodeURIComponent(sourceDiskId)}/branches`,
              ).pipe(
                HttpClientRequest.setHeader("content-type", "application/json"),
                HttpClientRequest.setHeader("Idempotency-Key", idempotencyKey),
                HttpClientRequest.bodyJsonUnsafe({
                  branch_name: options.name,
                  from_checkpoint_name: options.fromCheckpoint,
                  ...(options.fromBranch !== undefined ? { from_branch: options.fromBranch } : {}),
                }),
              ),
              sourceDiskId,
            );
            const payload = res.data ?? res;
            return toArchilDisk(
              {
                id: payload.diskId ?? payload.id ?? sourceDiskId,
                name: payload.name ?? options.name,
                region,
                status: payload.status ?? "active",
                ...(payload.createdAt !== undefined ? { createdAt: payload.createdAt } : {}),
              },
              region,
              { parentDiskId: sourceDiskId, branchName: options.name },
            );
          }

          // Without a pre-existing checkpoint, create a fresh isolated disk and hydrate it
          // from the source disk's objects so callers always get an independent writable fork.
          const forkedDisk = yield* createDisk({ name: options.name, region });
          const entries = yield* listFiles(sourceDiskId);
          for (const entry of entries) {
            const bytes = yield* readFile(sourceDiskId, entry.path);
            if (bytes !== null) {
              yield* writeFile(forkedDisk.id, entry.path, bytes);
            }
          }
          return {
            ...forkedDisk,
            parentDiskId: sourceDiskId,
            branchName: options.name,
          };
        });

      const exec: ArchilClientShape["exec"] = (diskId, command, options) =>
        Effect.gen(function* () {
          const wrappedCommand = wrapExecCommand(command, options);
          const body: Record<string, unknown> = { command: wrappedCommand };
          if (options?.baseImage !== undefined) body["baseImage"] = options.baseImage;
          if (options?.imageId !== undefined) body["imageId"] = options.imageId;
          if (options?.vcpuCount !== undefined) body["vcpuCount"] = options.vcpuCount;
          if (options?.memSizeMib !== undefined) body["memSizeMib"] = options.memSizeMib;

          const res = yield* controlJson<{
            readonly data?: {
              readonly stdout?: string | undefined;
              readonly stderr?: string | undefined;
              readonly exitCode?: number | undefined;
              readonly durationMs?: number | undefined;
            };
            readonly stdout?: string | undefined;
            readonly stderr?: string | undefined;
            readonly exitCode?: number | undefined;
            readonly durationMs?: number | undefined;
          }>(
            "exec",
            HttpClientRequest.post(`${baseUrl}/api/disks/${encodeURIComponent(diskId)}/exec`).pipe(
              HttpClientRequest.setHeader("content-type", "application/json"),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
            diskId,
          );
          const payload = res.data ?? res;
          return {
            stdout: payload.stdout ?? "",
            stderr: payload.stderr ?? "",
            exitCode: payload.exitCode ?? 0,
            ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
          };
        });

      return {
        createDisk,
        getDisk,
        listDisks,
        deleteDisk,
        fork,
        exec,
        readFile,
        readTextFile,
        writeFile,
        listFiles,
        deleteFile,
      } satisfies ArchilClientShape;
    }),
  );
