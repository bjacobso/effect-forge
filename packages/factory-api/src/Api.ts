import {
  AgentEventSchema,
  AgentRunnerDescriptorSchema,
  AgentSessionSchema,
} from "@effect-forge/agents";
import {
  CheckSchema,
  FactoryReviewSchema,
  FactoryRoleSchema,
  GateSchema,
  MergePolicySchema,
} from "@effect-forge/core";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

export const FactoryBadRequestError = Schema.TaggedStruct("FactoryBadRequestError", {
  message: Schema.String,
}).pipe(HttpApiSchema.status(400));

export const FactoryUnauthorizedError = Schema.TaggedStruct("FactoryUnauthorizedError", {
  message: Schema.String,
}).pipe(HttpApiSchema.status(401));

export const FactoryForbiddenError = Schema.TaggedStruct("FactoryForbiddenError", {
  message: Schema.String,
}).pipe(HttpApiSchema.status(403));

export const FactoryNotFoundError = Schema.TaggedStruct("FactoryNotFoundError", {
  message: Schema.String,
}).pipe(HttpApiSchema.status(404));

export const FactoryConflictError = Schema.TaggedStruct("FactoryConflictError", {
  message: Schema.String,
  gate: Schema.optional(GateSchema),
}).pipe(HttpApiSchema.status(409));

export const FactoryInternalError = Schema.TaggedStruct("FactoryInternalError", {
  message: Schema.String,
}).pipe(HttpApiSchema.status(500));

export type FactoryApiError =
  | typeof FactoryBadRequestError.Type
  | typeof FactoryUnauthorizedError.Type
  | typeof FactoryForbiddenError.Type
  | typeof FactoryNotFoundError.Type
  | typeof FactoryConflictError.Type
  | typeof FactoryInternalError.Type;

export const CommonFactoryErrors = [
  FactoryBadRequestError,
  FactoryUnauthorizedError,
  FactoryForbiddenError,
  FactoryNotFoundError,
  FactoryConflictError,
  FactoryInternalError,
] as const;

export const FactoryRepoSchema = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  description: Schema.String,
  defaultBranch: Schema.String,
  isPrivate: Schema.Boolean,
  createdAt: Schema.String,
});
export type FactoryRepo = typeof FactoryRepoSchema.Type;

export const InitialCommitSchema = Schema.Struct({
  message: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
});

export const CreateRepoPayloadSchema = Schema.Struct({
  owner: Schema.optional(Schema.String),
  name: Schema.String,
  description: Schema.optional(Schema.String),
  private: Schema.optional(Schema.Boolean),
  defaultBranch: Schema.optional(Schema.String),
  initialCommit: Schema.optional(InitialCommitSchema),
  roles: Schema.optional(Schema.Record(Schema.String, FactoryRoleSchema)),
  policy: Schema.optional(MergePolicySchema),
});
export type CreateRepoPayload = typeof CreateRepoPayloadSchema.Type;

export const CreateRepoResponseSchema = Schema.Struct({
  repo: FactoryRepoSchema,
  commitOid: Schema.NullOr(Schema.String),
}).pipe(HttpApiSchema.status(201));
export type CreateRepoResponse = typeof CreateRepoResponseSchema.Type;

export const SetRolePayloadSchema = Schema.Struct({
  role: FactoryRoleSchema,
});

export const SetRoleResponseSchema = Schema.Struct({
  owner: Schema.String,
  repo: Schema.String,
  login: Schema.String,
  role: FactoryRoleSchema,
});

export const BranchCommitAuthorSchema = Schema.Struct({
  name: Schema.String,
  email: Schema.String,
  timestamp: Schema.Number,
  timezone: Schema.String,
});

export const BranchCommitSchema = Schema.Struct({
  oid: Schema.String,
  message: Schema.String,
  author: BranchCommitAuthorSchema,
  parents: Schema.Array(Schema.String),
});
export type BranchCommit = typeof BranchCommitSchema.Type;

export const BranchViewSchema = Schema.Struct({
  branch: Schema.String,
  sha: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
  commits: Schema.Array(BranchCommitSchema),
});
export type BranchView = typeof BranchViewSchema.Type;

export const FilesViewSchema = Schema.Struct({
  sha: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
});
export type FilesView = typeof FilesViewSchema.Type;

export const ChangeStatsSchema = Schema.Struct({
  additions: Schema.Number,
  deletions: Schema.Number,
  changedFiles: Schema.Number,
});

export const ChangeHeadSchema = Schema.Struct({
  branch: Schema.String,
  sha: Schema.String,
});

