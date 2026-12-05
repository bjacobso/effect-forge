import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  decryptSecret,
  encryptSecret,
  ForgeService,
  ForgeServiceLive,
  InMemoryAuditStoreLive,
  InMemoryEnvironmentStoreLive,
  InMemoryMetadataStoreLive,
  InMemorySecretsStoreLive,
  makeSecretsKeyLayer,
  NoopWebhookDispatcherLive,
  redactSecrets,
} from "../src/index.js";

const makeFactoryLayer = () => {
  const metadata = InMemoryMetadataStoreLive;
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const secretsKey = makeSecretsKeyLayer("test-master-key-2026");
  const secrets = InMemorySecretsStoreLive.pipe(Layer.provide(secretsKey));
  const envs = InMemoryEnvironmentStoreLive;
  const audit = InMemoryAuditStoreLive;

  return ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive, secretsKey, secrets, envs, audit),
    ),
  );
};

describe("@effect-forge/core Phase 8 Config Factory primitives", () => {
  const author = {
    name: "Ben",
    email: "ben@example.com",
    timestamp: 1733260800,
    timezone: "+0000",
  };

  it("encrypts and decrypts secrets with Web Crypto AES-256-GCM and redacts secrets from logs", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const enc1 = yield* encryptSecret("sf_live_super_secret_123", "master-key-A");
        const enc2 = yield* encryptSecret("sf_live_super_secret_123", "master-key-A");
        const dec = yield* decryptSecret(enc1.ciphertext, enc1.iv, "master-key-A");
        const wrongKey = yield* Effect.exit(
          decryptSecret(enc1.ciphertext, enc1.iv, "wrong-master-key"),
        );
        return { enc1, enc2, dec, wrongKey };
      }),
    );

    expect(res.enc1.ciphertext).not.toContain("sf_live_super_secret_123");
    expect(res.enc1.iv).not.toBe(res.enc2.iv);
    expect(res.dec).toBe("sf_live_super_secret_123");
    expect(res.wrongKey._tag).toBe("Failure");

    const redacted = redactSecrets(
      "Deploying with token=sf_live_super_secret_123 and short=sf_live",
      ["sf_live", "sf_live_super_secret_123", ""],
    );
    expect(redacted).toBe("Deploying with token=*** and short=***");
  });

  it("manages encrypted repo and environment secrets without leaking values", async () => {
    const layer = makeFactoryLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          yield* forge.provisionRepo({
            owner: "acme",
            name: "sf-factory",
            files: { "README.md": "# SF Factory\n" },
            author,
          });

          const repoMeta = yield* forge.setSecret("acme", "sf-factory", "SF_API_TOKEN", "repo-val");
          yield* forge.setSecret("acme", "sf-factory", "SHARED_KEY", "shared-val");
          yield* forge.setSecret("acme", "sf-factory", "SF_API_TOKEN", "prod-val", {
            environment: "production",
          });

          const allNames = yield* forge.listSecretNames("acme", "sf-factory");
          const repoSecrets = yield* forge.resolveSecrets("acme", "sf-factory");
          const prodSecrets = yield* forge.resolveSecrets("acme", "sf-factory", "production");

          yield* forge.deleteSecret("acme", "sf-factory", "SHARED_KEY");
          const afterDelete = yield* forge.resolveSecrets("acme", "sf-factory");

          return { repoMeta, allNames, repoSecrets, prodSecrets, afterDelete };
        }),
        layer,
      ),
    );

    expect(res.repoMeta.name).toBe("SF_API_TOKEN");
    expect(res.allNames).toHaveLength(3);
    expect(JSON.stringify(res.allNames)).not.toContain("repo-val");
    expect(JSON.stringify(res.allNames)).not.toContain("prod-val");
    expect(res.repoSecrets).toEqual({ SF_API_TOKEN: "repo-val", SHARED_KEY: "shared-val" });
    expect(res.prodSecrets).toEqual({ SF_API_TOKEN: "prod-val", SHARED_KEY: "shared-val" });
    expect(res.afterDelete).toEqual({ SF_API_TOKEN: "repo-val" });
  });

  it("manages environments, gated deployments, approvals, rollbacks, and immutable audit logs", async () => {
    const layer = makeFactoryLayer();
    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          yield* forge.provisionRepo({
            owner: "acme",
            name: "sf-factory",
            files: { "config/account.json": '{"tier":"pro"}\n' },
            author,
          });

          const sandbox = yield* forge.upsertEnvironment("acme", "sf-factory", {
            name: "sandbox",
            requireApproval: false,
          });
          const prod = yield* forge.upsertEnvironment("acme", "sf-factory", {
            name: "production",
            requireApproval: true,
            reviewers: ["ben", "alice"],
          });
          const envs = yield* forge.listEnvironments("acme", "sf-factory");

          // Sandbox deploys immediately
          const sandboxDep = yield* forge.createDeployment("acme", "sf-factory", {
            environment: "sandbox",
            requestedBy: "coding-agent",
            actorType: "agent",
            summary: "Auto-deploy to sandbox",
          });

          // Production pauses in pending_approval
          const prodDep = yield* forge.createDeployment("acme", "sf-factory", {
            environment: "production",
            requestedBy: "coding-agent",
            actorType: "agent",
            summary: "Promote to prod",
          });
          const approved = yield* forge.approveDeployment("acme", "sf-factory", prodDep.id, "ben");
          const rolledBack = yield* forge.rollbackDeployment(
            "acme",
            "sf-factory",
            prodDep.id,
            "ben",
            { summary: "Reverting bad config" },
          );
          const deployments = yield* forge.listDeployments("acme", "sf-factory");

          // PR merge also records an audit entry
          yield* forge.commitFiles("acme", "sf-factory", {
            branch: "feat/policy",
            files: { "config/policy.json": '{"strict":true}\n' },
            author,
            message: "Add policy\n",
          });
          const pr = yield* forge.createPullRequest("acme", "sf-factory", {
            title: "Add policy",
            authorUsername: "ben",
            headRef: "feat/policy",
            baseRef: "main",
          });
          yield* forge.mergePullRequest("acme", "sf-factory", pr.number, author);

          yield* forge.recordAudit("acme", "sf-factory", {
            actor: "coding-agent",
            actorType: "agent",
            action: "workflow.dispatched",
            target: "validate.yml",
          });

          const auditLogs = yield* forge.listAuditLogs("acme", "sf-factory");
          return {
            sandbox,
            prod,
            envs,
            sandboxDep,
            prodDep,
            approved,
            rolledBack,
            deployments,
            auditLogs,
          };
        }),
        layer,
      ),
    );

    expect(res.sandbox.requireApproval).toBe(false);
    expect(res.prod.requireApproval).toBe(true);
    expect(res.prod.reviewers).toEqual(["ben", "alice"]);
    expect(res.envs).toHaveLength(2);
    expect(res.sandboxDep.status).toBe("success");
    expect(res.prodDep.status).toBe("pending_approval");
    expect(res.prodDep.approvedBy).toBeNull();
    expect(res.approved.status).toBe("success");
    expect(res.approved.approvedBy).toBe("ben");
    expect(res.rolledBack.status).toBe("rolled_back");
    expect(res.deployments).toHaveLength(2);

    const actions = res.auditLogs.map((a) => a.action);
    expect(actions).toContain("repo.provisioned");
    expect(actions).toContain("deployment.created");
    expect(actions).toContain("deployment.approved");
    expect(actions).toContain("deployment.rolled_back");
    expect(actions).toContain("pull_request.merged");
    expect(actions).toContain("workflow.dispatched");
  });
});
