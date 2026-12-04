import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  makeD1CollaborationStoreLayer,
  makeD1MetadataStoreLayer,
  makeSqlGitRefStoreLayer,
  migrateD1CollabSchema,
  migrateD1Schema,
} from "@effect-forge/cloudflare";
import {
  ForgeServiceLive,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { PureTsGitBackendLive } from "@effect-forge/git";
import { ForgeUiRoutesLive } from "@effect-forge/ui";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeNodeFsBlobStoreLayer,
  makeNodeFsGitObjectStoreLayer,
  makeNodeSqliteD1,
  makeNodeSqliteSqlStorage,
  type RunningForgeServer,
  startNodeForgeServer,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: Array<string> = [];

const makeTempDir = async (prefix: string) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

interface PersistentInstance {
  readonly server: RunningForgeServer;
  readonly shutdown: () => Promise<void>;
}

const startPersistentForge = async (dataDir: string): Promise<PersistentInstance> => {
  const d1 = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
  const refs = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));

  await Effect.runPromise(Effect.all([migrateD1Schema(d1.db), migrateD1CollabSchema(d1.db)]));

  const metadataLayer = makeD1MetadataStoreLayer(d1.db);
  const collabLayer = makeD1CollaborationStoreLayer(d1.db);
  const blobLayer = makeNodeFsBlobStoreLayer(path.join(dataDir, "blobs"));
  const gitBackendLayer = PureTsGitBackendLive.pipe(
    Layer.provide(
      Layer.merge(
        makeNodeFsGitObjectStoreLayer(path.join(dataDir, "objects")),
        makeSqlGitRefStoreLayer(refs.storage),
      ),
    ),
  );
  const authLayer = TokenAuthServiceLive.pipe(Layer.provide(metadataLayer));

  const forgeLayer = ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        metadataLayer,
        collabLayer,
        gitBackendLayer,
        NoopWebhookDispatcherLive,
        authLayer,
        blobLayer,
      ),
    ),
  );

  const appLayer = Layer.mergeAll(forgeLayer, gitBackendLayer, authLayer, blobLayer);
  const server = await startNodeForgeServer(appLayer, { extraRoutes: ForgeUiRoutesLive });

  return {
    server,
    shutdown: async () => {
      await server.close();
      d1.close();
      refs.close();
    },
  };
};

