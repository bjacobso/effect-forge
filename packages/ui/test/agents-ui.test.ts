import {
  AgentServiceLive,
  defaultScriptedAgentRunner,
  makeAgentRunnerRegistryLayer,
  makeScriptedAgentRunnerLayer,
} from "@effect-forge/agents";
import {
  ForgeService,
  ForgeServiceLive,
  InMemoryMetadataStoreLive,
  NoopWebhookDispatcherLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vitest";
import { AgentSessionPageComponent, ForgeUiRoutesLive, renderPage } from "../src/index.js";

const formPost = (url: string, fields: Record<string, string>) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

const makeBaseForgeLayer = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  return ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );
};

describe("@effect-forge/ui Coding Agents Workspace UI", () => {
  it("gracefully renders Agents tab, Start Agent CTA, and unavailable notice when AgentService is omitted", async () => {
    const forgeLayer = makeBaseForgeLayer();
    const seededLayer = Layer.effect(
      ForgeService,
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        yield* forge.createUser({ username: "acme", email: "ops@acme.example" });
        yield* forge.provisionRepo({
          owner: "acme",
          name: "no-agents",
          files: { "README.md": "# no-agents\n" },
        });
        return forge;
      }),
    ).pipe(Layer.provide(forgeLayer));

    const { dispose, handler } = HttpRouter.toWebHandler(
      ForgeUiRoutesLive.pipe(Layer.provide(seededLayer)),
      { disableLogger: true },
    );

    try {
      const repoRes = await handler(new Request("http://localhost/acme/no-agents"));
      expect(repoRes.status).toBe(200);
      const repoHtml = await repoRes.text();
      expect(repoHtml).toContain('href="/acme/no-agents/agents"');
      expect(repoHtml).toContain("Start Agent");

      const agentsRes = await handler(new Request("http://localhost/acme/no-agents/agents"));
      expect(agentsRes.status).toBe(200);
      expect(await agentsRes.text()).toContain("AgentService is not enabled");
    } finally {
      await dispose();
    }
  });

  it("starts a session, renders the split-pane Agent Workspace with transcript/checks/diff/gate, handles follow-up and cancel", async () => {
    const forgeLayer = makeBaseForgeLayer();
    const runnerLayer = makeScriptedAgentRunnerLayer();
    const registryLayer = makeAgentRunnerRegistryLayer(
      {
        scripted: defaultScriptedAgentRunner,
        "acp:claude": {
          name: "acp:claude",
          model: "claude-sonnet-4",
          runTurn: (ctx) => defaultScriptedAgentRunner.runTurn(ctx),
        },
      },
      "scripted",
    );
    const agentLayer = AgentServiceLive.pipe(
      Layer.provide(Layer.mergeAll(forgeLayer, runnerLayer, registryLayer)),
    );

    const seedLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        yield* forge.createUser({ username: "acme", email: "ops@acme.example" });
        yield* forge.provisionRepo({
          owner: "acme",
          name: "sf-config",
          description: "Salesforce config repo",
          files: {
            "README.md": "# sf-config\n",
            "config/account.json": '{"object":"Account"}\n',
          },
        });
      }),
    );

    const services = Layer.mergeAll(forgeLayer, agentLayer);
    const { dispose, handler } = HttpRouter.toWebHandler(
      Layer.mergeAll(ForgeUiRoutesLive, seedLayer).pipe(Layer.provide(services)),
      { disableLogger: true },
    );

    try {
      // 1. Agents list page includes Runner / Provider selector
      const listRes = await handler(new Request("http://localhost/acme/sf-config/agents"));
      expect(listRes.status).toBe(200);
      const listHtml = await listRes.text();
      expect(listHtml).toContain("Start Agent Session");
      expect(listHtml).toContain('action="/acme/sf-config/agents"');
      expect(listHtml).toContain('name="runner"');
      expect(listHtml).toContain('value="scripted"');
      expect(listHtml).toContain('value="acp:claude"');
      expect(listHtml).toContain("acp:claude (claude-sonnet-4)");

      // 2. Start Agent Session via form POST selecting a specific runner
      const startRes = await handler(
        formPost("http://localhost/acme/sf-config/agents", {
          prompt: "Add lead scoring config and verify",
          runner: "acp:claude",
          baseBranch: "main",
          autoOpenChange: "on",
        }),
      );
      expect(startRes.status).toBe(303);
      const sessionLocation = startRes.headers.get("location");
      expect(sessionLocation).toMatch(/^\/acme\/sf-config\/agents\/.+/);

      // 3. Chat-first Agent Workspace renders 2-column shell, fixed-width chat, 3 tabs, checks, FileTree, Split Diff, and Change & Merge Gate
      const wsRes = await handler(new Request(`http://localhost${sessionLocation}`));
      expect(wsRes.status).toBe(200);
      const wsHtml = await wsRes.text();
      expect(wsHtml).toContain("ef-agent-shell");
      expect(wsHtml).toContain("ef-agent-sidebar");
      expect(wsHtml).toContain("ef-chat-column");
      expect(wsHtml).toContain("ef-chat-user");
      expect(wsHtml).toContain("ef-chat-assistant");
      expect(wsHtml).toContain('data-agent-tab="chat"');
      expect(wsHtml).toContain('data-agent-tab="pr"');
      expect(wsHtml).toContain('data-agent-tab="code"');
      expect(wsHtml).toContain('data-active-tab="chat"');
      expect(wsHtml).toContain("acp:claude:claude-sonnet-4");
      expect(wsHtml).toContain("Add lead scoring config and verify");
      expect(wsHtml).toContain("Change &amp; Merge Gate");
      expect(wsHtml).toContain("Git changes");
      expect(wsHtml).toContain("rune-diff-view");
      expect(wsHtml).toContain('data-diff-mode="split"');
      expect(wsHtml).toContain("Follow-Up Prompt");
      expect(wsHtml).toContain("Send Follow-Up");

      // 3b. Direct workspace entry: GET /:owner/:repo/agents renders the latest session directly
      const directRes = await handler(new Request("http://localhost/acme/sf-config/agents"));
      expect(directRes.status).toBe(200);
      const directHtml = await directRes.text();
      expect(directHtml).toContain("ef-chat-column");
      expect(directHtml).toContain("Add lead scoring config and verify");
      expect(directHtml).toContain('href="/acme/sf-config/agents?new=1"');

      // 3c. ?new=1 renders the Start Agent Session composer while keeping the sessions sidebar
      const newRes = await handler(new Request("http://localhost/acme/sf-config/agents?new=1"));
      expect(newRes.status).toBe(200);
      const newHtml = await newRes.text();
      expect(newHtml).toContain("Start Agent Session");
      expect(newHtml).toContain("ef-agent-sidebar");
      expect(newHtml).toContain("ef-sidebar-label");
      expect(newHtml).toContain("Sessions (1)");

      // 3d. ?tab=pr and ?tab=code select the initial active tab
      const prTabRes = await handler(new Request(`http://localhost${sessionLocation}?tab=pr`));
      expect(prTabRes.status).toBe(200);
      expect(await prTabRes.text()).toContain('data-active-tab="pr"');

      const codeTabRes = await handler(new Request(`http://localhost${sessionLocation}?tab=code`));
      expect(codeTabRes.status).toBe(200);
      expect(await codeTabRes.text()).toContain('data-active-tab="code"');

      // 4. Multi-turn follow-up message on the same branch
      const msgRes = await handler(
        formPost(`http://localhost${sessionLocation}/messages`, {
          prompt: "Also add unit test notes",
        }),
      );
      expect(msgRes.status).toBe(303);
      expect(msgRes.headers.get("location")).toBe(sessionLocation);

      const wsAfterMsg = await handler(new Request(`http://localhost${sessionLocation}`));
      expect(wsAfterMsg.status).toBe(200);
      expect(await wsAfterMsg.text()).toContain("Also add unit test notes");

      // 5. Cancel session
      const cancelRes = await handler(
        new Request(`http://localhost${sessionLocation}/cancel`, { method: "POST" }),
      );
      expect(cancelRes.status).toBe(303);
      const wsAfterCancel = await handler(new Request(`http://localhost${sessionLocation}`));
      expect(wsAfterCancel.status).toBe(200);
      expect(await wsAfterCancel.text()).toContain("cancelled");
    } finally {
      await dispose();
    }
  });

  it("renders SSE EventSource live stream script when session status is running", async () => {
    const html = await Effect.runPromise(
      renderPage(AgentSessionPageComponent, {
        repo: {
          id: "r1",
          owner: "acme",
          name: "sf-config",
          description: "",
          defaultBranch: "main",
          isPrivate: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        session: {
          id: "sess-live-1",
          repoId: "r1",
          owner: "acme",
          repo: "sf-config",
          branch: "agent/fix-1",
          baseBranch: "main",
          title: "Fix validation",
          status: "running",
          runner: "effect-ai",
          model: "claude-sonnet",
          changeNumber: null,
          headSha: null,
          createdBy: "acme",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        events: [],
        checks: [],
        diffFiles: [],
        gate: { canMerge: false, blockers: ["Missing passing checks"] },
      }),
    );

    expect(html).toContain('id="agent-live-badge"');
    expect(html).toContain(
      'new EventSource("/api/factory/v1/repos/acme/sf-config/agents/sess-live-1/stream")',
    );
    expect(html).toContain("Missing passing checks");
  });

  it("pairs tool_call + tool_result into compact collapsible cards, renders Markdown, and shows inline PR & CI card", async () => {
    const html = await Effect.runPromise(
      renderPage(AgentSessionPageComponent, {
        repo: {
          id: "r1",
          owner: "acme",
          name: "sf-config",
          description: "",
          defaultBranch: "main",
          isPrivate: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        session: {
          id: "sess-chat-1",
          repoId: "r1",
          owner: "acme",
          repo: "sf-config",
          branch: "agent/rate-limit",
          baseBranch: "main",
          title: "Add token-bucket rate limiter",
          status: "waiting_input",
          runner: "acp:claude",
          model: "claude-sonnet-4",
          changeNumber: 42,
          headSha: "abc1234567890",
          createdBy: "acme",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        events: [
          {
            id: "ev-1",
            sessionId: "sess-chat-1",
            seq: 1,
            type: "user_prompt",
            payload: { prompt: "Add a token-bucket rate limiter to the API router." },
            createdAt: "2026-01-01T00:00:01Z",
          },
          {
            id: "ev-2",
            sessionId: "sess-chat-1",
            seq: 2,
            type: "tool_call",
            payload: { tool: "read_file", path: "src/router.ts" },
            createdAt: "2026-01-01T00:00:02Z",
          },
          {
            id: "ev-3",
            sessionId: "sess-chat-1",
            seq: 3,
            type: "tool_result",
            payload: { ok: true, output: "export const router = ..." },
            createdAt: "2026-01-01T00:00:03Z",
          },
          {
            id: "ev-4",
            sessionId: "sess-chat-1",
            seq: 4,
            type: "commit_created",
            payload: { sha: "abc1234567890", message: "feat: add rate limiter" },
            createdAt: "2026-01-01T00:00:04Z",
          },
          {
            id: "ev-5",
            sessionId: "sess-chat-1",
            seq: 5,
            type: "assistant_message",
            payload: {
              text: "### Summary\n\nAdded `RateLimiter` middleware.\n\n```ts\nexport const limit = 100\n```",
            },
            createdAt: "2026-01-01T00:00:05Z",
          },
        ],
        checks: [
          {
            id: "chk-1",
            repoId: "r1",
            sha: "abc1234567890",
            context: "ci / unit-tests",
            state: "success",
            description: "42 tests passed",
            targetUrl: "/acme/sf-config/actions/runs/1",
            creator: "ci-bot",
            createdAt: "2026-01-01T00:00:06Z",
            updatedAt: "2026-01-01T00:00:06Z",
          },
        ],
        diffFiles: [
          {
            path: "src/rate-limit.ts",
            status: "added",
            unifiedDiff:
              "@@ -0,0 +1,2 @@\n+export const limit = 100;\n+export const windowMs = 60000;\n",
          },
        ],
        gate: { canMerge: true, blockers: [] },
      }),
    );

    expect(html).toContain('class="ef-tool-call"');
    expect(html).toContain("read_file");
    expect(html).toContain("src/router.ts");
    expect(html).toContain("ef-lifecycle-line");
    expect(html).toContain("abc1234");
    expect(html).toContain("ef-chat-assistant");
    expect(html).toContain("<h3>Summary</h3>");
    expect(html).toContain("<code>RateLimiter</code>");
    expect(html).toContain("<pre><code");
    expect(html).toContain("ef-inline-pr-card");
    expect(html).toContain("PR #42");
    expect(html).toContain("ci / unit-tests");
    expect(html).toContain("Ready to merge");
    expect(html).toContain('data-cmd-submit="true"');
  });
});
