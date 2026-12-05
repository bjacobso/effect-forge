import type { ActionsServiceShape } from "@effect-forge/actions";
import type { ForgeServiceShape, MergeStrategy } from "@effect-forge/core";
import type { GitIdentity } from "@effect-forge/git";
import { Clock, Effect, Schema } from "effect";

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export const JsonRpcIdSchema = Schema.NullOr(Schema.Union([Schema.String, Schema.Number]));

export const JsonRpcRequestSchema = Schema.Struct({
  jsonrpc: Schema.optional(Schema.Literal("2.0")),
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.String,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

export type JsonRpcRequest = Schema.Schema.Type<typeof JsonRpcRequestSchema>;

/**
 * Decodes an unknown JSON-RPC 2.0 request envelope using Effect `Schema`.
 */
export const decodeJsonRpcRequest = Schema.decodeUnknownEffect(JsonRpcRequestSchema);

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject | undefined;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface McpResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean | undefined;
}

export const MCP_TOOLS: ReadonlyArray<McpToolDefinition> = [
  {
    name: "forge_provision_repo",
    description:
      "Provision a new repository with starter files and optional .forge/workflows/*.yml CI workflows.",
    inputSchema: {
      type: "object",
      required: ["owner", "name", "files"],
      properties: {
        owner: { type: "string", description: "Repository owner username or organization" },
        name: { type: "string", description: "Repository name" },
        description: { type: "string", description: "Optional repository description" },
        defaultBranch: { type: "string", description: "Default branch name (default: main)" },
        isPrivate: { type: "boolean", description: "Whether the repository is private" },
        files: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Map of file paths to UTF-8 file contents",
        },
        commitMessage: { type: "string", description: "Initial commit message" },
        authorName: { type: "string", description: "Commit author name" },
        authorEmail: { type: "string", description: "Commit author email" },
      },
    },
  },
  {
    name: "forge_list_repos",
    description: "List repositories owned by a user or organization.",
    inputSchema: {
      type: "object",
      required: ["owner"],
      properties: {
        owner: { type: "string", description: "Owner username or organization" },
      },
    },
  },
  {
    name: "forge_list_tree",
    description: "List files and directories in a repository at a given ref and optional path.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        ref: { type: "string", description: "Branch, tag, or commit OID (default: HEAD)" },
        path: { type: "string", description: "Optional subdirectory path" },
      },
    },
  },
  {
    name: "forge_read_file",
    description: "Read the UTF-8 contents of a file in a repository at a given ref.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "path"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        path: { type: "string", description: "File path relative to repository root" },
        ref: { type: "string", description: "Branch, tag, or commit OID (default: HEAD)" },
      },
    },
  },
  {
    name: "forge_commit_files",
    description: "Commit one or more files to a branch (creating the branch if needed).",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "branch", "files", "message"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        branch: { type: "string", description: "Target branch name" },
        files: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Map of file paths to UTF-8 contents",
        },
        message: { type: "string", description: "Commit message" },
        authorName: { type: "string" },
        authorEmail: { type: "string" },
      },
    },
  },
  {
    name: "forge_create_issue",
    description: "Create a new issue in a repository.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "title"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        author: { type: "string", description: "Author username (default: owner)" },
        labels: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "forge_create_pr",
    description: "Create a pull request from headRef into baseRef.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "title", "headRef"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        headRef: { type: "string", description: "Source branch name" },
        baseRef: {
          type: "string",
          description: "Target branch name (default: repo defaultBranch)",
        },
        author: { type: "string", description: "Author username (default: owner)" },
      },
    },
  },
  {
    name: "forge_merge_pr",
    description: "Merge an open pull request by number.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "number"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        number: { type: "number", description: "Pull request number" },
        strategy: {
          type: "string",
          enum: ["merge", "squash", "rebase", "fast-forward"],
          description: "Optional merge strategy",
        },
        authorName: { type: "string" },
        authorEmail: { type: "string" },
      },
    },
  },
  {
    name: "forge_list_action_runs",
    description: "List workflow action runs for a repository.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
      },
    },
  },
  {
    name: "forge_get_action_logs",
    description: "Fetch step logs for a specific workflow action run.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "runId"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        runId: { type: "string" },
      },
    },
  },
  {
    name: "forge_list_commit_statuses",
    description: "List commit statuses (CI checks) for a specific commit OID.",
    inputSchema: {
      type: "object",
      required: ["owner", "repo", "commitOid"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        commitOid: { type: "string" },
      },
    },
  },
];

const textDecoder = new TextDecoder("utf-8");

const okResponse = (id: string | number | null, result: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  result,
});

const errorResponse = (
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: {
    code,
    message,
    ...(data !== undefined ? { data } : {}),
  },
});

const toolSuccess = (value: unknown): McpToolCallResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
});

const toolError = (message: string): McpToolCallResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

const asString = (args: Readonly<Record<string, unknown>>, key: string): string => {
  const val = args[key];
  return typeof val === "string" ? val : "";
};