export const ChangeSummarySchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  author: Schema.String,
  state: Schema.Literals(["open", "merged", "closed"]),
  head: ChangeHeadSchema,
  base: Schema.String,
  mergeBase: Schema.NullOr(Schema.String),
  stats: ChangeStatsSchema,
  mergedBy: Schema.NullOr(Schema.String),
  mergeable: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ChangeSummary = typeof ChangeSummarySchema.Type;

export const CreateChangePayloadSchema = Schema.Struct({
  head: Schema.String,
  base: Schema.optional(Schema.String),
  title: Schema.String,
  body: Schema.optional(Schema.String),
});

export const CreatedChangeResponseSchema = ChangeSummarySchema.pipe(HttpApiSchema.status(201));

export const ChangeDetailSchema = Schema.Struct({
  change: ChangeSummarySchema,
  commits: Schema.Array(BranchCommitSchema),
  checks: Schema.Array(CheckSchema),
  reviews: Schema.Array(FactoryReviewSchema),
  gate: GateSchema,
});
export type ChangeDetail = typeof ChangeDetailSchema.Type;

export const FileDiffViewSchema = Schema.Struct({
  path: Schema.String,
  status: Schema.Literals(["added", "modified", "deleted"]),
  unifiedDiff: Schema.String,
});

export const ChangeDiffSchema = Schema.Struct({
  unifiedDiff: Schema.String,
  files: Schema.Array(FileDiffViewSchema),
});
export type ChangeDiff = typeof ChangeDiffSchema.Type;

export const CreateReviewPayloadSchema = Schema.Struct({
  verdict: Schema.Literals(["approve", "request_changes", "comment"]),
  body: Schema.optional(Schema.String),
});

export const CreatedReviewResponseSchema = FactoryReviewSchema.pipe(HttpApiSchema.status(201));

export const CreateCommentPayloadSchema = Schema.Struct({
  body: Schema.String,
});

export const CommentResponseSchema = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
}).pipe(HttpApiSchema.status(201));

export const MergeChangePayloadSchema = Schema.Struct({
  strategy: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
});

export const MergeChangeResponseSchema = Schema.Struct({
  change: ChangeSummarySchema,
  mergeCommitOid: Schema.String,
  strategy: Schema.String,
});
export type MergeChangeResponse = typeof MergeChangeResponseSchema.Type;

export const StartAgentPayloadSchema = Schema.Struct({
  prompt: Schema.String,
  branch: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  autoOpenChange: Schema.optional(Schema.Boolean),
  runner: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
});
export type StartAgentPayload = typeof StartAgentPayloadSchema.Type;

export const ListAgentRunnersResponseSchema = Schema.Struct({
  runners: Schema.Array(AgentRunnerDescriptorSchema),
});
export type ListAgentRunnersResponse = typeof ListAgentRunnersResponseSchema.Type;

export const AgentTurnResponseSchema = Schema.Struct({
  session: AgentSessionSchema,
  events: Schema.Array(AgentEventSchema),
});
export type AgentTurnResponse = typeof AgentTurnResponseSchema.Type;

export const StartedAgentResponseSchema = AgentTurnResponseSchema.pipe(HttpApiSchema.status(201));

export const ListAgentSessionsResponseSchema = Schema.Struct({
  sessions: Schema.Array(AgentSessionSchema),
});
export type ListAgentSessionsResponse = typeof ListAgentSessionsResponseSchema.Type;

export const AgentWorkspaceResponseSchema = Schema.Struct({
  session: AgentSessionSchema,
  events: Schema.Array(AgentEventSchema),
  commits: Schema.Array(BranchCommitSchema),
  checks: Schema.Array(CheckSchema),
  diff: ChangeDiffSchema,
  gate: Schema.NullOr(GateSchema),
});
export type AgentWorkspaceResponse = typeof AgentWorkspaceResponseSchema.Type;

export const SendAgentMessagePayloadSchema = Schema.Struct({
  prompt: Schema.String,
});

export const CancelAgentResponseSchema = Schema.Struct({
  session: AgentSessionSchema,
});
export type CancelAgentResponse = typeof CancelAgentResponseSchema.Type;

