import {
  ActionsService,
  ActionsServiceLive,
  type LogStream,
  makeActionsConcurrencyLayer,
  type StepExecutionContext,
  StepRunner,
} from "@effect-forge/actions";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { ArchilClient } from "../src/Client.js";
import { makeMockArchilClientLayer, type MockArchilClientOptions } from "../src/MockClient.js";
import {
  type ArchilStepRunnerOptions,
  makeArchilStepRunnerLayer,
  materializeFilesToArchilDisk,
} from "../src/StepRunner.js";

const makeTestLayer = (
  mockOptions?: MockArchilClientOptions,
  runnerOptions?: ArchilStepRunnerOptions,
) => {
  const clientLayer = makeMockArchilClientLayer(mockOptions);
  const stepRunnerLayer = makeArchilStepRunnerLayer(runnerOptions).pipe(Layer.provide(clientLayer));
  const actionsLayer = ActionsServiceLive.pipe(
    Layer.provide(stepRunnerLayer),
    Layer.provide(makeActionsConcurrencyLayer(4)),
  );
  return Layer.mergeAll(clientLayer, stepRunnerLayer, actionsLayer);
};

const CI_WORKFLOW_YAML = `
name: Archil CI
on:
  - push
  - workflow_dispatch
env:
  WORKFLOW_VAR: from-workflow
jobs:
  build:
    name: Build & Verify
    runs-on: ubuntu-latest
    env:
      JOB_VAR: from-job
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Validate JSON
        uses: effect/validate-json
      - name: Build artifact
        env:
          STEP_VAR: from-step
        run: |
          echo "repo=$FORGE_REPO sha=$FORGE_SHA ref=$FORGE_REF"
          echo "vars=$WORKFLOW_VAR:$JOB_VAR:$STEP_VAR"
          cat src/hello.txt
          echo "built-ok" > dist/output.txt
      - name: Verify shared workspace
        run: cat dist/output.txt
`;

const FAILING_WORKFLOW_YAML = `
name: Failing Archil CI
on:
  - workflow_dispatch
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Failing command
        run: |
          cat does-not-exist.txt
          exit 42
      - name: Should be skipped
        run: echo "never-runs"
`;