describe("On-disk SQLite + FS persistence & Protocol v2 E2E", () => {
  it("survives full server restart across git push, Protocol v2 clone, REST API, and UI", async () => {
    const dataDir = await makeTempDir("ef-persist-data-");

    // --- Boot #1 ---
    const instance1 = await startPersistentForge(dataDir);
    let issueNumber = 0;
    let prNumber = 0;

    try {
      const baseUrl = instance1.server.url;

      // 1. Create user & repository
      const userRes = await fetch(`${baseUrl}/api/v1/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "alice",
          email: "alice@example.com",
          displayName: "Alice",
        }),
      });
      expect(userRes.status).toBe(201);

      const repoRes = await fetch(`${baseUrl}/api/v1/repos`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: "alice",
          name: "persistent-repo",
          description: "Persisted across restarts",
          autoInit: true,
        }),
      });
      expect(repoRes.status).toBe(201);

      const remoteUrl = `${baseUrl}/alice/persistent-repo.git`;

      // 2. Real git clone, commit, and push on main + feature branch
      const workDir = await makeTempDir("ef-work-");
      await execFileAsync("git", ["clone", remoteUrl, workDir]);
      await execFileAsync("git", ["config", "user.name", "Alice"], { cwd: workDir });
      await execFileAsync("git", ["config", "user.email", "alice@example.com"], { cwd: workDir });

      await fs.writeFile(path.join(workDir, "hello.ts"), 'export const hello = "persisted";\n');
      await execFileAsync("git", ["add", "hello.ts"], { cwd: workDir });
      await execFileAsync("git", ["commit", "-m", "Add hello.ts"], { cwd: workDir });
      await execFileAsync("git", ["push", "origin", "main"], { cwd: workDir });

      // Push a feature branch for the PR
      await execFileAsync("git", ["checkout", "-b", "feat/v2"], { cwd: workDir });
      await fs.writeFile(path.join(workDir, "feature.ts"), "export const v2 = true;\n");
      await execFileAsync("git", ["add", "feature.ts"], { cwd: workDir });
      await execFileAsync("git", ["commit", "-m", "Add feature.ts"], { cwd: workDir });
      await execFileAsync("git", ["push", "origin", "feat/v2"], { cwd: workDir });

      // 3. Real git Protocol v2 clone!
      const v2CloneDir = await makeTempDir("ef-v2-clone-");
      await execFileAsync("git", ["-c", "protocol.version=2", "clone", remoteUrl, v2CloneDir]);
      const v2Hello = await fs.readFile(path.join(v2CloneDir, "hello.ts"), "utf8");
      expect(v2Hello).toBe('export const hello = "persisted";\n');

      // 4. Create issue + comment + PR + PR review
      const issueRes = await fetch(`${baseUrl}/api/v1/repos/alice/persistent-repo/issues`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Verify restart persistence",
          body: "Should survive server restart",
          authorUsername: "alice",
          labels: ["persistence"],
        }),
      });
      expect(issueRes.status).toBe(201);
      const issue = (await issueRes.json()) as { number: number };
      issueNumber = issue.number;

      const commentRes = await fetch(
        `${baseUrl}/api/v1/repos/alice/persistent-repo/issues/${issueNumber}/comments`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            authorUsername: "alice",
            body: "Persisted issue comment",
          }),
        },
      );
      expect(commentRes.status).toBe(201);

      const prRes = await fetch(`${baseUrl}/api/v1/repos/alice/persistent-repo/pulls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Add feature.ts",
          body: "PR for persistence test",
          authorUsername: "alice",
          headRef: "feat/v2",
          baseRef: "main",
        }),
      });
      expect(prRes.status).toBe(201);
      const pr = (await prRes.json()) as { number: number };
      prNumber = pr.number;

      const reviewRes = await fetch(
        `${baseUrl}/api/v1/repos/alice/persistent-repo/pulls/${prNumber}/reviews`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            authorUsername: "alice",
            state: "approved",
            body: "LGTM across restarts!",
          }),
        },
      );
      expect(reviewRes.status).toBe(201);
    } finally {
      // Completely shut down server #1 and close all SQLite handles
      await instance1.shutdown();
    }

    // --- Boot #2 pointing at the exact same on-disk dataDir ---
    const instance2 = await startPersistentForge(dataDir);
    try {
      const baseUrl = instance2.server.url;
      const remoteUrl = `${baseUrl}/alice/persistent-repo.git`;

      // 1. Fresh git clone (Protocol v2) gets the pushed commit from before restart
      const postRestartClone = await makeTempDir("ef-post-restart-");
      await execFileAsync("git", [
        "-c",
        "protocol.version=2",
        "clone",
        remoteUrl,
        postRestartClone,
      ]);
      const helloContent = await fs.readFile(path.join(postRestartClone, "hello.ts"), "utf8");
      expect(helloContent).toBe('export const hello = "persisted";\n');

      // 2. REST API returns persisted repo, issue, comment, and PR review
      const repoRes = await fetch(`${baseUrl}/api/v1/repos/alice/persistent-repo`);
      expect(repoRes.status).toBe(200);
      const repoJson = (await repoRes.json()) as { name: string; description: string };
      expect(repoJson.name).toBe("persistent-repo");
      expect(repoJson.description).toBe("Persisted across restarts");

      const issueRes = await fetch(
        `${baseUrl}/api/v1/repos/alice/persistent-repo/issues/${issueNumber}`,
      );
      expect(issueRes.status).toBe(200);
      const issueJson = (await issueRes.json()) as { title: string };
      expect(issueJson.title).toBe("Verify restart persistence");

      const commentsRes = await fetch(
        `${baseUrl}/api/v1/repos/alice/persistent-repo/issues/${issueNumber}/comments`,
      );
      expect(commentsRes.status).toBe(200);
      const commentsJson = (await commentsRes.json()) as ReadonlyArray<{ body: string }>;
      expect(commentsJson.some((c) => c.body === "Persisted issue comment")).toBe(true);

      const reviewsRes = await fetch(
        `${baseUrl}/api/v1/repos/alice/persistent-repo/pulls/${prNumber}/reviews`,
      );
      expect(reviewsRes.status).toBe(200);
      const reviewsJson = (await reviewsRes.json()) as ReadonlyArray<{
        state: string;
        body: string;
      }>;
      expect(reviewsJson).toHaveLength(1);
      expect(reviewsJson[0]?.state).toBe("approved");
      expect(reviewsJson[0]?.body).toBe("LGTM across restarts!");

      // 3. UI GET / returns 200 HTML with the persisted repo
      const uiRes = await fetch(`${baseUrl}/`);
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get("content-type")).toContain("text/html");
      const html = await uiRes.text();
      expect(html).toContain("persistent-repo");
    } finally {
      await instance2.shutdown();
    }
  });
});