export const FactoryApiGroup = HttpApiGroup.make("factory")
  .add(
    HttpApiEndpoint.post("createRepo", "/api/factory/v1/repos", {
      payload: CreateRepoPayloadSchema,
      success: CreateRepoResponseSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("setRole", "/api/factory/v1/repos/:owner/:repo/roles/:login", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
        login: Schema.String,
      },
      payload: SetRolePayloadSchema,
      success: SetRoleResponseSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("setPolicy", "/api/factory/v1/repos/:owner/:repo/policy/:branch", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
        branch: Schema.String,
      },
      payload: MergePolicySchema,
      success: MergePolicySchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listRepos", "/api/factory/v1/repos", {
      success: Schema.Array(FactoryRepoSchema),
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("getBranch", "/api/factory/v1/repos/:owner/:repo/branches/:branch", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
        branch: Schema.String,
      },
      success: BranchViewSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("getFiles", "/api/factory/v1/repos/:owner/:repo/files", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
      },
      query: {
        ref: Schema.optional(Schema.String),
        prefix: Schema.optional(Schema.String),
      },
      success: FilesViewSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createChange", "/api/factory/v1/repos/:owner/:repo/changes", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
      },
      payload: CreateChangePayloadSchema,
      success: CreatedChangeResponseSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("getChange", "/api/factory/v1/repos/:owner/:repo/changes/:number", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
        number: Schema.FiniteFromString,
      },
      success: ChangeDetailSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get(
      "getChangeDiff",
      "/api/factory/v1/repos/:owner/:repo/changes/:number/diff",
      {
        params: {
          owner: Schema.String,
          repo: Schema.String,
          number: Schema.FiniteFromString,
        },
        success: ChangeDiffSchema,
        error: CommonFactoryErrors,
      },
    ),
  )
  .add(
    HttpApiEndpoint.post(
      "createReview",
      "/api/factory/v1/repos/:owner/:repo/changes/:number/reviews",
      {
        params: {
          owner: Schema.String,
          repo: Schema.String,
          number: Schema.FiniteFromString,
        },
        payload: CreateReviewPayloadSchema,
        success: CreatedReviewResponseSchema,
        error: CommonFactoryErrors,
      },
    ),
  )
  .add(
    HttpApiEndpoint.post(
      "createComment",
      "/api/factory/v1/repos/:owner/:repo/changes/:number/comments",
      {
        params: {
          owner: Schema.String,
          repo: Schema.String,
          number: Schema.FiniteFromString,
        },
        payload: CreateCommentPayloadSchema,
        success: CommentResponseSchema,
        error: CommonFactoryErrors,
      },
    ),
  )
  .add(
    HttpApiEndpoint.post(
      "mergeChange",
      "/api/factory/v1/repos/:owner/:repo/changes/:number/merge",
      {
        params: {
          owner: Schema.String,
          repo: Schema.String,
          number: Schema.FiniteFromString,
        },
        payload: Schema.optional(MergeChangePayloadSchema),
        success: MergeChangeResponseSchema,
        error: CommonFactoryErrors,
      },
    ),
  )
  .add(
    HttpApiEndpoint.get("getJobLog", "/api/factory/v1/repos/:owner/:repo/jobs/:id/log", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
        id: Schema.String,
      },
      success: Schema.String.pipe(HttpApiSchema.asText()),
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listAgentRunners", "/api/factory/v1/agents/runners", {
      success: ListAgentRunnersResponseSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("startAgentSession", "/api/factory/v1/repos/:owner/:repo/agents", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
      },
      payload: StartAgentPayloadSchema,
      success: StartedAgentResponseSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listAgentSessions", "/api/factory/v1/repos/:owner/:repo/agents", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
      },
      success: ListAgentSessionsResponseSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("getAgentSession", "/api/factory/v1/repos/:owner/:repo/agents/:id", {
      params: {
        owner: Schema.String,
        repo: Schema.String,
        id: Schema.String,
      },
      success: AgentWorkspaceResponseSchema,
      error: CommonFactoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post(
      "sendAgentMessage",
      "/api/factory/v1/repos/:owner/:repo/agents/:id/messages",
      {
        params: {
          owner: Schema.String,
          repo: Schema.String,
          id: Schema.String,
        },
        payload: SendAgentMessagePayloadSchema,
        success: AgentTurnResponseSchema,
        error: CommonFactoryErrors,
      },
    ),
  )
  .add(
    HttpApiEndpoint.post(
      "cancelAgentSession",
      "/api/factory/v1/repos/:owner/:repo/agents/:id/cancel",
      {
        params: {
          owner: Schema.String,
          repo: Schema.String,
          id: Schema.String,
        },
        success: CancelAgentResponseSchema,
        error: CommonFactoryErrors,
      },
    ),
  );

export const FactoryHttpApi = HttpApi.make("factory-api").add(FactoryApiGroup);
