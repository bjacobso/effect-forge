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
import { ForgeUiRoutesLive } from "@effect-forge/ui";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vitest";
import type { FormaEvalResult } from "../src/Engine.js";
import { provisionFormaTemplate } from "../src/Template.js";
import { FormaUiRoutesLive } from "../src/UiRoutes.js";

const makeTestForgeLayer = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  return ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );
};

const makeSeededApp = () => {
  const forgeLayer = makeTestForgeLayer();
  const seededForgeLayer = Layer.effect(
    ForgeService,
    Effect.gen(function* () {
      const forge = yield* ForgeService;
      yield* forge.createUser({
        username: "alice",
        email: "alice@example.com",
        displayName: "Alice",
      });

      // Seed a Forma Forms repo
      yield* provisionFormaTemplate(forge, {
        owner: "alice",
        name: "forma-forms-demo",
        templateId: "forma-forms",
        description: "Typed Forma forms demo",
      });

      // Create a feature branch adding a new field + contract and open a PR
      const origBytes = yield* forge.readFile(
        "alice",
        "forma-forms-demo",
        "main",
        "src/forms.lisp",
      );
      const origSource = new TextDecoder().decode(origBytes);
      const updatedSource = origSource.replace(
        '(field "shipping_notes" "Shipping Instructions" "textarea" false "Gate code or delivery window" [] "" 0 "Optional courier instructions.")',
        '(field "shipping_notes" "Shipping Instructions" "textarea" false "Gate code or delivery window" [] "" 0 "Optional courier instructions.")\n     (field "asset_tag" "Asset Tag" "text" false "ACME-001" [] "" 0 "Internal IT tag.")',
      );

      yield* forge.commitFiles("alice", "forma-forms-demo", {
        branch: "add-asset-tag",
        files: {
          "src/forms.lisp": `${updatedSource}\n`,
        },
        author: {
          name: "Alice",
          email: "alice@example.com",
          timestamp: 1_700_000_500,
          timezone: "+0000",
        },
        message: "Add asset_tag field to equipment form\n",
      });

      yield* forge.createPullRequest("alice", "forma-forms-demo", {
        title: "Add asset_tag field",
        body: "Adds optional IT asset tag field.",
        authorUsername: "alice",
        headRef: "add-asset-tag",
        baseRef: "main",
      });

      // Seed a non-Forma repo for comparison
      yield* forge.createRepo({
        owner: "alice",
        name: "plain-repo",
        description: "Regular repository without forma.json",
        autoInit: true,
      });

      return forge;
    }),
  ).pipe(Layer.provide(forgeLayer));

  const appLayer = Layer.mergeAll(ForgeUiRoutesLive, FormaUiRoutesLive).pipe(
    Layer.provide(seededForgeLayer),
  );
  return HttpRouter.toWebHandler(appLayer, { disableLogger: true });
};

