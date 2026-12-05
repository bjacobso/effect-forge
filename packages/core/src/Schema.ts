import { Schema } from "effect";

export const UserSchema = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  isAdmin: Schema.Boolean,
  passwordHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  visibility: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type User = typeof UserSchema.Type;

export const RepositorySchema = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  description: Schema.String,
  defaultBranch: Schema.String,
  isPrivate: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type Repository = typeof RepositorySchema.Type;

export const IssueStateSchema = Schema.Literals(["open", "closed"]);
export type IssueState = typeof IssueStateSchema.Type;

export const IssueSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: IssueStateSchema,
  authorUsername: Schema.String,
  labels: Schema.Array(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type Issue = typeof IssueSchema.Type;

export const PullRequestStateSchema = Schema.Literals(["open", "closed", "merged"]);
export type PullRequestState = typeof PullRequestStateSchema.Type;

export const PullRequestSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: PullRequestStateSchema,
  authorUsername: Schema.String,
  headRef: Schema.String,
  baseRef: Schema.String,
  mergeCommitOid: Schema.NullOr(Schema.String),
  mergedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PullRequest = typeof PullRequestSchema.Type;

export const CommentSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  targetType: Schema.Literals(["issue", "pull"]),
  targetNumber: Schema.Number,
  authorUsername: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
});
export type Comment = typeof CommentSchema.Type;

export const AccessTokenRecordSchema = Schema.Struct({
  id: Schema.String,
  userId: Schema.String,
  name: Schema.String,
  tokenHash: Schema.String,
  scopes: Schema.Array(Schema.String),
  isService: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.String,
});
export type AccessTokenRecord = typeof AccessTokenRecordSchema.Type;

export const WebhookSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  url: Schema.String,
  events: Schema.Array(Schema.String),
  active: Schema.Boolean,
  secret: Schema.optionalKey(Schema.NullOr(Schema.String)),
  isSystem: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.String,
});
export type Webhook = typeof WebhookSchema.Type;

export const PullRequestReviewStateSchema = Schema.Literals([
  "approved",
  "changes_requested",
  "commented",
]);
export type PullRequestReviewState = typeof PullRequestReviewStateSchema.Type;

export const PullRequestReviewSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  pullNumber: Schema.Number,
  authorUsername: Schema.String,
  state: PullRequestReviewStateSchema,
  body: Schema.String,
  commitOid: Schema.optionalKey(Schema.NullOr(Schema.String)),
  official: Schema.optionalKey(Schema.Boolean),
  dismissed: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.String,
});
export type PullRequestReview = typeof PullRequestReviewSchema.Type;

export const MergeStrategySchema = Schema.Literals(["merge", "squash", "rebase"]);
export type MergeStrategy = typeof MergeStrategySchema.Type;

export const BranchProtectionRuleSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  branchPattern: Schema.String,
  requireApprovals: Schema.Number,
  allowForcePush: Schema.Boolean,
  enablePush: Schema.optionalKey(Schema.Boolean),
  enableStatusCheck: Schema.optionalKey(Schema.Boolean),
  statusCheckContexts: Schema.optionalKey(Schema.Array(Schema.String)),
  blockOnRejectedReviews: Schema.optionalKey(Schema.Boolean),
  dismissStaleApprovals: Schema.optionalKey(Schema.Boolean),
  enableMergeWhitelist: Schema.optionalKey(Schema.Boolean),
  mergeWhitelistUsernames: Schema.optionalKey(Schema.Array(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type BranchProtectionRule = typeof BranchProtectionRuleSchema.Type;

export const PermissionLevelSchema = Schema.Literals(["read", "write", "admin"]);
export type PermissionLevel = typeof PermissionLevelSchema.Type;

export const OrganizationSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  displayName: Schema.String,
  description: Schema.String,
  createdAt: Schema.String,
});
export type Organization = typeof OrganizationSchema.Type;

export const TeamSchema = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  name: Schema.String,
  description: Schema.String,
  permission: PermissionLevelSchema,
  members: Schema.Array(Schema.String),
  createdAt: Schema.String,
});
export type Team = typeof TeamSchema.Type;

export const RepoCollaboratorSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  username: Schema.String,
  permission: PermissionLevelSchema,
  createdAt: Schema.String,
});
export type RepoCollaborator = typeof RepoCollaboratorSchema.Type;

export const ReleaseAssetSchema = Schema.Struct({
  id: Schema.String,
  releaseId: Schema.String,
  name: Schema.String,
  contentType: Schema.String,
  size: Schema.Number,
  blobKey: Schema.String,
  createdAt: Schema.String,
});
export type ReleaseAsset = typeof ReleaseAssetSchema.Type;

export const ReleaseSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  tagName: Schema.String,
  title: Schema.String,
  body: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  authorUsername: Schema.String,
  assets: Schema.Array(ReleaseAssetSchema),
  createdAt: Schema.String,
});
export type Release = typeof ReleaseSchema.Type;

export const CommitStatusStateSchema = Schema.Literals(["pending", "success", "failure", "error"]);
export type CommitStatusState = typeof CommitStatusStateSchema.Type;

export const CommitStatusSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  commitOid: Schema.String,
  context: Schema.String,
  state: CommitStatusStateSchema,
  description: Schema.String,
  targetUrl: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type CommitStatus = typeof CommitStatusSchema.Type;

export const SecretMetadataSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  name: Schema.String,
  environment: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type SecretMetadata = typeof SecretMetadataSchema.Type;

export const EnvironmentSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  name: Schema.String,
  requireApproval: Schema.Boolean,
  reviewers: Schema.Array(Schema.String),
  createdAt: Schema.String,
});
export type Environment = typeof EnvironmentSchema.Type;

export const DeploymentStatusSchema = Schema.Literals([
  "pending_approval",
  "running",
  "success",
  "failure",
  "rolled_back",
]);
export type DeploymentStatus = typeof DeploymentStatusSchema.Type;

export const DeploymentSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  environment: Schema.String,
  commitOid: Schema.String,
  ref: Schema.String,
  status: DeploymentStatusSchema,
  requestedBy: Schema.String,
  approvedBy: Schema.NullOr(Schema.String),
  summary: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type Deployment = typeof DeploymentSchema.Type;

export const AuditActorTypeSchema = Schema.Literals(["human", "agent", "system"]);
export type AuditActorType = typeof AuditActorTypeSchema.Type;

export const AuditLogEntrySchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  actor: Schema.String,
  actorType: AuditActorTypeSchema,
  action: Schema.String,
  target: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Schema.String,
});
export type AuditLogEntry = typeof AuditLogEntrySchema.Type;
