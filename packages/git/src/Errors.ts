import { Data } from "effect";

export class GitObjectNotFoundError extends Data.TaggedError("GitObjectNotFoundError")<{
  readonly repoId: string;
  readonly oid: string;
}> {}

export class GitRefNotFoundError extends Data.TaggedError("GitRefNotFoundError")<{
  readonly repoId: string;
  readonly ref: string;
}> {}

export class GitRefConflictError extends Data.TaggedError("GitRefConflictError")<{
  readonly repoId: string;
  readonly ref: string;
  readonly expected: string;
  readonly actual: string;
}> {}

export class GitCorruptObjectError extends Data.TaggedError("GitCorruptObjectError")<{
  readonly message: string;
  readonly oid?: string | undefined;
  readonly cause?: unknown;
}> {}

export class GitPackError extends Data.TaggedError("GitPackError")<{
  readonly message: string;
  readonly offset?: number | undefined;
  readonly cause?: unknown;
}> {}

export class GitProtocolError extends Data.TaggedError("GitProtocolError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class GitStorageError extends Data.TaggedError("GitStorageError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type GitError =
  | GitObjectNotFoundError
  | GitRefNotFoundError
  | GitRefConflictError
  | GitCorruptObjectError
  | GitPackError
  | GitProtocolError
  | GitStorageError;