describe("@effect-forge/forma UI routes & @effect-forge/ui integration", () => {
  it("serves GET /:owner/:repo/forma/ide with editor, file switcher, tabs, contracts, and live form previews", async () => {
    const { dispose, handler } = makeSeededApp();
    try {
      const res = await handler(new Request("http://localhost/alice/forma-forms-demo/forma/ide"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();

      expect(html).toContain("Forma IDE · alice/forma-forms-demo");
      expect(html).toContain('data-forma-file="src/forms.lisp"');
      expect(html).toContain('data-forma-file="forma.json"');
      expect(html).toContain('id="forma-editor"');
      expect(html).toContain("Run &amp; Check");
      expect(html).toContain("Commit to Branch");
      expect(html).toContain("Output &amp; Diagnostics");
      expect(html).toContain("Types &amp; Effects");
      expect(html).toContain("IR / Expanded");
      expect(html).toContain("Live Preview");
      expect(html).toContain("Employee Onboarding");
      expect(html).toContain("Workstation &amp; Equipment Request");
      expect(html).toContain("submit-form");
      expect(html).toContain("FormValidationError");

      // Switching file via query param
      const jsonFileRes = await handler(
        new Request("http://localhost/alice/forma-forms-demo/forma/ide?file=forma.json"),
      );
      expect(jsonFileRes.status).toBe(200);
      const jsonFileHtml = await jsonFileRes.text();
      expect(jsonFileHtml).toContain('data-forma-file="forma.json" data-active="true"');
    } finally {
      await dispose();
    }
  });

  it("evaluates Forma projects and ad-hoc source via POST /:owner/:repo/forma/eval", async () => {
    const { dispose, handler } = makeSeededApp();
    try {
      // 1. Evaluate repo files at default branch
      const defaultRes = await handler(
        new Request("http://localhost/alice/forma-forms-demo/forma/eval", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ref: "main" }),
        }),
      );
      expect(defaultRes.status).toBe(200);
      const defaultBody = (await defaultRes.json()) as FormaEvalResult;
      expect(defaultBody.ok).toBe(true);
      expect(defaultBody.forms.length).toBe(2);
      expect(defaultBody.contracts.some((c) => c.name === "submit-form")).toBe(true);

      // 2. Evaluate inline valid source override
      const okSourceRes = await handler(
        new Request("http://localhost/alice/forma-forms-demo/forma/eval", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            file: "src/forms.lisp",
            source: "(define answer (+ 20 22))\nanswer\n",
          }),
        }),
      );
      expect(okSourceRes.status).toBe(200);
      const okSourceBody = (await okSourceRes.json()) as FormaEvalResult;
      expect(okSourceBody.ok).toBe(true);
      expect(okSourceBody.output).toContain("42");

      // 3. Evaluate invalid source and get line/col diagnostics
      const errSourceRes = await handler(
        new Request("http://localhost/alice/forma-forms-demo/forma/eval", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            file: "src/forms.lisp",
            source: '(+ 1 "not-a-number")\n',
          }),
        }),
      );
      expect(errSourceRes.status).toBe(200);
      const errSourceBody = (await errSourceRes.json()) as FormaEvalResult;
      expect(errSourceBody.ok).toBe(false);
      expect(errSourceBody.diagnostics.length).toBeGreaterThan(0);
      expect(errSourceBody.diagnostics[0]?.line).toBeGreaterThanOrEqual(1);

      // 4. Invalid JSON returns 400
      const badJsonRes = await handler(
        new Request("http://localhost/alice/forma-forms-demo/forma/eval", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        }),
      );
      expect(badJsonRes.status).toBe(400);

      // 5. Unknown repo returns 404
      const missingRepoRes = await handler(
        new Request("http://localhost/alice/missing/forma/eval", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(missingRepoRes.status).toBe(404);
    } finally {
      await dispose();
    }
  });

  it("serves GET /:owner/:repo/forma/preview with live forms, semantic diff, and embed mode", async () => {
    const { dispose, handler } = makeSeededApp();
    try {
      // Direct preview on main
      const mainRes = await handler(
        new Request("http://localhost/alice/forma-forms-demo/forma/preview"),
      );
      expect(mainRes.status).toBe(200);
      const mainHtml = await mainRes.text();
      expect(mainHtml).toContain("Forma Preview · alice/forma-forms-demo");
      expect(mainHtml).toContain("Live Form Previews");
      expect(mainHtml).toContain("Employee Onboarding");
      expect(mainHtml).toContain("Contracts &amp; Effects");

      // Semantic diff comparing feature branch vs main
      const diffRes = await handler(
        new Request(
          "http://localhost/alice/forma-forms-demo/forma/preview?ref=add-asset-tag&base=main",
        ),
      );
      expect(diffRes.status).toBe(200);
      const diffHtml = await diffRes.text();
      expect(diffHtml).toContain("Semantic Diff (main → add-asset-tag)");
      expect(diffHtml).toContain("asset_tag");

      // Embed mode omits outer navbar chrome
      const embedRes = await handler(
        new Request(
          "http://localhost/alice/forma-forms-demo/forma/preview?ref=add-asset-tag&base=main&embed=1",
        ),
      );
      expect(embedRes.status).toBe(200);
      const embedHtml = await embedRes.text();
      expect(embedHtml).toContain("ef-forma-embed-body");
      expect(embedHtml).toContain("Semantic Diff (main → add-asset-tag)");
      expect(embedHtml).not.toContain("SSR powered by effect/ui + StyleX");
    } finally {
      await dispose();
    }
  });

  it("commits edits from POST /:owner/:repo/forma/commit back to the repo branch", async () => {
    const { dispose, handler } = makeSeededApp();
    try {
      const formBody = new URLSearchParams({
        file: "src/forms.lisp",
        branch: "ide-edit",
        message: "Commit from Forma IDE",
        content: "(define x 99)\nx\n",
      });
      const commitRes = await handler(
        new Request("http://localhost/alice/forma-forms-demo/forma/commit", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: formBody.toString(),
        }),
      );
      expect(commitRes.status).toBe(303);
      expect(commitRes.headers.get("location")).toBe(
        "/alice/forma-forms-demo/forma/ide?ref=ide-edit&file=src%2Fforms.lisp&committed=1",
      );

      const ideAfter = await handler(
        new Request(
          "http://localhost/alice/forma-forms-demo/forma/ide?ref=ide-edit&file=src%2Fforms.lisp&committed=1",
        ),
      );
      expect(ideAfter.status).toBe(200);
      const html = await ideAfter.text();
      expect(html).toContain("Committed");
      expect(html).toContain("(define x 99)");
    } finally {
      await dispose();
    }
  });

  it("integrates Forma IDE / Preview links into Repo overview, PR detail, and New Repo template selector", async () => {
    const { dispose, handler } = makeSeededApp();
    try {
      // Forma repo shows Forma IDE & Forma Preview tabs
      const formaRepoRes = await handler(new Request("http://localhost/alice/forma-forms-demo"));
      expect(formaRepoRes.status).toBe(200);
      const formaRepoHtml = await formaRepoRes.text();
      expect(formaRepoHtml).toContain('href="/alice/forma-forms-demo/forma/ide"');
      expect(formaRepoHtml).toContain('href="/alice/forma-forms-demo/forma/preview"');

      // Plain repo does NOT show Forma tabs
      const plainRepoRes = await handler(new Request("http://localhost/alice/plain-repo"));
      expect(plainRepoRes.status).toBe(200);
      const plainRepoHtml = await plainRepoRes.text();
      expect(plainRepoHtml).not.toContain("/forma/ide");

      // PR detail on Forma repo embeds Forma Preview & Semantic Diff
      const prRes = await handler(new Request("http://localhost/alice/forma-forms-demo/pulls/1"));
      expect(prRes.status).toBe(200);
      const prHtml = await prRes.text();
      expect(prHtml).toContain("Forma Preview &amp; Semantic Diff");
      expect(prHtml).toContain(
        "/alice/forma-forms-demo/forma/preview?ref=add-asset-tag&amp;base=main&amp;embed=1",
      );

      // New Repo form shows starter template options
      const newRepoRes = await handler(new Request("http://localhost/new"));
      expect(newRepoRes.status).toBe(200);
      const newRepoHtml = await newRepoRes.text();
      expect(newRepoHtml).toContain('name="template"');
      expect(newRepoHtml).toContain("Forma Starter");
      expect(newRepoHtml).toContain("Forma Forms");

      // Creating a repo with Forma Starter initializes forma.json and redirects to Forma IDE
      const createRes = await handler(
        new Request("http://localhost/new", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            owner: "alice",
            name: "my-forma-app",
            template: "forma-starter",
            autoInit: "on",
          }).toString(),
        }),
      );
      expect(createRes.status).toBe(303);
      expect(createRes.headers.get("location")).toBe("/alice/my-forma-app/forma/ide");
    } finally {
      await dispose();
    }
  });
});
