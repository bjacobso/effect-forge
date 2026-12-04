import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  ForgeServiceLive,
  InMemoryMetadataStoreLive,
  NoopWebhookDispatcherLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { startNodeForgeServer } from "../src/index.js";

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

describe("E2E real git clone & push over pure-TS Smart HTTP", () => {
  it("supports real git clone, commit, push, re-clone, and REST API browsing", async () => {
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          InMemoryMetadataStoreLive,
          PureTsGitBackendLive.pipe(
            Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
          ),
          NoopWebhookDispatcherLive,
        ),
      ),
    );

    const server = await startNodeForgeServer(forgeLayer);
    try {
      // 1. Create repo via Forgejo-compatible REST API
      const createRes = await fetch(`${server.url}/api/v1/repos`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: "alice",
          name: "effect-app",
          description: "Test repo",
          autoInit: true,
        }),
      });
      expect(createRes.status).toBe(201);

      // 2. Real `git clone` against our pure-TS Smart HTTP server!
      const cloneDir1 = await makeTempDir("ef-clone1-");
      const remoteUrl = `${server.url}/alice/effect-app.git`;
      await execFileAsync("git", ["clone", remoteUrl, cloneDir1]);

      const readme = await fs.readFile(path.join(cloneDir1, "README.md"), "utf8");
      expect(readme).toContain("# effect-app");

      // 3. Make a real git commit and `git push` back to our pure-TS server!
      await fs.writeFile(
        path.join(cloneDir1, "app.ts"),
        'export const msg = "hello from git push";\n',
      );
      await execFileAsync("git", ["config", "user.name", "Alice"], { cwd: cloneDir1 });
      await execFileAsync("git", ["config", "user.email", "alice@example.com"], { cwd: cloneDir1 });
      await execFileAsync("git", ["add", "app.ts"], { cwd: cloneDir1 });
      await execFileAsync("git", ["commit", "-m", "Add app.ts"], { cwd: cloneDir1 });
      await execFileAsync("git", ["push", "origin", "main"], { cwd: cloneDir1 });

      // 4. Verify pushed file is immediately readable via REST API
      const blobRes = await fetch(
        `${server.url}/api/v1/repos/alice/effect-app/blob/main?path=app.ts`,
      );
      expect(blobRes.status).toBe(200);
      expect(await blobRes.text()).toBe('export const msg = "hello from git push";\n');

      // 5. Fresh second `git clone` verifies the pushed commit round-trips cleanly
      const cloneDir2 = await makeTempDir("ef-clone2-");
      await execFileAsync("git", ["clone", remoteUrl, cloneDir2]);
      const clonedApp = await fs.readFile(path.join(cloneDir2, "app.ts"), "utf8");
      expect(clonedApp).toBe('export const msg = "hello from git push";\n');
    } finally {
      await server.close();
    }
  });
});