const asOptionalString = (
  args: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined => {
  const val = args[key];
  return typeof val === "string" ? val : undefined;
};

const asFilesMap = (
  args: Readonly<Record<string, unknown>>,
  key: string,
): Record<string, string> => {
  const raw = args[key];
  if (typeof raw !== "object" || raw === null) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
};

const makeIdentity = (name?: string, email?: string): Effect.Effect<GitIdentity> =>
  Effect.map(Clock.currentTimeMillis, (nowMs) => ({
    name: name ?? "effect-forge-agent",
    email: email ?? "agent@effect-forge.local",
    timestamp: Math.floor(nowMs / 1000),
    timezone: "+0000",
  }));

const formatErr = (err: unknown): string => {
  if (typeof err === "object" && err !== null) {
    if ("message" in err && typeof (err as { readonly message?: unknown }).message === "string") {
      return (err as { readonly message: string }).message;
    }
    return JSON.stringify(err);
  }
  return String(err);
};

const executeToolCall = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  forge: ForgeServiceShape,
  actions?: ActionsServiceShape,
): Effect.Effect<McpToolCallResult> => {
  const run = Effect.gen(function* () {
    switch (name) {
      case "forge_provision_repo": {
        const owner = asString(args, "owner");
        const repoName = asString(args, "name");
        const files = asFilesMap(args, "files");
        const description = asOptionalString(args, "description");
        const defaultBranch = asOptionalString(args, "defaultBranch");
        const commitMessage = asOptionalString(args, "commitMessage");
        const isPrivate = typeof args["isPrivate"] === "boolean" ? args["isPrivate"] : undefined;
        const author = yield* makeIdentity(
          asOptionalString(args, "authorName"),
          asOptionalString(args, "authorEmail"),
        );
        const result = yield* forge.provisionRepo({
          owner,
          name: repoName,
          files,
          ...(description !== undefined ? { description } : {}),
          ...(defaultBranch !== undefined ? { defaultBranch } : {}),
          ...(isPrivate !== undefined ? { isPrivate } : {}),
          ...(commitMessage !== undefined ? { commitMessage } : {}),
          author,
        });
        return toolSuccess(result);
      }

      case "forge_list_repos": {
        const owner = asString(args, "owner");
        const repos = yield* forge.listReposByOwner(owner);
        return toolSuccess(repos);
      }

      case "forge_list_tree": {
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const ref = asOptionalString(args, "ref") ?? "HEAD";
        const path = asOptionalString(args, "path");
        const entries = yield* forge.listTree(owner, repo, ref, path);
        return toolSuccess(entries);
      }

      case "forge_read_file": {
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const ref = asOptionalString(args, "ref") ?? "HEAD";
        const path = asString(args, "path");
        const bytes = yield* forge.readFile(owner, repo, ref, path);
        return toolSuccess({ path, ref, content: textDecoder.decode(bytes) });
      }

      case "forge_commit_files": {
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const branch = asString(args, "branch");
        const files = asFilesMap(args, "files");
        const message = asString(args, "message");
        const author = yield* makeIdentity(
          asOptionalString(args, "authorName"),
          asOptionalString(args, "authorEmail"),
        );
        const commitOid = yield* forge.commitFiles(owner, repo, {
          branch,
          files,
          message,
          author,
        });
        return toolSuccess({ owner, repo, branch, commitOid });
      }

      case "forge_create_issue": {
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const title = asString(args, "title");
        const body = asOptionalString(args, "body");
        const authorUsername = asOptionalString(args, "author") ?? owner;
        const labels = Array.isArray(args["labels"])
          ? args["labels"].filter((v): v is string => typeof v === "string")
          : undefined;
        const issue = yield* forge.createIssue(owner, repo, {
          title,
          authorUsername,
          ...(body !== undefined ? { body } : {}),
          ...(labels !== undefined ? { labels } : {}),
        });
        return toolSuccess(issue);
      }

      case "forge_create_pr": {
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const title = asString(args, "title");
        const body = asOptionalString(args, "body");
        const headRef = asString(args, "headRef");
        const baseRef = asOptionalString(args, "baseRef");
        const authorUsername = asOptionalString(args, "author") ?? owner;
        const pr = yield* forge.createPullRequest(owner, repo, {
          title,
          headRef,
          authorUsername,
          ...(body !== undefined ? { body } : {}),
          ...(baseRef !== undefined ? { baseRef } : {}),
        });
        return toolSuccess(pr);
      }

      case "forge_merge_pr": {
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const num = typeof args["number"] === "number" ? args["number"] : Number(args["number"]);
        const strategy = asOptionalString(args, "strategy") as MergeStrategy | undefined;
        const author = yield* makeIdentity(
          asOptionalString(args, "authorName"),
          asOptionalString(args, "authorEmail"),
        );
        const merged = yield* forge.mergePullRequest(
          owner,
          repo,
          num,
          author,
          strategy ? { strategy } : undefined,
        );
        return toolSuccess(merged);
      }

      case "forge_list_action_runs": {
        if (!actions) {
          return toolError("ActionsService is not configured on this MCP server");
        }
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const runs = yield* actions.listRuns(owner, repo);
        return toolSuccess(runs);
      }

      case "forge_get_action_logs": {
        if (!actions) {
          return toolError("ActionsService is not configured on this MCP server");
        }
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const runId = asString(args, "runId");
        const logs = yield* actions.getRunLogs(owner, repo, runId);
        return toolSuccess({ runId, logs });
      }

      case "forge_list_commit_statuses": {
        const owner = asString(args, "owner");
        const repo = asString(args, "repo");
        const commitOid = asString(args, "commitOid");
        const statuses = yield* forge.listCommitStatuses(owner, repo, commitOid);
        return toolSuccess(statuses);
      }

      default:
        return toolError(`Unknown tool: ${name}`);
    }
  });

  return run.pipe(Effect.catch((err) => Effect.succeed(toolError(formatErr(err)))));
};

