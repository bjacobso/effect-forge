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
import { HttpRouter, HttpServerResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
  BlobPageComponent,
  CommitsPageComponent,
  computeUnifiedDiff,
  ForgeUiRoutesLive,
  HomePageComponent,
  makeForgeUiRoutes,
  renderPage,
} from "../src/index.js";

const makeTestForgeLayer = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  return ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );
};

describe("@effect-forge/ui SSR components", () => {
  it("renders HomePageComponent with users, repositories, and dark/light CSS", async () => {
    const html = await Effect.runPromise(
      renderPage(HomePageComponent, {
        users: [
          {
            id: "u1",
            username: "ada",
            email: "ada@example.com",
            displayName: "Ada Lovelace",
            isAdmin: true,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
        repositories: [
          {
            id: "r1",
            owner: "ada",
            name: "engine",
            description: "Analytical engine in Effect",
            defaultBranch: "main",
            isPrivate: false,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<title data-eui>Explore · effect-forge</title>");
    expect(html).toContain("prefers-color-scheme: light");
    expect(html).toContain('data-theme="light"');
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("@ada");
    expect(html).toContain("Admin");
    expect(html).toContain('href="/ada/engine"');
    expect(html).toContain("Analytical engine in Effect");
  });

  it("renders BlobPageComponent with line numbers and binary fallback", async () => {
    const repo = {
      id: "r1",
      owner: "ada",
      name: "engine",
      description: "",
      defaultBranch: "main",
      isPrivate: false,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const textHtml = await Effect.runPromise(
      renderPage(BlobPageComponent, {
        repo,
        ref: "main",
        filePath: "src/index.ts",
        branches: ["main", "dev"],
        content: "export const x = 1;\nexport const y = 2;\n",
        isBinary: false,
        byteLength: 40,
      }),
    );

    expect(textHtml).toContain('id="L1"');
    expect(textHtml).toContain('id="L2"');
    const plainText = textHtml.replace(/<[^>]+>/g, "");
    expect(plainText).toContain("export const x = 1;");
    expect(plainText).toContain("export const y = 2;");
    expect(textHtml).toContain("2 lines · 40 B");

    const binHtml = await Effect.runPromise(
      renderPage(BlobPageComponent, {
        repo,
        ref: "main",
        filePath: "logo.png",
        branches: ["main"],
        content: "",
        isBinary: true,
        byteLength: 256,
      }),
    );

    expect(binHtml).toContain("Binary file (256 bytes) cannot be displayed inline.");
  });

  it("renders CommitsPageComponent with unified diff +/- highlighting", async () => {
    const diff = computeUnifiedDiff(
      "hello.txt",
      "line1\nold line\nline3\n",
      "line1\nnew line\nline3\n",
    );
    const html = await Effect.runPromise(
      renderPage(CommitsPageComponent, {
        repo: {
          id: "r1",
          owner: "ada",
          name: "engine",
          description: "",
          defaultBranch: "main",
          isPrivate: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        ref: "main",
        branches: ["main"],
        commits: [
          {
            oid: "1234567890abcdef1234567890abcdef12345678",
            tree: "abcdef1234567890abcdef1234567890abcdef12",
            parents: [],
            authorName: "Ada",
            authorEmail: "ada@example.com",
            authorTimestamp: 1_700_000_000,
            message: "Update greeting\n",
          },
        ],
        selectedDiffOid: "1234567890abcdef1234567890abcdef12345678",
        diffFiles: [{ path: "hello.txt", status: "modified", unifiedDiff: diff }],
      }),
    );

    expect(html).toContain("Update greeting");
    expect(html).toContain('data-line="hunk"');
    expect(html).toContain('data-line="del"');
    expect(html).toContain('data-line="add"');
    expect(html).toContain("old line");
    expect(html).toContain("new line");
  });
});

describe("ForgeUiRoutesLive HTTP SSR routes", () => {
  it("serves home, repo, tree, blob, commits+diff, issues, pulls, merge, and does not shadow API/Git routes", async () => {
    const forgeLayer = makeTestForgeLayer();

    // Seed repository, branches, commits, issues, comments, and PR inside a shared ForgeService layer
    const seededForgeLayer = Layer.effect(
      ForgeService,
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        yield* forge.createUser({
          username: "alice",
          email: "alice@example.com",
          displayName: "Alice",
        });
        yield* forge.createRepo({
          owner: "alice",
          name: "demo",
          description: "Demo Effect repository",
          autoInit: true,
        });
        const author = {
          name: "Alice",
          email: "alice@example.com",
          timestamp: 1_700_000_100,
          timezone: "+0000",
        };
        yield* forge.commitFiles("alice", "demo", {
          branch: "main",
          files: {
            "src/greet.ts": "export const greet = () => 'hello';\n",
          },
          author,
          message: "Add greet module\n",
        });
        yield* forge.commitFiles("alice", "demo", {
          branch: "feature",
          files: {
            "README.md": "# demo\n\nUpdated readme on feature branch.\n",
            "src/greet.ts": "export const greet = () => 'hello world';\n",
            "src/feature.ts": "export const feature = true;\n",
          },
          author: { ...author, timestamp: 1_700_000_200 },
          message: "Implement feature branch\n",
        });
        const issue = yield* forge.createIssue("alice", "demo", {
          title: "Improve docs",
          body: "Please add **usage** examples.",
          authorUsername: "alice",
          labels: ["docs"],
        });
        yield* forge.addComment("alice", "demo", "issue", issue.number, "alice", "Working on it!");
        const pr = yield* forge.createPullRequest("alice", "demo", {
          title: "Add feature module",
          body: "Adds `src/feature.ts` and updates greet.",
          authorUsername: "alice",
          headRef: "feature",
          baseRef: "main",
        });
        yield* forge.addComment("alice", "demo", "pull", pr.number, "alice", "LGTM!");
        return forge;
      }),
    ).pipe(Layer.provide(forgeLayer));

    // Stub API + Git Smart HTTP routes to verify zero shadowing
    const apiAndGitStubRoutes = HttpRouter.use((router) =>
      Effect.gen(function* () {
        yield* router.add(
          "GET",
          "/api/v1/version",
          HttpServerResponse.jsonUnsafe({ name: "effect-forge", version: "0.1.0" }),
        );
        yield* router.add(
          "GET",
          "/:owner/:repo/info/refs",
          HttpServerResponse.text("smart-http-refs"),
        );
        yield* router.add(
          "POST",
          "/:owner/:repo/git-upload-pack",
          HttpServerResponse.text("smart-http-upload"),
        );
        yield* router.add(
          "POST",
          "/:owner/:repo/git-receive-pack",
          HttpServerResponse.text("smart-http-receive"),
        );
      }),
    );

    const appLayer = Layer.mergeAll(ForgeUiRoutesLive, apiAndGitStubRoutes).pipe(
      Layer.provide(seededForgeLayer),
    );

    const { dispose, handler } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });

    try {
      // 0. Design System Zoo (/ui)
      const zooRes = await handler(new Request("http://localhost/ui"));
      expect(zooRes.status).toBe(200);
      expect(zooRes.headers.get("content-type")).toContain("text/html");
      const zooHtml = await zooRes.text();
      expect(zooHtml).toContain("theme-toggle");
      expect(zooHtml).toContain("rune-diff-view");

      // 1. Home page
      const homeRes = await handler(new Request("http://localhost/"));
      expect(homeRes.status).toBe(200);
      expect(homeRes.headers.get("content-type")).toContain("text/html");
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain("alice / demo");
      expect(homeHtml).toContain("Demo Effect repository");

      // 2. Repo overview + root tree + README
      const repoRes = await handler(new Request("http://localhost/alice/demo"));
      expect(repoRes.status).toBe(200);
      const repoHtml = await repoRes.text();
      expect(repoHtml).toContain("README.md");
      expect(repoHtml).toContain("src/");
      expect(repoHtml).toContain("Demo Effect repository");
      expect(repoHtml).toContain("feature");

      // 3. Tree browser with ?path=src
      const treeRes = await handler(new Request("http://localhost/alice/demo/tree/main?path=src"));
      expect(treeRes.status).toBe(200);
      const treeHtml = await treeRes.text();
      expect(treeHtml).toContain("greet.ts");
      expect(treeHtml).toContain("..");

      // 4. Blob viewer with line numbers
      const blobRes = await handler(
        new Request("http://localhost/alice/demo/blob/main?path=src/greet.ts"),
      );
      expect(blobRes.status).toBe(200);
      const blobHtml = await blobRes.text();
      expect(blobHtml).toContain('id="L1"');
      expect(blobHtml.replace(/<[^>]+>/g, "")).toContain("export const greet = () =&gt; 'hello';");

      // Missing ?path= returns 400 HTML
      const badBlobRes = await handler(new Request("http://localhost/alice/demo/blob/main"));
      expect(badBlobRes.status).toBe(400);

      // 5. Commits log + inline diff
      const commitsRes = await handler(new Request("http://localhost/alice/demo/commits/main"));
      expect(commitsRes.status).toBe(200);
      const commitsHtml = await commitsRes.text();
      expect(commitsHtml).toContain("Add greet module");
      expect(commitsHtml).toContain("Initial commit");

      const diffMatch = commitsHtml.match(/\?diff=([0-9a-f]{40})/);
      expect(diffMatch).toBeTruthy();
      const diffRes = await handler(
        new Request(`http://localhost/alice/demo/commits/main?diff=${diffMatch![1]}`),
      );
      expect(diffRes.status).toBe(200);
      const diffHtml = await diffRes.text();
      expect(diffHtml).toContain('data-line="add"');
      expect(diffHtml).toContain("src/greet.ts");

      // 6. Issues list & detail with comments
      const issuesRes = await handler(new Request("http://localhost/alice/demo/issues?state=open"));
      expect(issuesRes.status).toBe(200);
      const issuesHtml = await issuesRes.text();
      expect(issuesHtml).toMatch(/#1 <\/span>Improve docs/);
      expect(issuesHtml).toContain("docs");

      const issueDetailRes = await handler(new Request("http://localhost/alice/demo/issues/1"));
      expect(issueDetailRes.status).toBe(200);
      const issueDetailHtml = await issueDetailRes.text();
      expect(issueDetailHtml).toContain("Improve docs");
      expect(issueDetailHtml).toContain("<strong>usage</strong>");
      expect(issueDetailHtml).toContain("Working on it!");

      // 7. Pull Requests list, detail, diff, merge form & merge action
      const pullsRes = await handler(new Request("http://localhost/alice/demo/pulls"));
      expect(pullsRes.status).toBe(200);
      const pullsHtml = await pullsRes.text();
      expect(pullsHtml).toMatch(/#2 <\/span>Add feature module/);
      expect(pullsHtml).toContain("feature → main");

      const pullDetailRes = await handler(new Request("http://localhost/alice/demo/pulls/2"));
      expect(pullDetailRes.status).toBe(200);
      const pullDetailHtml = await pullDetailRes.text();
      expect(pullDetailHtml).toContain("Merge Pull Request");
      expect(pullDetailHtml).toContain('action="/alice/demo/pulls/2/merge"');
      expect(pullDetailHtml).toContain("LGTM!");
      expect(pullDetailHtml).toContain("rune-diff-view");
      expect(pullDetailHtml).toContain('data-diff-mode="split"');

      const mergeRes = await handler(
        new Request("http://localhost/alice/demo/pulls/2/merge", { method: "POST" }),
      );
      expect(mergeRes.status).toBe(303);
      expect(mergeRes.headers.get("location")).toBe("/alice/demo/pulls/2");

      const mergedPrRes = await handler(new Request("http://localhost/alice/demo/pulls/2"));
      expect(mergedPrRes.status).toBe(200);
      const mergedPrHtml = await mergedPrRes.text();
      expect(mergedPrHtml).toContain("Merged");
      expect(mergedPrHtml).not.toContain('action="/alice/demo/pulls/2/merge"');

      // 8. 404 HTML page for nonexistent repo
      const notFoundRes = await handler(new Request("http://localhost/alice/does-not-exist"));
      expect(notFoundRes.status).toBe(404);
      expect(await notFoundRes.text()).toContain("404 · Not Found");

      // 9. API & Git Smart HTTP routes are NOT shadowed
      const apiVersionRes = await handler(new Request("http://localhost/api/v1/version"));
      expect(apiVersionRes.status).toBe(200);
      expect(await apiVersionRes.json()).toEqual({ name: "effect-forge", version: "0.1.0" });

      const refsRes = await handler(
        new Request("http://localhost/alice/demo/info/refs?service=git-upload-pack"),
      );
      expect(refsRes.status).toBe(200);
      expect(await refsRes.text()).toBe("smart-http-refs");

      const uploadRes = await handler(
        new Request("http://localhost/alice/demo/git-upload-pack", { method: "POST" }),
      );
      expect(uploadRes.status).toBe(200);
      expect(await uploadRes.text()).toBe("smart-http-upload");

      const receiveRes = await handler(
        new Request("http://localhost/alice/demo/git-receive-pack", { method: "POST" }),
      );
      expect(receiveRes.status).toBe(200);
      expect(await receiveRes.text()).toBe("smart-http-receive");
    } finally {
      await dispose();
    }
  });

  it("supports mounting the explorer at /explore via makeForgeUiRoutes({ homePath: '/explore' }) without shadowing GET /", async () => {
    const forgeLayer = makeTestForgeLayer();
    const seededForgeLayer = Layer.effect(
      ForgeService,
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        yield* forge.createUser({ username: "demo", email: "demo@effect-forge.dev" });
        yield* forge.createRepo({ owner: "demo", name: "effect-forge", autoInit: true });
        return forge;
      }),
    ).pipe(Layer.provide(forgeLayer));

    const landingRoute = HttpRouter.use((router) =>
      router.add("GET", "/", HttpServerResponse.text("custom-landing-page")),
    );

    const appLayer = Layer.mergeAll(landingRoute, makeForgeUiRoutes({ homePath: "/explore" })).pipe(
      Layer.provide(seededForgeLayer),
    );

    const { dispose, handler } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });

    try {
      const rootRes = await handler(new Request("http://localhost/"));
      expect(rootRes.status).toBe(200);
      expect(await rootRes.text()).toBe("custom-landing-page");

      const exploreRes = await handler(new Request("http://localhost/explore"));
      expect(exploreRes.status).toBe(200);
      const exploreHtml = await exploreRes.text();
      expect(exploreHtml).toContain("demo / effect-forge");

      const repoRes = await handler(new Request("http://localhost/demo/effect-forge"));
      expect(repoRes.status).toBe(200);
      expect(await repoRes.text()).toContain("README.md");
    } finally {
      await dispose();
    }
  });
});
