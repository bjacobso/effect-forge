import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  AuthService,
  ForgeService,
  ForgeServiceLive,
  InMemoryMetadataStoreLive,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "../src/index.js";

const makeTestLayer = () => {
  const metadata = InMemoryMetadataStoreLive;
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const auth = TokenAuthServiceLive.pipe(Layer.provide(metadata));
  const forge = ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive)),
  );
  return Layer.merge(forge, auth);
};

describe("@effect-forge/core", () => {
  it("runs end-to-end user, repo, issue, comment, PR, merge, and auth flows", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          const auth = yield* AuthService;

          const user = yield* forge.createUser({
            username: "ben",
            email: "ben@example.com",
            displayName: "Ben",
          });
          const { token } = yield* auth.createToken(user.id, "cli");
          const authed = yield* auth.authenticate(`Bearer ${token}`);

          const repo = yield* forge.createRepo({
            owner: "ben",
            name: "demo",
            description: "Effect Forge demo repo",
            autoInit: true,
          });

          const readme = new TextDecoder().decode(
            yield* forge.readFile("ben", "demo", "main", "README.md"),
          );

          const issue = yield* forge.createIssue("ben", "demo", {
            title: "Ship Cloudflare adapter",
            authorUsername: "ben",
            labels: ["infra"],
          });
          yield* forge.addComment("ben", "demo", "issue", issue.number, "ben", "Working on it!");
          const closed = yield* forge.updateIssue("ben", "demo", issue.number, { state: "closed" });

          const author = {
            name: "Ben",
            email: "ben@example.com",
            timestamp: 1733260800,
            timezone: "+0000",
          };
          yield* forge.commitFiles("ben", "demo", {
            branch: "feature/hello",
            files: { "hello.txt": "hello from PR\n" },
            author,
            message: "Add hello.txt\n",
          });

          const pr = yield* forge.createPullRequest("ben", "demo", {
            title: "Add hello.txt",
            authorUsername: "ben",
            headRef: "feature/hello",
            baseRef: "main",
          });

          const merged = yield* forge.mergePullRequest("ben", "demo", pr.number, author);
          const mergedFile = new TextDecoder().decode(
            yield* forge.readFile("ben", "demo", "main", "hello.txt"),
          );

          return { authed, repo, readme, closed, merged, mergedFile };
        }),
        layer,
      ),
    );

    expect(res.authed.username).toBe("ben");
    expect(res.readme).toContain("# demo");
    expect(res.closed.state).toBe("closed");
    expect(res.merged.pullRequest.state).toBe("merged");
    expect(res.mergedFile).toBe("hello from PR\n");
  });
});
