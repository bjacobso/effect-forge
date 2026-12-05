import { PassThrough } from "node:stream";
import {
  ActionsRoutesLive,
  ActionsService,
  ActionsServiceLive,
  makeActionsGitEventDispatcher,
  makeEffectStepRunnerLayer,
  type StepLog,
  type WorkflowRun,
} from "@effect-forge/actions";
import {
  type CommitStatus,
  ForgeService,
  ForgeServiceLive,
  InMemoryMetadataStoreLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ForgeClient,
  type JsonRpcResponse,
  makeForgeClientLayer,
  makeMcpWebHandler,
  type McpToolCallResult,
  startMcpStdioServer,
} from "../src/index.js";

const VALIDATE_JSON_WORKFLOW = `name: Validate JSON
on:
  - push
  - pull_request
jobs:
  validate:
    runs-on: effect-isolate
    steps:
      - name: Validate repository JSON files
        uses: effect/validate-json
`;

const makeCodingFactoryLayer = () => {
  const mutableDispatcher = makeMutableGitEventDispatcher();
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const actions = ActionsServiceLive.pipe(Layer.provide(makeEffectStepRunnerLayer()));
  const forge = ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        InMemoryMetadataStoreLive,
        git,
        NoopWebhookDispatcherLive,
        mutableDispatcher.layer,
      ),
    ),
  );

  // Wire Git -> Actions -> CommitStatus feedback loop when both services are constructed
  const wired = Layer.effectDiscard(
    Effect.gen(function* () {
      const f = yield* ForgeService;
      const a = yield* ActionsService;
      mutableDispatcher.setDispatcher(makeActionsGitEventDispatcher(a, f));
      yield* f.createUser({
        username: "acme",
        email: "acme@example.com",
        displayName: "Acme Corp",
      });
    }),
  ).pipe(Layer.provideMerge(Layer.merge(forge, actions)));

  return wired;
};

