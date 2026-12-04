import {
  buildPack,
  concatBytes,
  encodeCommit,
  encodePktLine,
  encodeTree,
  FLUSH_PKT,
  hashGitObject,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
  ZERO_OID,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  type ForgeGitEvent,
  ForgeService,
  ForgeServiceLive,
  GitEventDispatcher,
  InMemoryCommitStatusStoreLive,
  InMemoryMetadataStoreLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
} from "../src/index.js";

const makeTestLayer = (events: Array<ForgeGitEvent>) => {
  const metadata = InMemoryMetadataStoreLive;
  const commitStatuses = InMemoryCommitStatusStoreLive;
  const git = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const dispatcher = Layer.succeed(GitEventDispatcher, {
    emit: (event) =>
      Effect.sync(() => {
        events.push(event);
      }),
  });
  return ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive, commitStatuses, dispatcher),
    ),
  );
};

describe("@effect-forge/core Coding Factory primitives", () => {
  const author = {
    name: "Factory Bot",
    email: "bot@acme.test",
    timestamp: 1733260800,
    timezone: "+0000",
  };

  it("sets, updates, and lists commit statuses by context", async () => {
    const events: Array<ForgeGitEvent> = [];
    const layer = makeTestLayer(events);

    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          const { commitOid } = yield* forge.provisionRepo({
            owner: "acme",
            name: "sf-config",
            files: { "config/account.json": '{"name":"Acme"}\n' },
            author,
          });

          const pending = yield* forge.setCommitStatus("acme", "sf-config", commitOid, {
            context: "actions/validate",
            state: "pending",
            description: "Running validation",
            targetUrl: "/acme/sf-config/actions/runs/run-1",
          });
          const success = yield* forge.setCommitStatus("acme", "sf-config", commitOid, {
            context: "actions/validate",
            state: "success",
            description: "All checks passed",
            targetUrl: "/acme/sf-config/actions/runs/run-1",
          });
          yield* forge.setCommitStatus("acme", "sf-config", commitOid, {
            context: "actions/lint",
            state: "failure",
            description: "Lint failed",
          });

          const statuses = yield* forge.listCommitStatuses("acme", "sf-config", commitOid);
          return { pending, success, statuses };
        }),
        layer,
      ),
    );

    expect(res.pending.state).toBe("pending");
    expect(res.success.id).toBe(res.pending.id);
    expect(res.success.state).toBe("success");
    expect(res.statuses).toHaveLength(2);
    expect(res.statuses.find((s) => s.context === "actions/validate")?.state).toBe("success");
    expect(res.statuses.find((s) => s.context === "actions/lint")?.targetUrl).toBeNull();
  });

  it("provisions customer repos and emits Push and PullRequest GitEvents across operations", async () => {
    const events: Array<ForgeGitEvent> = [];
    const layer = makeTestLayer(events);

    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;

          // 1. provisionRepo -> emits Push
          const provisioned = yield* forge.provisionRepo({
            owner: "acme",
            name: "crm-config",
            description: "Customer CRM config",
            files: {
              "config/account.json": '{"tier":"enterprise"}\n',
              ".forge/workflows/validate.yml":
                "name: Validate\non: [push]\njobs:\n  check:\n    runs-on: worker\n    steps:\n      - uses: effect/validate-json\n",
            },
            author,
            commitMessage: "Provision customer repo\n",
          });

          const workflowText = new TextDecoder().decode(
            yield* forge.readFile("acme", "crm-config", "main", ".forge/workflows/validate.yml"),
          );

          // 2. commitFiles -> emits Push
          const featureOid = yield* forge.commitFiles("acme", "crm-config", {
            branch: "feat/add-lead",
            files: { "config/lead.json": '{"status":"new"}\n' },
            author,
            message: "Add lead config\n",
          });

          // 3. createPullRequest -> emits PullRequest
          const pr = yield* forge.createPullRequest("acme", "crm-config", {
            title: "Add lead config",
            authorUsername: "acme",
            headRef: "feat/add-lead",
            baseRef: "main",
          });

          // 4. gitReceivePack -> emits Push for updated ref
          const blob = yield* hashGitObject("blob", new TextEncoder().encode('{"ok":true}\n'));
          const tree = yield* hashGitObject(
            "tree",
            encodeTree([{ mode: "100644", name: "pushed.json", oid: blob.oid }]),
          );
          const commit = yield* hashGitObject(
            "commit",
            encodeCommit({
              tree: tree.oid,
              parents: [],
              author,
              committer: author,
              message: "Push via receive-pack\n",
            }),
          );
          const pack = yield* buildPack([blob, tree, commit]);
          const cmd = encodePktLine(`${ZERO_OID} ${commit.oid} refs/heads/pushed\0report-status\n`);
          const receiveBody = concatBytes([cmd, FLUSH_PKT, pack]);
          yield* forge.gitReceivePack("acme", "crm-config", receiveBody);

          return { provisioned, workflowText, featureOid, pr, pushedOid: commit.oid };
        }),
        layer,
      ),
    );

    expect(res.workflowText).toContain("effect/validate-json");
    expect(events).toHaveLength(4);

    expect(events[0]).toEqual({
      _tag: "Push",
      repoId: res.provisioned.repo.id,
      owner: "acme",
      name: "crm-config",
      ref: "refs/heads/main",
      commitOid: res.provisioned.commitOid,
    });

    expect(events[1]).toEqual({
      _tag: "Push",
      repoId: res.provisioned.repo.id,
      owner: "acme",
      name: "crm-config",
      ref: "refs/heads/feat/add-lead",
      commitOid: res.featureOid,
    });

    expect(events[2]).toEqual({
      _tag: "PullRequest",
      repoId: res.provisioned.repo.id,
      owner: "acme",
      name: "crm-config",
      number: res.pr.number,
      headRef: "refs/heads/feat/add-lead",
      baseRef: "refs/heads/main",
      commitOid: res.featureOid,
    });

    expect(events[3]).toEqual({
      _tag: "Push",
      repoId: res.provisioned.repo.id,
      owner: "acme",
      name: "crm-config",
      ref: "refs/heads/pushed",
      commitOid: res.pushedOid,
    });
  });

  it("supports late-bound GitEventDispatcher via makeMutableGitEventDispatcher", async () => {
    const seen: Array<ForgeGitEvent> = [];
    const mutable = makeMutableGitEventDispatcher();
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const layer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(InMemoryMetadataStoreLive, git, NoopWebhookDispatcherLive, mutable.layer),
      ),
    );

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          mutable.setDispatcher({
            emit: (event) =>
              Effect.sync(() => {
                seen.push(event);
              }),
          });
          yield* forge.provisionRepo({
            owner: "acme",
            name: "late-bound",
            files: { "README.md": "# hi\n" },
            author,
          });
        }),
        layer,
      ),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]?._tag).toBe("Push");
  });
});
