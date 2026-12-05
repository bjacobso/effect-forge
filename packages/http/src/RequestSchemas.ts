import { ForgeValidationError } from "@effect-forge/core";
import { Effect, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";

export const decodeJsonBody = <S extends Schema.Top & { readonly DecodingServices: never }>(
  req: HttpServerRequest.HttpServerRequest,
  schema: S,
): Effect.Effect<S["Type"], ForgeValidationError> =>
  req.json.pipe(
    Effect.mapError(() => new ForgeValidationError({ message: "Invalid JSON request body" })),
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(schema)(raw).pipe(
        Effect.mapError(
          (err) =>
            new ForgeValidationError({
              message: `Invalid request payload: ${err.message}`,
            }),
        ),
      ),
    ),
  );

export const decodeOptionalJsonBody = <S extends Schema.Top & { readonly DecodingServices: never }>(
  req: HttpServerRequest.HttpServerRequest,
  schema: S,
): Effect.Effect<S["Type"], ForgeValidationError> =>
  req.json.pipe(
    Effect.catch(() => Effect.succeed({})),
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(schema)(raw).pipe(
        Effect.mapError(
          (err) =>
            new ForgeValidationError({
              message: `Invalid request payload: ${err.message}`,
            }),
        ),
      ),
    ),
  );

const PermissionLevelBodySchema = Schema.Literals(["read", "write", "admin"]);
const AuditActorTypeBodySchema = Schema.Literals(["human", "agent", "system"]);
const CommitStatusStateBodySchema = Schema.Literals(["pending", "success", "failure", "error"]);
const IssueStateBodySchema = Schema.Literals(["open", "closed"]);
const PullRequestReviewStateBodySchema = Schema.Literals([
  "approved",
  "changes_requested",
  "commented",
]);
const MergeStrategyBodySchema = Schema.Literals(["merge", "squash", "rebase"]);

export const CreateUserBodySchema = Schema.Struct({
  username: Schema.String,
  email: Schema.String,
  displayName: Schema.optional(Schema.String),
  isAdmin: Schema.optional(Schema.Boolean),
});

export const CreateTokenBodySchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  scopes: Schema.optional(Schema.Array(Schema.String)),
});

export const CreateOrgBodySchema = Schema.Struct({
  name: Schema.String,
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
});

export const CreateTeamBodySchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  permission: Schema.optional(PermissionLevelBodySchema),
});

export const ProvisionRepoBodySchema = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  defaultBranch: Schema.optional(Schema.String),
  isPrivate: Schema.optional(Schema.Boolean),
  files: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  author: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      email: Schema.String,
      timestamp: Schema.optional(Schema.Number),
      timezone: Schema.optional(Schema.String),
    }),
  ),
  commitMessage: Schema.optional(Schema.String),
});

export const CreateRepoBodySchema = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  defaultBranch: Schema.optional(Schema.String),
  isPrivate: Schema.optional(Schema.Boolean),
  autoInit: Schema.optional(Schema.Boolean),
});

export const SetCommitStatusBodySchema = Schema.Struct({
  context: Schema.String,
  state: CommitStatusStateBodySchema,
  description: Schema.optional(Schema.String),
  targetUrl: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SetBranchProtectionBodySchema = Schema.Struct({
  branchPattern: Schema.String,
  requireApprovals: Schema.optional(Schema.Number),
  allowForcePush: Schema.optional(Schema.Boolean),
});

export const AddCollaboratorBodySchema = Schema.Struct({
  permission: Schema.optional(PermissionLevelBodySchema),
});

export const CreateReleaseBodySchema = Schema.Struct({
  tagName: Schema.String,
  title: Schema.String,
  body: Schema.optional(Schema.String),
  draft: Schema.optional(Schema.Boolean),
  prerelease: Schema.optional(Schema.Boolean),
  authorUsername: Schema.String,
});

export const UploadReleaseAssetJsonBodySchema = Schema.Struct({
  name: Schema.String,
  contentType: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
});

export const SetSecretBodySchema = Schema.Struct({
  value: Schema.String,
  environment: Schema.optional(Schema.NullOr(Schema.String)),
  actor: Schema.optional(Schema.String),
  actorType: Schema.optional(AuditActorTypeBodySchema),
});

export const UpsertEnvironmentBodySchema = Schema.Struct({
  requireApproval: Schema.optional(Schema.Boolean),
  reviewers: Schema.optional(Schema.Array(Schema.String)),
});

export const CreateDeploymentBodySchema = Schema.Struct({
  environment: Schema.String,
  ref: Schema.optional(Schema.String),
  commitOid: Schema.optional(Schema.String),
  requestedBy: Schema.optional(Schema.String),
  actorType: Schema.optional(AuditActorTypeBodySchema),
  summary: Schema.optional(Schema.String),
});

export const ApproveDeploymentBodySchema = Schema.Struct({
  approver: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
});

export const RollbackDeploymentBodySchema = Schema.Struct({
  actor: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
});

export const CreateIssueBodySchema = Schema.Struct({
  title: Schema.String,
  body: Schema.optional(Schema.String),
  authorUsername: Schema.String,
  labels: Schema.optional(Schema.Array(Schema.String)),
});

export const UpdateIssueBodySchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  body: Schema.optional(Schema.String),
  state: Schema.optional(IssueStateBodySchema),
  labels: Schema.optional(Schema.Array(Schema.String)),
});

export const AddCommentBodySchema = Schema.Struct({
  authorUsername: Schema.String,
  body: Schema.String,
});

export const CreatePullRequestBodySchema = Schema.Struct({
  title: Schema.String,
  body: Schema.optional(Schema.String),
  authorUsername: Schema.String,
  headRef: Schema.String,
  baseRef: Schema.optional(Schema.String),
});

export const AddPullRequestReviewBodySchema = Schema.Struct({
  authorUsername: Schema.String,
  state: PullRequestReviewStateBodySchema,
  body: Schema.optional(Schema.String),
});

export const MergePullRequestBodySchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  strategy: Schema.optional(MergeStrategyBodySchema),
});

export const LfsBatchBodySchema = Schema.Struct({
  operation: Schema.Literals(["download", "upload"]),
  objects: Schema.optional(
    Schema.Array(
      Schema.Struct({
        oid: Schema.String,
        size: Schema.Number,
      }),
    ),
  ),
});
