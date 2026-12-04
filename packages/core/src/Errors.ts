import type { GitError } from "@effect-forge/git";
import { Data } from "effect";

export class ForgeNotFoundError extends Data.TaggedError("ForgeNotFoundError")<{
  readonly entity: string;
  readonly key: string;
}> {}

export class ForgeConflictError extends Data.TaggedError("ForgeConflictError")<{
  readonly entity: string;
  readonly message: string;
}> {}

export class ForgeUnauthorizedError extends Data.TaggedError("ForgeUnauthorizedError")<{
  readonly message: string;
}> {}

export class ForgeForbiddenError extends Data.TaggedError("ForgeForbiddenError")<{
  readonly message: string;
}> {}

export class ForgeValidationError extends Data.TaggedError("ForgeValidationError")<{
  readonly message: string;
}> {}

export class ForgeStorageError extends Data.TaggedError("ForgeStorageError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type ForgeError =
  | ForgeNotFoundError
  | ForgeConflictError
  | ForgeUnauthorizedError
  | ForgeForbiddenError
  | ForgeValidationError
  | ForgeStorageError
  | GitError;