describe("@effect-forge/archil StepRunner", () => {
  it("runs actions/checkout, effect/validate-json fallback, shared-disk run steps, env vars, and cleans up job disk", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const archil = yield* ArchilClient;

        const run = yield* actions.dispatch({
          owner: "acme",
          repo: "widget",
          yaml: CI_WORKFLOW_YAML,
          ref: "refs/heads/main",
          sha: "abc123def456",
          files: {
            "package.json": JSON.stringify({ name: "widget", version: "1.0.0" }),
            "src/hello.txt": "hello-from-repo\n",
          },
        });

        const logs = yield* actions.getRunLogs("acme", "widget", run.id);
        const remainingDisks = yield* archil.listDisks();
        return { run, logs, remainingDisks };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.run.status).toBe("success");
    expect(result.run.jobs).toHaveLength(1);
    const job = result.run.jobs[0]!;
    expect(job.status).toBe("success");
    expect(job.steps.map((s) => s.status)).toEqual(["success", "success", "success", "success"]);

    const logMessages = result.logs.map((l) => l.message);
    expect(logMessages.some((m) => m.includes("Checked out 2 file(s) onto Archil disk"))).toBe(
      true,
    );
    expect(logMessages.some((m) => m.includes("Valid JSON: package.json"))).toBe(true);
    expect(
      logMessages.some((m) => m.includes("repo=acme/widget sha=abc123def456 ref=refs/heads/main")),
    ).toBe(true);
    expect(logMessages.some((m) => m.includes("vars=from-workflow:from-job:from-step"))).toBe(true);
    expect(logMessages.some((m) => m.includes("hello-from-repo"))).toBe(true);
    expect(logMessages.some((m) => m.includes("built-ok"))).toBe(true);

    // Forked job disk was deleted in onJobComplete; only the repo base disk remains.
    expect(result.remainingDisks).toHaveLength(1);
    expect(result.remainingDisks[0]!.name).toBe("forge-base-acme-widget");
  });

  it("propagates non-zero exit codes, captures stderr, skips subsequent steps, and still cleans up job disk", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const archil = yield* ArchilClient;

        const run = yield* actions.dispatch({
          owner: "acme",
          repo: "widget",
          yaml: FAILING_WORKFLOW_YAML,
          ref: "refs/heads/main",
          sha: "deadbeef",
          files: {
            "README.md": "# widget\n",
          },
        });

        const logs = yield* actions.getRunLogs("acme", "widget", run.id);
        const remainingDisks = yield* archil.listDisks();
        return { run, logs, remainingDisks };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.run.status).toBe("failure");
    const job = result.run.jobs[0]!;
    expect(job.status).toBe("failure");
    expect(job.steps[0]!.status).toBe("success");
    expect(job.steps[1]!.status).toBe("failure");
    expect(job.steps[1]!.exitCode).toBe(42);
    expect(job.steps[2]!.status).toBe("skipped");

    expect(
      result.logs.some(
        (l) => l.stream === "stderr" && l.message.includes("No such file or directory"),
      ),
    ).toBe(true);

    // Forked job disk must be cleaned up even when a step fails.
    expect(result.remainingDisks).toHaveLength(1);
    expect(result.remainingDisks[0]!.name).toBe("forge-base-acme-widget");
  });

  it("isolates concurrent jobs via copy-on-write forks from a shared base disk", async () => {
    const baseDiskId = "base-shared-disk";
    const observedDiskIdsByJob = new Map<string, string>();

    const makeStepCtx = (
      jobId: string,
      stepIndex: number,
      step: StepExecutionContext["step"],
      files?: Readonly<Record<string, string>>,
    ): { ctx: StepExecutionContext; logs: Array<{ message: string; stream: LogStream }> } => {
      const logs: Array<{ message: string; stream: LogStream }> = [];
      return {
        logs,
        ctx: {
          runId: "run-concurrent",
          owner: "acme",
          repo: "iso",
          workflowName: "CoW Isolation",
          jobId,
          workspaceId: `run-concurrent-${jobId}`,
          runsOn: "ubuntu-latest",
          stepIndex,
          step,
          ref: "refs/heads/main",
          sha: "1111111",
          ...(files !== undefined ? { files } : {}),
          env: { JOB_ID: jobId },
          log: (message, stream = "stdout") =>
            Effect.sync(() => {
              logs.push({ message, stream });
            }),
        },
      };
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* StepRunner;
        const archil = yield* ArchilClient;

        const runIsolatedJob = (jobId: string, marker: string) =>
          Effect.gen(function* () {
            const checkout = makeStepCtx(
              jobId,
              0,
              { name: "Checkout", uses: "actions/checkout@v4" },
              { "checked-out.txt": `checkout-${jobId}\n` },
            );
            const coRes = yield* runner.runStep(checkout.ctx);
            expect(coRes.exitCode).toBe(0);

            // Mutate shared base file and write a job-private file
            const mutate = makeStepCtx(jobId, 1, {
              name: "Mutate",
              run: `echo "${marker}" > shared.txt\necho "${marker}" > only-${jobId}.txt\ncat base-only.txt`,
            });
            const mutateRes = yield* runner.runStep(mutate.ctx);
            expect(mutateRes.exitCode).toBe(0);
            expect(mutateRes.output).toContain("from-base-disk");

            // Snapshot active disks while both jobs are alive
            const activeDisks = yield* archil.listDisks();

            // Verify this job sees ONLY its own mutation and not the other job's files
            const verify = makeStepCtx(jobId, 2, {
              name: "Verify",
              run: `cat shared.txt\nls`,
            });
            const verifyRes = yield* runner.runStep(verify.ctx);
            expect(verifyRes.exitCode).toBe(0);

            return {
              jobId,
              verifyOutput: verifyRes.output ?? "",
              activeDiskCount: activeDisks.length,
            };
          });

        const [jobA, jobB] = yield* Effect.all(
          [runIsolatedJob("job-a", "MARKER_A"), runIsolatedJob("job-b", "MARKER_B")],
          { concurrency: "unbounded" },
        );

        const disksBeforeCleanup = yield* archil.listDisks();

        // Clean up both jobs
        if (runner.onJobComplete) {
          yield* runner.onJobComplete({
            runId: "run-concurrent",
            jobId: "job-a",
            jobRunId: "jr-a",
            workspaceId: "run-concurrent-job-a",
          });
          yield* runner.onJobComplete({
            runId: "run-concurrent",
            jobId: "job-b",
            jobRunId: "jr-b",
            workspaceId: "run-concurrent-job-b",
          });
        }

        const disksAfterCleanup = yield* archil.listDisks();
        const baseSharedContent = yield* archil.readTextFile(baseDiskId, "shared.txt");
        const baseOnlyJobA = yield* archil.readTextFile(baseDiskId, "only-job-a.txt");

        return {
          jobA,
          jobB,
          disksBeforeCleanup,
          disksAfterCleanup,
          baseSharedContent,
          baseOnlyJobA,
        };
      }).pipe(
        Effect.provide(
          makeTestLayer(
            {
              initialDisks: [
                {
                  id: baseDiskId,
                  name: "prebuilt-base",
                  files: {
                    "shared.txt": "original-base-value\n",
                    "base-only.txt": "from-base-disk\n",
                  },
                },
              ],
              execHandler: (ctx) => {
                const jobId = ctx.env["JOB_ID"];
                if (jobId) {
                  observedDiskIdsByJob.set(jobId, ctx.diskId);
                }
                return undefined; // fall through to built-in mock shell
              },
            },
            { baseDiskId },
          ),
        ),
      ),
    );

    // Distinct CoW forked disks were allocated for job-a and job-b
    const diskA = observedDiskIdsByJob.get("job-a");
    const diskB = observedDiskIdsByJob.get("job-b");
    expect(diskA).toBeDefined();
    expect(diskB).toBeDefined();
    expect(diskA).not.toBe(diskB);
    expect(diskA).not.toBe(baseDiskId);
    expect(diskB).not.toBe(baseDiskId);

    // Each job saw its own writes and neither saw the other's
    expect(result.jobA.verifyOutput).toContain("MARKER_A");
    expect(result.jobA.verifyOutput).not.toContain("MARKER_B");
    expect(result.jobA.verifyOutput).toContain("only-job-a.txt");
    expect(result.jobA.verifyOutput).not.toContain("only-job-b.txt");

    expect(result.jobB.verifyOutput).toContain("MARKER_B");
    expect(result.jobB.verifyOutput).not.toContain("MARKER_A");
    expect(result.jobB.verifyOutput).toContain("only-job-b.txt");
    expect(result.jobB.verifyOutput).not.toContain("only-job-a.txt");

    // Before cleanup: 1 base disk + 2 forked job disks = 3 disks
    expect(result.disksBeforeCleanup).toHaveLength(3);
    // After cleanup: only the base disk remains
    expect(result.disksAfterCleanup).toHaveLength(1);
    expect(result.disksAfterCleanup[0]!.id).toBe(baseDiskId);

    // Base disk was completely untouched by either job's writes
    expect(result.baseSharedContent).toBe("original-base-value\n");
    expect(result.baseOnlyJobA).toBeNull();
  });

  it("materializes binary Uint8Array and UTF-8 payloads cleanly while rejecting path traversal", async () => {
    const binaryPayload = new Uint8Array([0x00, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0xff]);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const archil = yield* ArchilClient;
        const disk = yield* archil.createDisk({ name: "binary-test-disk" });

        const count = yield* materializeFilesToArchilDisk(archil, disk.id, {
          "/src/app.ts": "export const ok = true;\n",
          "assets/logo.png": binaryPayload,
          "../escape.txt": "should-be-ignored",
          "nested/../../escape2.txt": "should-also-be-ignored",
        });

        const textRead = yield* archil.readTextFile(disk.id, "src/app.ts");
        const binaryRead = yield* archil.readFile(disk.id, "assets/logo.png");
        const listed = yield* archil.listFiles(disk.id);

        return { count, textRead, binaryRead, listed };
      }).pipe(Effect.provide(makeMockArchilClientLayer())),
    );

    expect(result.count).toBe(2);
    expect(result.textRead).toBe("export const ok = true;\n");
    expect(result.binaryRead).toEqual(binaryPayload);
    expect(result.listed.map((f) => f.path).sort()).toEqual(["assets/logo.png", "src/app.ts"]);
  });

  it("supports resolveFiles option for binary Uint8Array payloads during actions/checkout", async () => {
    const binaryBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
    let observedBinary: Uint8Array | null = null;

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        return yield* actions.dispatch({
          owner: "acme",
          repo: "binrepo",
          yaml: `
name: Binary Checkout
on: workflow_dispatch
jobs:
  inspect:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Check binary size
        run: wc -c assets/data.bin
`,
          ref: "refs/heads/main",
          sha: "0123456",
        });
      }).pipe(
        Effect.provide(
          makeTestLayer(
            {
              execHandler: (ctx) => {
                observedBinary = ctx.readFile("assets/data.bin");
                return undefined;
              },
            },
            {
              resolveFiles: () =>
                Effect.succeed({
                  "assets/data.bin": binaryBytes,
                  "README.md": "binary test\n",
                }),
            },
          ),
        ),
      ),
    );

    expect(result.status).toBe("success");
    expect(observedBinary).toEqual(binaryBytes);
  });
});