/**
 * Handles a single MCP JSON-RPC 2.0 request against `ForgeService` and optional `ActionsService`.
 * Decodes the incoming envelope via Effect `Schema.decodeUnknownEffect`.
 * Returns `undefined` for JSON-RPC notifications (e.g. `notifications/initialized`).
 */
export const handleMcpJsonRpc = (
  rawRequest: unknown,
  forge: ForgeServiceShape,
  actions?: ActionsServiceShape,
): Effect.Effect<JsonRpcResponse | undefined> =>
  Effect.gen(function* () {
    const decoded = yield* decodeJsonRpcRequest(rawRequest).pipe(
      Effect.map((req) => ({ ok: true as const, req })),
      Effect.catch((err) => Effect.succeed({ ok: false as const, message: formatErr(err) })),
    );

    if (!decoded.ok) {
      return errorResponse(null, -32600, `Invalid Request: ${decoded.message}`);
    }

    const request = decoded.req;
    const id = request.id ?? null;

    if (request.method === "notifications/initialized" || request.id === undefined) {
      return undefined;
    }

    switch (request.method) {
      case "initialize":
        return okResponse(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: "effect-forge-mcp",
            version: "0.1.0",
          },
        });

      case "ping":
        return okResponse(id, {});

      case "tools/list":
        return okResponse(id, { tools: MCP_TOOLS });

      case "tools/call": {
        const params = request.params ?? {};
        const toolName = asString(params, "name");
        if (!toolName) {
          return errorResponse(id, -32602, "Missing required tool name");
        }
        const rawArgs = params["arguments"];
        const toolArgs =
          typeof rawArgs === "object" && rawArgs !== null
            ? (rawArgs as Readonly<Record<string, unknown>>)
            : {};
        const result = yield* executeToolCall(toolName, toolArgs, forge, actions);
        return okResponse(id, result);
      }

      case "resources/list": {
        const users = yield* forge.listUsers().pipe(Effect.catch(() => Effect.succeed([])));
        const resources: Array<McpResourceDefinition> = [];
        for (const user of users) {
          const repos = yield* forge
            .listReposByOwner(user.username)
            .pipe(Effect.catch(() => Effect.succeed([])));
          for (const repo of repos) {
            resources.push({
              uri: `forge://${repo.owner}/${repo.name}`,
              name: `${repo.owner}/${repo.name}`,
              description: repo.description || `Repository ${repo.owner}/${repo.name}`,
              mimeType: "application/json",
            });
          }
        }
        return okResponse(id, { resources });
      }

      case "resources/read": {
        const params = request.params ?? {};
        const uri = asString(params, "uri");
        if (!uri.startsWith("forge://")) {
          return errorResponse(id, -32602, `Unsupported resource URI: ${uri}`);
        }
        const rest = uri.slice("forge://".length);
        const parts = rest.split("/");
        const owner = parts[0] ?? "";
        const repoName = parts[1] ?? "";
        if (!owner || !repoName) {
          return errorResponse(id, -32602, `Invalid forge:// URI: ${uri}`);
        }

        if (parts.length === 2) {
          return yield* forge.getRepo(owner, repoName).pipe(
            Effect.map((repo) =>
              okResponse(id, {
                contents: [
                  {
                    uri,
                    mimeType: "application/json",
                    text: JSON.stringify(repo, null, 2),
                  },
                ],
              }),
            ),
            Effect.catch((err) => Effect.succeed(errorResponse(id, -32002, formatErr(err)))),
          );
        }

        const ref = parts[2] ?? "HEAD";
        const filePath = parts.slice(3).join("/");
        return yield* forge.readFile(owner, repoName, ref, filePath).pipe(
          Effect.map((bytes) =>
            okResponse(id, {
              contents: [
                {
                  uri,
                  mimeType: "text/plain",
                  text: textDecoder.decode(bytes),
                },
              ],
            }),
          ),
          Effect.catch((err) => Effect.succeed(errorResponse(id, -32002, formatErr(err)))),
        );
      }

      default:
        return errorResponse(id, -32601, `Method not found: ${request.method}`);
    }
  });
