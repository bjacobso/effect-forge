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
import {
  ForgeUiRoutesLive,
  makeSessionSecretLayer,
  SESSION_COOKIE_NAME,
  signSessionToken,
  verifySessionToken,
} from "../src/index.js";

const formRequest = (url: string, fields: Record<string, string>, cookie?: string): Request => {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
  };
  if (cookie) headers.cookie = cookie;
  return new Request(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
  });
};

const extractCookiePair = (setCookie: string | null): string => {
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
};

const makeSeededHandler = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const forgeLayer = ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );

  const seededForgeLayer = Layer.effect(
    ForgeService,
    Effect.gen(function* () {
      const forge = yield* ForgeService;
      yield* forge.createUser({
        username: "alice",
        email: "alice@example.com",
        displayName: "Alice",
      });
      yield* forge.createUser({
        username: "bob",
        email: "bob@example.com",
        displayName: "Bob",
      });
      yield* forge.createRepo({
        owner: "alice",
        name: "starter",
        description: "Starter repo",
        autoInit: true,
      });
      yield* forge.commitFiles("alice", "starter", {
        branch: "feature-ui",
        files: {
          "README.md": "# starter\n\nFeature branch readme.\n",
          "src/app.ts": "export const app = 'v1';\n",
        },
        author: {
          name: "Alice",
          email: "alice@example.com",
          timestamp: 1_700_000_000,
          timezone: "+0000",
        },
        message: "Add app on feature-ui\n",
      });
      yield* forge.createPullRequest("alice", "starter", {
        title: "Introduce app module",
        body: "Adds `src/app.ts`.",
        authorUsername: "alice",
        headRef: "feature-ui",
        baseRef: "main",
      });
      return forge;
    }),
  ).pipe(Layer.provide(forgeLayer));

  const appLayer = ForgeUiRoutesLive.pipe(
    Layer.provide(Layer.mergeAll(seededForgeLayer, makeSessionSecretLayer("test-secret-key"))),
  );

  return HttpRouter.toWebHandler(appLayer, { disableLogger: true });
};

