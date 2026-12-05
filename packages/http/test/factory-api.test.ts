import {
  ForgeService,
  ForgeServiceLive,
  hashPassword,
  InMemoryMetadataStoreLive,
  MetadataStore,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import {
  GitBackend,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Context, Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeFactoryWebHandler, makeForgePublicUrlLayer } from "../src/index.js";

const basicAuth = (username: string, password: string): string =>
  `Basic ${btoa(`${username}:${password}`)}`;

const jsonReq = (
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) =>
  new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...init.headers,
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });

class MockActionsService extends Context.Service<
  MockActionsService,
  {
    readonly listRuns: (owner: string, repo: string) => Effect.Effect<ReadonlyArray<unknown>>;
    readonly listRunsByHeadSha: (
      owner: string,
      repo: string,
      headSha: string,
    ) => Effect.Effect<ReadonlyArray<unknown>>;
    readonly getRun: (runId: string) => Effect.Effect<unknown>;
    readonly getJobLogs: (jobId: string) => Effect.Effect<ReadonlyArray<unknown>>;
  }
>()("@effect-forge/actions/ActionsService") {}

describe("@effect-forge/http FactoryApiRoutesLive", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  const setupHarness = async () => {
    const metadata = InMemoryMetadataStoreLive;
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forge = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive)),
    );

    const recordedRuns: Array<{
      id: string;
      workflowName: string;
      workflowId: string;
      event: string;
      sha: string;
      status: string;
      durationNs: number;
      jobs: Array<{ id: string; jobId: string; name: string; status: string }>;
    }> = [];

    const actionsLayer = Layer.succeed(MockActionsService, {
      listRuns: () => Effect.sync(() => recordedRuns),
      listRunsByHeadSha: (_owner, _repo, headSha) =>
        Effect.sync(() => recordedRuns.filter((r) => r.sha === headSha)),
      getRun: (runId) => {
        const found = recordedRuns.find((r) => r.id === runId);
        return found ? Effect.succeed(found) : Effect.fail(new Error("not found"));
      },
      getJobLogs: (jobId) =>
        Effect.sync(() => [
          {
            timestamp: "2026-01-01T00:00:00.000Z",
            stream: "stdout",
            message: `Validation succeeded for ${jobId}`,
          },
        ]),
    });

    const shared = await Effect.runPromise(
      Effect.gen(function* () {
        const forgeSvc = yield* ForgeService;
        const gitSvc = yield* GitBackend;
        const metadataSvc = yield* MetadataStore;
        const adminHash = yield* hashPassword("admin-secret");
        yield* forgeSvc.createUser({
          username: "admin",
          email: "admin@example.com",
          displayName: "Admin User",
          isAdmin: true,
          passwordHash: adminHash,
        });
        return { forgeSvc, gitSvc, metadataSvc };
      }).pipe(Effect.provide(Layer.mergeAll(forge, git, metadata))),
    );

    const sharedAuth = TokenAuthServiceLive.pipe(
      Layer.provide(Layer.succeed(MetadataStore, shared.metadataSvc)),
    );

    const app = makeFactoryWebHandler(
      Layer.mergeAll(
        Layer.succeed(ForgeService, shared.forgeSvc),
        Layer.succeed(GitBackend, shared.gitSvc),
        sharedAuth,
        actionsLayer,
        makeForgePublicUrlLayer("https://forge.example.com"),
      ),
    );
    disposers.push(app.dispose);
    return { handler: app.handler, forge: shared.forgeSvc, recordedRuns };
  };

  it("covers tokens, Sudo, admin users, repos, contents, raw, trees, commits, PRs, reviews, protection, status, actions, hooks, and .git HTTP", async () => {
    const { handler, forge, recordedRuns } = await setupHarness();

    // 1. Mint, list, and delete access tokens via Basic password auth
    const mintRes = await handler(
      jsonReq("/api/v1/users/admin/tokens", {
        method: "POST",
        headers: { authorization: basicAuth("admin", "admin-secret") },
        body: { name: "primary", scopes: ["all"] },
      }),
    );
    expect(mintRes.status).toBe(201);
    const primaryToken = (await mintRes.json()) as { id: string; name: string; sha1: string };
    expect(primaryToken.sha1.startsWith("ef_")).toBe(true);

    const mintTempRes = await handler(
      jsonReq("/api/v1/users/admin/tokens", {
        method: "POST",
        headers: { authorization: basicAuth("admin", "admin-secret") },
        body: { name: "temp", scopes: ["all"] },
      }),
    );
    expect(mintTempRes.status).toBe(201);
    const tempToken = (await mintTempRes.json()) as { id: string; sha1: string };

    const listTokensRes = await handler(
      new Request("http://localhost/api/v1/users/admin/tokens", {
        headers: { authorization: basicAuth("admin", "admin-secret") },
      }),
    );
    expect(listTokensRes.status).toBe(200);
    const tokens = (await listTokensRes.json()) as Array<{ id: string; name: string }>;
    expect(tokens).toHaveLength(2);

    const delTokenRes = await handler(
      new Request(`http://localhost/api/v1/users/admin/tokens/${tempToken.id}`, {
        method: "DELETE",
        headers: { authorization: basicAuth("admin", "admin-secret") },
      }),
    );
    expect(delTokenRes.status).toBe(204);

    // Deleted/unknown token -> 401 with JSON { message }
    const invalidTokenRes = await handler(
      new Request("http://localhost/api/v1/users/admin", {
        headers: { authorization: `token ${tempToken.sha1}` },
      }),
    );
    expect(invalidTokenRes.status).toBe(401);
    const invalidErr = (await invalidTokenRes.json()) as { message: string };
    expect(invalidErr.message).toBeTruthy();

    const adminAuth = { authorization: `token ${primaryToken.sha1}` };

    // 2. Admin user create/update + lookup
    const missingUserRes = await handler(
      new Request("http://localhost/api/v1/users/nobody", { headers: adminAuth }),
    );
    expect(missingUserRes.status).toBe(404);

    for (const u of [
      {
        username: "author",
        full_name: "Author One",
        email: "author@example.com",
        password: "author-password",
      },
      {
        username: "reviewer",
        full_name: "Reviewer One",
        email: "reviewer@example.com",
        password: "reviewer-password",
      },
      {
        username: "bot",
        full_name: "Automation Bot",
        email: "bot@example.com",
        password: "bot-password",
      },
    ]) {
      const res = await handler(
        jsonReq("/api/v1/admin/users", {
          method: "POST",
          headers: adminAuth,
          body: { ...u, must_change_password: false, visibility: "private" },
        }),
      );
      expect(res.status).toBe(201);
    }

    const patchUserRes = await handler(
      jsonReq("/api/v1/admin/users/author", {
        method: "PATCH",
        headers: adminAuth,
        body: { full_name: "Author Updated", email: "author2@example.com" },
      }),
    );
    expect(patchUserRes.status).toBe(200);
    expect(((await patchUserRes.json()) as { full_name: string }).full_name).toBe("Author Updated");

    // Non-admin Sudo must be refused with 403
    const authorMintRes = await handler(
      jsonReq("/api/v1/users/author/tokens", {
        method: "POST",
        headers: { authorization: basicAuth("author", "author-password") },
        body: { name: "author-tok", scopes: ["all"] },
      }),
    );
    const authorToken = ((await authorMintRes.json()) as { sha1: string }).sha1;
    const forbiddenSudo = await handler(
      new Request("http://localhost/api/v1/user/repos", {
        headers: { authorization: `token ${authorToken}`, sudo: "admin" },
      }),
    );
    expect(forbiddenSudo.status).toBe(403);

    // 3. Create private repo, grant collaborators, check permissions, list /user/repos
    const createRepoRes = await handler(
      jsonReq("/api/v1/user/repos", {
        method: "POST",
        headers: adminAuth,
        body: {
          name: "acct",
          description: "Account repo",
          auto_init: true,
          default_branch: "main",
          readme: "Default",
          private: true,
        },
      }),
    );
    expect(createRepoRes.status).toBe(201);
    const repo = (await createRepoRes.json()) as { html_url: string; private: boolean };
    expect(repo.html_url).toBe("https://forge.example.com/admin/acct");
    expect(repo.private).toBe(true);

    for (const login of ["author", "reviewer", "bot"]) {
      const collabRes = await handler(
        jsonReq(`/api/v1/repos/admin/acct/collaborators/${login}`, {
          method: "PUT",
          headers: adminAuth,
          body: { permission: "write" },
        }),
      );
      expect(collabRes.status).toBe(204);
    }

    const ownerPerm = (await (
      await handler(
        new Request("http://localhost/api/v1/repos/admin/acct/collaborators/admin/permission", {
          headers: adminAuth,
        }),
      )
    ).json()) as { permission: string };
    expect(ownerPerm.permission).toBe("owner");

    const collabPerm = (await (
      await handler(
        new Request("http://localhost/api/v1/repos/admin/acct/collaborators/reviewer/permission", {
          headers: adminAuth,
        }),
      )
    ).json()) as { permission: string };
    expect(collabPerm.permission).toBe("write");

    // Sudo /user/repos returns collaborator repos with public html_url
    const sudoReposRes = await handler(
      new Request("http://localhost/api/v1/user/repos?limit=50", {
        headers: { ...adminAuth, sudo: "reviewer" },
      }),
    );
    expect(sudoReposRes.status).toBe(200);
    const sudoRepos = (await sudoReposRes.json()) as Array<{ name: string; html_url: string }>;
    expect(sudoRepos).toHaveLength(1);
    expect(sudoRepos[0]?.html_url).toBe("https://forge.example.com/admin/acct");

    // 4. Multi-file base64 commit to unprotected main + raw + recursive tree + commits + ref resolve
    const commitMainRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/contents", {
        method: "POST",
        headers: adminAuth,
        body: {
          branch: "main",
          message: "Seed account config",
          files: [
            {
              operation: "create",
              path: "config/account.json",
              content: btoa('{"name":"Acme"}\n'),
            },
          ],
        },
      }),
    );
    expect(commitMainRes.status).toBe(201);

    const rawRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/raw/config/account.json?ref=main", {
        headers: adminAuth,
      }),
    );
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toBe('{"name":"Acme"}\n');

    const missingRawRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/raw/does-not-exist.json?ref=main", {
        headers: adminAuth,
      }),
    );
    expect(missingRawRes.status).toBe(404);

    const treeRes = await handler(
      new Request(
        "http://localhost/api/v1/repos/admin/acct/git/trees/main?recursive=true&per_page=1000",
        { headers: adminAuth },
      ),
    );
    expect(treeRes.status).toBe(200);
    const treeData = (await treeRes.json()) as {
      tree: Array<{ path: string; type: string; size: number }>;
    };
    expect(treeData.tree.some((e) => e.path === "config/account.json" && e.type === "blob")).toBe(
      true,
    );

    const commitsRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/commits?sha=main&limit=10&stat=false", {
        headers: adminAuth,
      }),
    );
    expect(commitsRes.status).toBe(200);
    const commitsList = (await commitsRes.json()) as Array<{
      sha: string;
      html_url: string;
      commit: { message: string; author: { date: string } };
    }>;
    expect(commitsList.length).toBeGreaterThanOrEqual(2);
    expect(commitsList[0]?.html_url).toContain("https://forge.example.com/admin/acct/commit/");

    const refCommitRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/git/commits/main", {
        headers: adminAuth,
      }),
    );
    expect(refCommitRes.status).toBe(200);
    expect(((await refCommitRes.json()) as { sha: string }).sha).toBe(commitsList[0]?.sha);

    // 5. Branch protection POST/GET/PATCH & enforcement on /contents
    const createBpRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/branch_protections", {
        method: "POST",
        headers: adminAuth,
        body: {
          rule_name: "main",
          enable_push: false,
          enable_status_check: true,
          status_check_contexts: ["ci / *"],
          required_approvals: 1,
          block_on_rejected_reviews: true,
          dismiss_stale_approvals: true,
          enable_merge_whitelist: true,
          merge_whitelist_usernames: ["admin"],
        },
      }),
    );
    expect(createBpRes.status).toBe(201);

    const patchBpRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/branch_protections/main", {
        method: "PATCH",
        headers: adminAuth,
        body: {
          enable_merge_whitelist: true,
          merge_whitelist_usernames: ["admin", "reviewer"],
        },
      }),
    );
    expect(patchBpRes.status).toBe(200);

    const getBpRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/branch_protections/main", {
        headers: adminAuth,
      }),
    );
    expect(getBpRes.status).toBe(200);
    const bp = (await getBpRes.json()) as {
      required_approvals: number;
      enable_status_check: boolean;
      merge_whitelist_usernames: Array<string>;
    };
    expect(bp.required_approvals).toBe(1);
    expect(bp.enable_status_check).toBe(true);
    expect(bp.merge_whitelist_usernames).toContain("reviewer");

    // Direct commit to protected main is rejected
    const blockedCommitRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/contents", {
        method: "POST",
        headers: adminAuth,
        body: {
          branch: "main",
          message: "Should fail",
          files: [{ operation: "create", path: "bad.txt", content: btoa("nope") }],
        },
      }),
    );
    expect(blockedCommitRes.status).toBe(403);
    expect(((await blockedCommitRes.json()) as { message: string }).message).toBeTruthy();

    // Commit to feature branch succeeds
    const branchCommitRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/contents", {
        method: "POST",
        headers: { ...adminAuth, sudo: "author" },
        body: {
          branch: "agent/update",
          message: "Update account tier",
          files: [
            {
              operation: "create",
              path: "config/account.json",
              content: btoa('{"name":"Acme","tier":"enterprise"}\n'),
            },
          ],
        },
      }),
    );
    expect(branchCommitRes.status).toBe(201);
    const branchSha = ((await branchCommitRes.json()) as { commit: { sha: string } }).commit.sha;

    // 6. Pull request lifecycle, detail, commits, .diff, comments, reviews, status, actions, merge
    const createPrRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/pulls", {
        method: "POST",
        headers: { ...adminAuth, sudo: "author" },
        body: {
          head: "agent/update",
          base: "main",
          title: "Upgrade tier to enterprise",
          body: "Automated update",
        },
      }),
    );
    expect(createPrRes.status).toBe(201);
    const prSummary = (await createPrRes.json()) as {
      number: number;
      state: string;
      merged: boolean;
      head: { ref: string; sha: string };
    };
    expect(prSummary.number).toBe(1);
    expect(prSummary.state).toBe("open");
    expect(prSummary.merged).toBe(false);
    expect(prSummary.head.ref).toBe("agent/update");
    expect(prSummary.head.sha).toBe(branchSha);

    const prDetailRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/pulls/1", { headers: adminAuth }),
    );
    expect(prDetailRes.status).toBe(200);
    const prDetail = (await prDetailRes.json()) as {
      title: string;
      mergeable: boolean;
      base: { ref: string };
      changed_files: number;
      user: { login: string };
      merged_by: { login: string } | null;
    };
    expect(prDetail.title).toBe("Upgrade tier to enterprise");
    expect(prDetail.mergeable).toBe(true);
    expect(prDetail.base.ref).toBe("main");
    expect(prDetail.changed_files).toBeGreaterThanOrEqual(1);
    expect(prDetail.user.login).toBe("author");
    expect(prDetail.merged_by).toBeNull();

    const prCommitsRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/pulls/1/commits?limit=50", {
        headers: adminAuth,
      }),
    );
    expect(prCommitsRes.status).toBe(200);
    const prCommits = (await prCommitsRes.json()) as Array<{ sha: string; stats: unknown }>;
    expect(prCommits.some((c) => c.sha === branchSha)).toBe(true);

    const prDiffRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/pulls/1.diff", { headers: adminAuth }),
    );
    expect(prDiffRes.status).toBe(200);
    expect(await prDiffRes.text()).toContain("enterprise");

    const commentRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/issues/1/comments", {
        method: "POST",
        headers: { ...adminAuth, sudo: "bot" },
        body: { body: "Automated check started" },
      }),
    );
    expect(commentRes.status).toBe(201);

    // Self-approval refused
    const selfApproveRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/pulls/1/reviews", {
        method: "POST",
        headers: { ...adminAuth, sudo: "author" },
        body: { event: "APPROVED", body: "Self" },
      }),
    );
    expect(selfApproveRes.status).toBe(403);

    // REQUEST_CHANGES without body refused
    const emptyRejectRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/pulls/1/reviews", {
        method: "POST",
        headers: { ...adminAuth, sudo: "reviewer" },
        body: { event: "REQUEST_CHANGES", body: "" },
      }),
    );
    expect(emptyRejectRes.status).toBe(400);

    // Reviewer approves
    const approveRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/pulls/1/reviews", {
        method: "POST",
        headers: { ...adminAuth, sudo: "reviewer" },
        body: { event: "APPROVED", body: "Looks great" },
      }),
    );
    expect(approveRes.status).toBe(201);

    const listReviewsRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/pulls/1/reviews", {
        headers: adminAuth,
      }),
    );
    expect(listReviewsRes.status).toBe(200);
    const reviews = (await listReviewsRes.json()) as Array<{
      state: string;
      official: boolean;
      stale: boolean;
      dismissed: boolean;
    }>;
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      state: "APPROVED",
      official: true,
      stale: false,
      dismissed: false,
    });

    // Combined commit status: empty first, then success
    const emptyStatusRes = await handler(
      new Request(`http://localhost/api/v1/repos/admin/acct/commits/${branchSha}/status`, {
        headers: adminAuth,
      }),
    );
    expect(emptyStatusRes.status).toBe(200);
    expect(await emptyStatusRes.json()).toEqual({ state: "", statuses: null });

    await Effect.runPromise(
      forge.setCommitStatus("admin", "acct", branchSha, {
        context: "ci / validate (pull_request)",
        state: "success",
        description: "All checks passed",
        targetUrl: "/admin/acct/actions/runs/run-1",
      }),
    );

    const okStatusRes = await handler(
      new Request(`http://localhost/api/v1/repos/admin/acct/commits/${branchSha}/status`, {
        headers: adminAuth,
      }),
    );
    expect(okStatusRes.status).toBe(200);
    const okStatus = (await okStatusRes.json()) as {
      state: string;
      statuses: Array<{ status: string; target_url: string }>;
    };
    expect(okStatus.state).toBe("success");
    expect(okStatus.statuses[0]?.target_url).toBe("/admin/acct/actions/runs/run-1");

    // Actions runs, jobs, and job logs
    recordedRuns.push({
      id: "run-1",
      workflowName: "ci",
      workflowId: "ci.yml",
      event: "pull_request",
      sha: branchSha,
      status: "success",
      durationNs: 1_500_000_000,
      jobs: [{ id: "job-1", jobId: "validate", name: "validate", status: "success" }],
    });

    const runsRes = await handler(
      new Request(`http://localhost/api/v1/repos/admin/acct/actions/runs?head_sha=${branchSha}`, {
        headers: adminAuth,
      }),
    );
    expect(runsRes.status).toBe(200);
    const runsData = (await runsRes.json()) as {
      workflow_runs: Array<{ id: string; workflow_id: string; duration: number }>;
    };
    expect(runsData.workflow_runs[0]).toMatchObject({
      id: "run-1",
      workflow_id: "ci.yml",
      duration: 1_500_000_000,
    });

    const jobsRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/actions/runs/run-1/jobs", {
        headers: adminAuth,
      }),
    );
    expect(jobsRes.status).toBe(200);
    const jobs = (await jobsRes.json()) as Array<{ id: string; name: string; status: string }>;
    expect(jobs[0]).toMatchObject({ id: "job-1", name: "validate", status: "success" });

    const jobLogsRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/actions/jobs/job-1/logs", {
        headers: adminAuth,
      }),
    );
    expect(jobLogsRes.status).toBe(200);
    expect(await jobLogsRes.text()).toContain("Validation succeeded for job-1");

    // Merge PR via Sudo: reviewer (whitelisted, approved, status green) -> keeps head branch
    const mergeRes = await handler(
      jsonReq("/api/v1/repos/admin/acct/pulls/1/merge", {
        method: "POST",
        headers: { ...adminAuth, sudo: "reviewer" },
        body: { Do: "merge" },
      }),
    );
    expect(mergeRes.status).toBe(200);
    expect(((await mergeRes.json()) as { merged: boolean }).merged).toBe(true);

    const mergedDetail = (await (
      await handler(
        new Request("http://localhost/api/v1/repos/admin/acct/pulls/1", { headers: adminAuth }),
      )
    ).json()) as { state: string; merged: boolean; merged_by: { login: string } | null };
    expect(mergedDetail.state).toBe("closed");
    expect(mergedDetail.merged).toBe(true);
    expect(mergedDetail.merged_by?.login).toBe("reviewer");

    // Head branch is preserved after merge
    const keptBranchRes = await handler(
      new Request("http://localhost/api/v1/repos/admin/acct/git/commits/agent/update", {
        headers: adminAuth,
      }),
    );
    expect(keptBranchRes.status).toBe(200);

    // 7. System webhooks GET/POST/PATCH
    const createHookRes = await handler(
      jsonReq("/api/v1/admin/hooks", {
        method: "POST",
        headers: adminAuth,
        body: {
          active: true,
          events: ["push", "pull_request"],
          config: {
            url: "http://127.0.0.1:4100/hooks/events",
            content_type: "json",
            secret: "hook-secret",
            is_system_webhook: "true",
          },
        },
      }),
    );
    expect(createHookRes.status).toBe(201);
    const hook = (await createHookRes.json()) as { id: string; config: { url: string } };
    expect(hook.config.url).toBe("http://127.0.0.1:4100/hooks/events");

    const patchHookRes = await handler(
      jsonReq(`/api/v1/admin/hooks/${hook.id}`, {
        method: "PATCH",
        headers: adminAuth,
        body: {
          events: ["push", "pull_request", "action_run_success"],
          config: { url: "http://127.0.0.1:4100/hooks/events-v2" },
        },
      }),
    );
    expect(patchHookRes.status).toBe(200);

    const listHooksRes = await handler(
      new Request("http://localhost/api/v1/admin/hooks?limit=50", { headers: adminAuth }),
    );
    expect(listHooksRes.status).toBe(200);
    const hooks = (await listHooksRes.json()) as Array<{ id: string; config: { url: string } }>;
    expect(hooks).toHaveLength(1);
    expect(hooks[0]?.config.url).toBe("http://127.0.0.1:4100/hooks/events-v2");

    // 8. Git over HTTP with .git suffix & Basic password auth on private repo
    const unauthGitRes = await handler(
      new Request("http://localhost/admin/acct.git/info/refs?service=git-upload-pack"),
    );
    expect(unauthGitRes.status).toBe(401);

    const botGitRes = await handler(
      new Request("http://localhost/admin/acct.git/info/refs?service=git-upload-pack", {
        headers: { authorization: basicAuth("bot", "bot-password") },
      }),
    );
    expect(botGitRes.status).toBe(200);
  });
});
