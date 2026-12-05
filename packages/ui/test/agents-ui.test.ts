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

      // 3. Split-Pane Agent Workspace renders selected runner, transcript, checks, FileTree, Split Diff, and Change & Merge Gate
      const wsRes = await handler(new Request(`http://localhost${sessionLocation}`));
      expect(wsRes.status).toBe(200);
      const wsHtml = await wsRes.text();
      expect(wsHtml).toContain("acp:claude:claude-sonnet-4");
      expect(wsHtml).toContain("Add lead scoring config and verify");
      expect(wsHtml).toContain("Change &amp; Merge Gate");
      expect(wsHtml).toContain("Git changes");
      expect(wsHtml).toContain("rune-diff-view");
      expect(wsHtml).toContain('data-diff-mode="split"');
      expect(wsHtml).toContain("Follow-Up Prompt");
      expect(wsHtml).toContain("Send Follow-Up");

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
});