describe("@effect-forge/ui interactive flows & cookie sessions", () => {
  it("signs and verifies session cookies and rejects tampered tokens", async () => {
    const token = await Effect.runPromise(signSessionToken("alice", "my-secret"));
    const verified = await Effect.runPromise(verifySessionToken(token, "my-secret"));
    expect(verified).toBe("alice");

    const wrongSecret = await Effect.runPromise(verifySessionToken(token, "other-secret"));
    expect(wrongSecret).toBeNull();

    const tampered = await Effect.runPromise(
      verifySessionToken(token.replace("alice", "bob"), "my-secret"),
    );
    expect(tampered).toBeNull();
  });

  it("handles login, signed-in nav state, and logout", async () => {
    const { dispose, handler } = makeSeededHandler();
    try {
      const loginPageRes = await handler(new Request("http://localhost/login"));
      expect(loginPageRes.status).toBe(200);
      expect(await loginPageRes.text()).toContain("Sign in to effect-forge");

      // Invalid user returns 400 with error message
      const badLoginRes = await handler(
        formRequest("http://localhost/login", { username: "nobody" }),
      );
      expect(badLoginRes.status).toBe(400);
      expect(await badLoginRes.text()).toContain("not found");

      // Valid user sets signed ef_session cookie and redirects to /
      const loginRes = await handler(formRequest("http://localhost/login", { username: "alice" }));
      expect(loginRes.status).toBe(303);
      expect(loginRes.headers.get("location")).toBe("/");
      const setCookie = loginRes.headers.get("set-cookie");
      expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
      expect(setCookie).toContain("HttpOnly");
      const cookieHeader = extractCookiePair(setCookie);

      // Home page shows signed-in user and Sign Out button
      const homeRes = await handler(
        new Request("http://localhost/", { headers: { cookie: cookieHeader } }),
      );
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain("@alice");
      expect(homeHtml).toContain("Sign Out");

      // Logout clears ef_session cookie
      const logoutRes = await handler(
        new Request("http://localhost/logout", {
          method: "POST",
          headers: { cookie: cookieHeader },
        }),
      );
      expect(logoutRes.status).toBe(303);
      expect(logoutRes.headers.get("location")).toBe("/");
      expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
    } finally {
      await dispose();
    }
  });

  it("creates a repository via GET /new and POST /new", async () => {
    const { dispose, handler } = makeSeededHandler();
    try {
      const loginRes = await handler(formRequest("http://localhost/login", { username: "alice" }));
      const cookie = extractCookiePair(loginRes.headers.get("set-cookie"));

      const newFormRes = await handler(
        new Request("http://localhost/new", { headers: { cookie } }),
      );
      expect(newFormRes.status).toBe(200);
      expect(await newFormRes.text()).toContain("Create a new repository");

      const createRes = await handler(
        formRequest(
          "http://localhost/new",
          {
            owner: "alice",
            name: "web-created",
            description: "Created via HTML form",
            defaultBranch: "main",
            autoInit: "on",
          },
          cookie,
        ),
      );
      expect(createRes.status).toBe(303);
      expect(createRes.headers.get("location")).toBe("/alice/web-created");

      const repoRes = await handler(
        new Request("http://localhost/alice/web-created", { headers: { cookie } }),
      );
      expect(repoRes.status).toBe(200);
      const repoHtml = await repoRes.text();
      expect(repoHtml).toContain("Created via HTML form");
      expect(repoHtml).toContain("README.md");
    } finally {
      await dispose();
    }
  });

  it("creates, comments on, and closes/reopens an issue via form POSTs", async () => {
    const { dispose, handler } = makeSeededHandler();
    try {
      const loginRes = await handler(formRequest("http://localhost/login", { username: "bob" }));
      const cookie = extractCookiePair(loginRes.headers.get("set-cookie"));

      const newIssuePage = await handler(
        new Request("http://localhost/alice/starter/issues/new", { headers: { cookie } }),
      );
      expect(newIssuePage.status).toBe(200);
      expect(await newIssuePage.text()).toContain("Open a new issue");

      const createIssueRes = await handler(
        formRequest(
          "http://localhost/alice/starter/issues/new",
          {
            title: "Add dark mode toggle",
            body: "Would love a **manual** toggle.",
            labels: "ui, enhancement",
          },
          cookie,
        ),
      );
      expect(createIssueRes.status).toBe(303);
      const issueLocation = createIssueRes.headers.get("location");
      expect(issueLocation).toMatch(/^\/alice\/starter\/issues\/\d+$/);

      // Add a comment
      const commentRes = await handler(
        formRequest(
          `http://localhost${issueLocation}/comments`,
          { body: "I can help with this!" },
          cookie,
        ),
      );
      expect(commentRes.status).toBe(303);
      expect(commentRes.headers.get("location")).toBe(issueLocation);

      // Close the issue
      const closeRes = await handler(
        formRequest(`http://localhost${issueLocation}/state`, { state: "closed" }, cookie),
      );
      expect(closeRes.status).toBe(303);

      const detailRes = await handler(
        new Request(`http://localhost${issueLocation}`, { headers: { cookie } }),
      );
      expect(detailRes.status).toBe(200);
      const detailHtml = await detailRes.text();
      expect(detailHtml).toContain("Add dark mode toggle");
      expect(detailHtml).toContain("I can help with this!");
      expect(detailHtml).toContain('data-tone="danger"');
      expect(detailHtml).toContain("Reopen Issue");
    } finally {
      await dispose();
    }
  });

  it("submits a pull request review and renders it on PR detail", async () => {
    const { dispose, handler } = makeSeededHandler();
    try {
      const loginRes = await handler(formRequest("http://localhost/login", { username: "bob" }));
      const cookie = extractCookiePair(loginRes.headers.get("set-cookie"));

      const reviewRes = await handler(
        formRequest(
          "http://localhost/alice/starter/pulls/1/reviews",
          { state: "approved", body: "Ship it!" },
          cookie,
        ),
      );
      expect(reviewRes.status).toBe(303);
      expect(reviewRes.headers.get("location")).toBe("/alice/starter/pulls/1");

      const prDetailRes = await handler(
        new Request("http://localhost/alice/starter/pulls/1", { headers: { cookie } }),
      );
      expect(prDetailRes.status).toBe(200);
      const prHtml = await prDetailRes.text();
      expect(prHtml).toMatch(/Reviews<span[^>]*>1<\/span>/);
      expect(prHtml).toContain("@bob");
      expect(prHtml).toContain("approved");
      expect(prHtml).toContain("Ship it!");
    } finally {
      await dispose();
    }
  });

  it("edits a file in-browser via GET/POST /edit/:ref and commits to Git", async () => {
    const { dispose, handler } = makeSeededHandler();
    try {
      const loginRes = await handler(formRequest("http://localhost/login", { username: "alice" }));
      const cookie = extractCookiePair(loginRes.headers.get("set-cookie"));

      // Blob page links to Edit File
      const blobBeforeRes = await handler(
        new Request("http://localhost/alice/starter/blob/main?path=README.md", {
          headers: { cookie },
        }),
      );
      expect(blobBeforeRes.status).toBe(200);
      expect(await blobBeforeRes.text()).toContain("/alice/starter/edit/main?path=README.md");

      // Load edit page
      const editPageRes = await handler(
        new Request("http://localhost/alice/starter/edit/main?path=README.md", {
          headers: { cookie },
        }),
      );
      expect(editPageRes.status).toBe(200);
      expect(await editPageRes.text()).toContain("Editing README.md on main");

      // Submit edited content
      const updatedContent = "# starter\n\nEdited directly in effect/ui!\n";
      const commitRes = await handler(
        formRequest(
          "http://localhost/alice/starter/edit/main",
          {
            path: "README.md",
            content: updatedContent,
            message: "Update README via web editor",
          },
          cookie,
        ),
      );
      expect(commitRes.status).toBe(303);
      expect(commitRes.headers.get("location")).toBe("/alice/starter/blob/main?path=README.md");

      // Blob page now reflects the committed edit
      const blobAfterRes = await handler(
        new Request("http://localhost/alice/starter/blob/main?path=README.md", {
          headers: { cookie },
        }),
      );
      expect(blobAfterRes.status).toBe(200);
      expect((await blobAfterRes.text()).replace(/<[^>]+>/g, "")).toContain(
        "Edited directly in effect/ui!",
      );

      // Commit log includes the new commit message
      const commitsRes = await handler(
        new Request("http://localhost/alice/starter/commits/main", { headers: { cookie } }),
      );
      expect(commitsRes.status).toBe(200);
      expect(await commitsRes.text()).toContain("Update README via web editor");
    } finally {
      await dispose();
    }
  });
});
