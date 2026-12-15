import { Data, Schema } from "effect";

export const ARCHIL_REGIONS = {
  "aws-us-east-1": "https://control.green.us-east-1.aws.prod.archil.com",
  "aws-us-west-2": "https://control.green.us-west-2.aws.prod.archil.com",
  "aws-eu-west-1": "https://control.green.eu-west-1.aws.prod.archil.com",
  "gcp-us-central1": "https://control.blue.us-central1.gcp.prod.archil.com",
} as const;

export type ArchilRegion = keyof typeof ARCHIL_REGIONS;

export const DEFAULT_ARCHIL_REGION: ArchilRegion = "aws-us-east-1";

export const resolveArchilBaseUrl = (region: string): string | undefined =>
  ARCHIL_REGIONS[region as ArchilRegion];

/**
 * Derive the S3-compatible object gateway URL from a control-plane base URL
 * by replacing a leading `control.` hostname prefix with `s3.`.
 */
export const deriveArchilS3BaseUrl = (controlBaseUrl: string): string => {
  const parsed = new URL(controlBaseUrl);
  parsed.hostname = parsed.hostname.replace(/^control\./, "s3.");
  return parsed.toString().replace(/\/+$/, "");
};

export class ArchilError extends Data.TaggedError("ArchilError")<{
  readonly message: string;
  readonly operation: string;
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly diskId?: string | undefined;
  readonly cause?: unknown;
}> {}

export const ArchilDiskSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  region: Schema.String,
  status: Schema.String,
  createdAt: Schema.optional(Schema.String),
  parentDiskId: Schema.optional(Schema.String),
  branchName: Schema.optional(Schema.String),
});
export type ArchilDisk = Schema.Schema.Type<typeof ArchilDiskSchema>;

export interface ArchilCreateDiskOptions {
  readonly name: string;
  readonly region?: string | undefined;
}

export const ArchilForkOptionsSchema = Schema.Struct({
  name: Schema.String,
  fromCheckpoint: Schema.optional(Schema.String),
  fromBranch: Schema.optional(Schema.String),
  idempotencyKey: Schema.optional(Schema.String),
});
export type ArchilForkOptions = Schema.Schema.Type<typeof ArchilForkOptionsSchema>;

export const ArchilExecOptionsSchema = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  baseImage: Schema.optional(Schema.String),
  imageId: Schema.optional(Schema.String),
  vcpuCount: Schema.optional(Schema.Number),
  memSizeMib: Schema.optional(Schema.Number),
});
export type ArchilExecOptions = Schema.Schema.Type<typeof ArchilExecOptionsSchema>;

export const ArchilExecResultSchema = Schema.Struct({
  stdout: Schema.String,
  stderr: Schema.String,
  exitCode: Schema.Number,
  durationMs: Schema.optional(Schema.Number),
});
export type ArchilExecResult = Schema.Schema.Type<typeof ArchilExecResultSchema>;

export const ArchilFileEntrySchema = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  etag: Schema.optional(Schema.String),
  lastModified: Schema.optional(Schema.String),
});
export type ArchilFileEntry = Schema.Schema.Type<typeof ArchilFileEntrySchema>;

export interface ArchilWriteFileOptions {
  readonly contentType?: string | undefined;
}

export interface ArchilClientConfig {
  readonly apiKey: string;
  readonly region?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly s3BaseUrl?: string | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
}
