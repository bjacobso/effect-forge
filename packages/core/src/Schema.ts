import { Schema } from "effect";

export const UserSchema = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  isAdmin: Schema.Boolean,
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
  createdAt: Schema.String,
});
export type AccessTokenRecord = typeof AccessTokenRecordSchema.Type;

export const WebhookSchema = Schema.Struct({
  id: Schema.String,
  repoId: Schema.String,
  url: Schema.String,
  events: Schema.Array(Schema.String),
  active: Schema.Boolean,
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
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type BranchProtectionRule = typeof BranchProtectionRuleSchema.Type;