describe("@effect-forge/mcp", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  it("drives the full Coding Factory loop via MCP JSON-RPC 2.0 (provision -> fail -> fix -> PR -> merge)", async () => {
    const app = makeMcpWebHandler(makeCodingFactoryLayer());
    disposers.push(app.dispose);

    let nextId = 1;
    const rpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await app.handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: nextId++,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        }),
      );
      expect(res.status).toBe(200);
      return (await res.json()) as JsonRpcResponse;
    };

    const callTool = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      const res = await rpc("tools/call", { name, arguments: args });
      expect(res.error).toBeUndefined();
      const result = res.result as McpToolCallResult;
      expect(result.isError).toBeUndefined();
      return result.structuredContent as T;
    };

    // 1. MCP Handshake: initialize + notifications/initialized + tools/list
    const initRes = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      clientInfo: { name: "test-agent", version: "1.0.0" },
    });
    expect(initRes.error).toBeUndefined();
    expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
      "effect-forge-mcp",
    );

    const notifRes = await app.handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
    );
    expect(notifRes.status).toBe(202);

    const listRes = await rpc("tools/list");
    const tools = (listRes.result as { tools: ReadonlyArray<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toContain("forge_provision_repo");
    expect(tools.map((t) => t.name)).toContain("forge_merge_pr");

    // 2. Provision acme/sf-config with validate-json workflow + valid config/account.json
    const provisioned = await callTool<{
      repo: { owner: string; name: string };
      commitOid: string;
    }>("forge_provision_repo", {
      owner: "acme",
      name: "sf-config",
      description: "Salesforce config repo",
      files: {
        ".forge/workflows/validate.yml": VALIDATE_JSON_WORKFLOW,
        "config/account.json": JSON.stringify({ object: "Account", active: true }, null, 2),
      },
    });
    expect(provisioned.repo.name).toBe("sf-config");

    // Verify resources/list + resources/read + forge_read_file + forge_list_tree + forge_list_repos
    const repos = await callTool<ReadonlyArray<{ name: string }>>("forge_list_repos", {
      owner: "acme",
    });
    expect(repos.map((r) => r.name)).toContain("sf-config");

    const tree = await callTool<ReadonlyArray<{ name: string }>>("forge_list_tree", {
      owner: "acme",
      repo: "sf-config",
      ref: "main",
      path: "config",
    });
    expect(tree.map((e) => e.name)).toContain("account.json");

    const readRes = await callTool<{ content: string }>("forge_read_file", {
      owner: "acme",
      repo: "sf-config",
      ref: "main",
      path: "config/account.json",
    });
    expect(readRes.content).toContain('"Account"');

    const resourcesList = await rpc("resources/list");
    const resources = (resourcesList.result as { resources: ReadonlyArray<{ uri: string }> })
      .resources;
    expect(resources.some((r) => r.uri === "forge://acme/sf-config")).toBe(true);

    const resourceRead = await rpc("resources/read", {
      uri: "forge://acme/sf-config/main/config/account.json",
    });
    expect(
      (resourceRead.result as { contents: ReadonlyArray<{ text: string }> }).contents[0]?.text,
    ).toContain('"Account"');

    // 3. Push broken JSON on branch fix/config -> CI fails with JSON parse error
    const brokenCommit = await callTool<{ commitOid: string }>("forge_commit_files", {
      owner: "acme",
      repo: "sf-config",
      branch: "fix/config",
      message: "Introduce malformed account config",
      files: {
        ".forge/workflows/validate.yml": VALIDATE_JSON_WORKFLOW,
        "config/account.json": '{ "object": "Account", broken json }',
      },
    });
    expect(brokenCommit.commitOid).toMatch(/^[0-9a-f]{40}$/);

    const runsAfterBreak = await callTool<ReadonlyArray<WorkflowRun>>("forge_list_action_runs", {
      owner: "acme",
      repo: "sf-config",
    });
    const failedRun = runsAfterBreak.find((r) => r.sha === brokenCommit.commitOid);
    expect(failedRun).toBeDefined();
    expect(failedRun?.status).toBe("failure");

    const failedLogs = await callTool<{ runId: string; logs: ReadonlyArray<StepLog> }>(
      "forge_get_action_logs",
      {
        owner: "acme",
        repo: "sf-config",
        runId: failedRun?.id ?? "",
      },
    );
    expect(
      failedLogs.logs.some((l) => l.message.includes("Invalid JSON in config/account.json")),
    ).toBe(true);

    // 4. Fix JSON on branch fix/config -> CI succeeds & commit status is success
    const fixedCommit = await callTool<{ commitOid: string }>("forge_commit_files", {
      owner: "acme",
      repo: "sf-config",
      branch: "fix/config",
      message: "Fix account config JSON",
      files: {
        "config/account.json": JSON.stringify(
          { object: "Account", active: true, tier: "enterprise" },
          null,
          2,
        ),
      },
    });

    const statuses = await callTool<ReadonlyArray<CommitStatus>>("forge_list_commit_statuses", {
      owner: "acme",
      repo: "sf-config",
      commitOid: fixedCommit.commitOid,
    });
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.some((s) => s.state === "success")).toBe(true);

    // 5. Create issue, create PR, and merge PR to main
    const issue = await callTool<{ number: number; title: string }>("forge_create_issue", {
      owner: "acme",
      repo: "sf-config",
      title: "Upgrade account tier",
    });
    expect(issue.number).toBe(1);

    const pr = await callTool<{ number: number; state: string }>("forge_create_pr", {
      owner: "acme",
      repo: "sf-config",
      title: "Fix account config and set enterprise tier",
      headRef: "fix/config",
      baseRef: "main",
    });
    expect(pr.number).toBe(2);
    expect(pr.state).toBe("open");

    const merged = await callTool<{ pullRequest: { state: string } }>("forge_merge_pr", {
      owner: "acme",
      repo: "sf-config",
      number: pr.number,
    });
    expect(merged.pullRequest.state).toBe("merged");

    // Verify main now contains the fixed JSON
    const mainFile = await callTool<{ content: string }>("forge_read_file", {
      owner: "acme",
      repo: "sf-config",
      ref: "main",
      path: "config/account.json",
    });
    expect(mainFile.content).toContain('"enterprise"');
  });

  it("supports typed ForgeClient HTTP SDK against a web handler fetcher", async () => {
    const baseLayer = makeCodingFactoryLayer();

    const apiRoutes = HttpRouter.use((router) =>
      Effect.gen(function* () {
        const forge = yield* ForgeService;

        yield* router.add("POST", "/api/v1/repos/provision", (req) =>
          Effect.gen(function* () {
            const body = (yield* req.json) as {
              owner: string;
              name: string;
              files: Record<string, string>;
            };
            const res = yield* forge.provisionRepo(body);
            return HttpServerResponse.jsonUnsafe(res, { status: 201 });
          }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 })))),
        );

        yield* router.add("GET", "/api/v1/repos/:owner/:repo", () =>
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const repo = yield* forge.getRepo(params.owner ?? "", params.repo ?? "");
            return HttpServerResponse.jsonUnsafe(repo);
          }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 404 })))),
        );

        yield* router.add("GET", "/api/v1/users/:owner/repos", () =>
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const repos = yield* forge.listReposByOwner(params.owner ?? "");
            return HttpServerResponse.jsonUnsafe(repos);
          }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 })))),
        );

        yield* router.add("GET", "/api/v1/repos/:owner/:repo/blob/:ref", (req) =>
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const url = new URL(req.url, "http://localhost");
            const data = yield* forge.readFile(
              params.owner ?? "",
              params.repo ?? "",
              params.ref ?? "HEAD",
              url.searchParams.get("path") ?? "",
            );
            return HttpServerResponse.uint8Array(data, { contentType: "application/octet-stream" });
          }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 404 })))),
        );

        yield* router.add("GET", "/api/v1/repos/:owner/:repo/commits/:oid/statuses", () =>
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const statuses = yield* forge.listCommitStatuses(
              params.owner ?? "",
              params.repo ?? "",
              params.oid ?? "",
            );
            return HttpServerResponse.jsonUnsafe(statuses);
          }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 })))),
        );
      }),
    );

    const webApp = HttpRouter.toWebHandler(
      Layer.merge(apiRoutes, ActionsRoutesLive).pipe(Layer.provide(baseLayer)),
    );
    disposers.push(webApp.dispose);

    const clientLayer = makeForgeClientLayer({
      baseUrl: "http://forge.local",
      token: "demo-token",
      fetcher: (input, init) => webApp.handler(new Request(input, init)),
    });

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* ForgeClient;
        const provisioned = yield* client.provisionRepo({
          owner: "acme",
          name: "sdk-demo",
          files: {
            ".forge/workflows/validate.yml": VALIDATE_JSON_WORKFLOW,
            "config/app.json": '{"ok":true}',
          },
        });
        const repo = yield* client.getRepo("acme", "sdk-demo");
        const repos = yield* client.listRepos("acme");
        const content = yield* client.readFile("acme", "sdk-demo", "main", "config/app.json");
        const statuses = yield* client.listCommitStatuses(
          "acme",
          "sdk-demo",
          provisioned.commitOid,
        );
        const runs = yield* client.listActionRuns("acme", "sdk-demo");
        const logs = yield* client.getActionRunLogs("acme", "sdk-demo", runs[0]?.id ?? "");
        return { repo, repos, content, statuses, runs, logs };
      }).pipe(Effect.provide(clientLayer)),
    );

    expect(summary.repo.name).toBe("sdk-demo");
    expect(summary.repos.some((r) => r.name === "sdk-demo")).toBe(true);
    expect(summary.content).toBe('{"ok":true}');
    expect(summary.statuses.some((s) => s.state === "success")).toBe(true);
    expect(summary.runs).toHaveLength(1);
    expect(summary.logs.logs.some((l) => l.message.includes("Valid JSON: config/app.json"))).toBe(
      true,
    );
  });

  it("handles newline-delimited JSON-RPC over stdio via startMcpStdioServer", async () => {
    const services = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;
        return { forge, actions };
      }).pipe(Effect.provide(makeCodingFactoryLayer())),
    );

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Array<string> = [];
    output.on("data", (chunk: Buffer) => {
      lines.push(chunk.toString("utf-8"));
    });

    const handle = startMcpStdioServer({
      forge: services.forge,
      actions: services.actions,
      input,
      output,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 25));
    handle.stop();

    const parsed = JSON.parse(lines.join("").trim()) as JsonRpcResponse;
    expect(parsed.id).toBe(1);
    expect((parsed.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
      "effect-forge-mcp",
    );
  });

  it("decodes JSON-RPC envelopes with Schema and supports ambient Effect HttpClient in ForgeClient", async () => {
    const app = makeMcpWebHandler(makeCodingFactoryLayer());
    disposers.push(app.dispose);

    // Invalid jsonrpc version rejected by Schema.decodeUnknownEffect
    const badVersion = await app.handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }),
      }),
    );
    expect(badVersion.status).toBe(400);
    const badVersionBody = (await badVersion.json()) as JsonRpcResponse;
    expect(badVersionBody.error?.code).toBe(-32600);

    // Missing method rejected by Schema.decodeUnknownEffect
    const missingMethod = await app.handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2 }),
      }),
    );
    expect(missingMethod.status).toBe(400);
    const missingMethodBody = (await missingMethod.json()) as JsonRpcResponse;
    expect(missingMethodBody.error?.code).toBe(-32600);

    // Ambient HttpClient.HttpClient provided via FetchHttpClient.layer (no options.fetcher)
    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/users/acme/repos")) {
        return new Response(
          JSON.stringify([
            {
              id: "r1",
              owner: "acme",
              name: "ambient-http",
              description: "via ambient HttpClient",
              defaultBranch: "main",
              isPrivate: false,
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const httpClientLayer = FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, customFetch)),
    );
    const clientLayer = makeForgeClientLayer({ baseUrl: "http://forge.local" }).pipe(
      Layer.provide(httpClientLayer),
    );

    const repos = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* ForgeClient;
        return yield* client.listRepos("acme");
      }).pipe(Effect.provide(clientLayer)),
    );
    expect(repos).toHaveLength(1);
    expect(repos[0]?.name).toBe("ambient-http");
  });
});
