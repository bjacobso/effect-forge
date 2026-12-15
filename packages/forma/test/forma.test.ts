import { type StepExecutionContext, StepRunner } from "@effect-forge/actions";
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
import { describe, expect, it } from "vitest";
import {
  checkFormaSource,
  diffFormaProjects,
  evaluateFormaProject,
  FORMA_TEMPLATE_LIST,
  FORMA_TEMPLATES,
  getFormaTemplate,
  isFormaRepo,
  makeFormaStepRunnerLayer,
  provisionFormaTemplate,
} from "../src/index.js";

describe("@effect-forge/forma", () => {
  describe("Engine & Templates", () => {
    it("compiles, typechecks, and evaluates the forma-starter template cleanly", async () => {
      const result = await evaluateFormaProject(FORMA_TEMPLATES["forma-starter"].files);

      expect(result.ok).toBe(true);
      expect(result.entryFile).toBe("src/main.lisp");
      expect(result.diagnostics).toHaveLength(0);
      expect(result.contracts.length).toBeGreaterThan(0);
      expect(result.expanded).toHaveLength(1);
      expect(result.expanded[0]?.formCount).toBeGreaterThan(0);
      expect(result.output).toBeDefined();
      expect(result.value).toMatchObject({
        project: "forma-starter",
        "task-count": 3,
        "total-weight": 10,
      });
    });

    it("compiles, checks Effect contracts, evaluates, and extracts forms from forma-forms template", async () => {
      const result = await evaluateFormaProject(FORMA_TEMPLATES["forma-forms"].files);

      expect(result.ok).toBe(true);
      expect(result.entryFile).toBe("src/forms.lisp");
      expect(result.diagnostics).toHaveLength(0);

      // Effect contracts extracted from mechanics
      const errorContract = result.contracts.find((c) => c.kind === "error");
      const serviceContract = result.contracts.find((c) => c.kind === "service");
      const effectContract = result.contracts.find((c) => c.kind === "effect");
      expect(errorContract?.name).toBe("FormValidationError");
      expect(serviceContract?.name).toBe("FormSubmissionAudit");
      expect(effectContract?.name).toBe("submit-form");
      expect(effectContract?.errors).toContain("FormValidationError");
      expect(effectContract?.effects).toContain("FormSubmissionAudit.record");

      // Interactive forms extracted for live UI preview
      expect(result.forms).toHaveLength(2);
      const onboarding = result.forms.find((f) => f.id === "employee-onboarding");
      expect(onboarding).toBeDefined();
      expect(onboarding?.title).toBe("Employee Onboarding");
      expect(onboarding?.submitLabel).toBe("Complete Onboarding");
      expect(onboarding?.fields).toHaveLength(5);

      const emailField = onboarding?.fields.find((f) => f.name === "work_email");
      expect(emailField?.type).toBe("email");
      expect(emailField?.required).toBe(true);
      expect(emailField?.validation?.minLength).toBe(5);
      expect(emailField?.validation?.pattern).toBeTruthy();

      const deptField = onboarding?.fields.find((f) => f.name === "department");
      expect(deptField?.type).toBe("select");
      expect(deptField?.options).toEqual(["Engineering", "Design", "Product", "Operations"]);
    });

    it("reports accurate line/col diagnostics on type errors", async () => {
      const result = await checkFormaSource(`(define bad (+ 1 "nope"))\nbad\n`, {
        file: "src/broken.lisp",
      });

      expect(result.ok).toBe(false);
      expect(result.diagnostics.length).toBeGreaterThan(0);
      const firstErr = result.diagnostics[0];
      expect(firstErr?.severity).toBe("error");
      expect(firstErr?.file).toBe("src/broken.lisp");
      expect(firstErr?.line).toBe(1);
      expect(firstErr?.col).toBeGreaterThanOrEqual(1);
    });

    it("computes semantic diffs across contracts and form fields", async () => {
      const baseFiles = FORMA_TEMPLATES["forma-forms"].files;
      const modifiedFormsLisp = (baseFiles["src/forms.lisp"] ?? "").replace(
        `(field "start_date" "Start Date" "date" true "" [] "" 0 "First day of onboarding.")`,
        `(field "start_date" "Preferred Start Date" "date" true "" [] "" 0 "First day of onboarding.")
     (field "tshirt_size" "T-Shirt Size" "select" false "" ["S" "M" "L" "XL"] "" 0 "For welcome swag.")`,
      );
      const headFiles = {
        ...baseFiles,
        "src/forms.lisp": modifiedFormsLisp,
      };

      const diff = await diffFormaProjects(baseFiles, headFiles);
      expect(diff.baseOk).toBe(true);
      expect(diff.headOk).toBe(true);
      expect(diff.addedForms).toHaveLength(0);
      expect(diff.removedForms).toHaveLength(0);

      const addedField = diff.fieldChanges.find(
        (c) => c.fieldName === "tshirt_size" && c.change === "added",
      );
      const modifiedField = diff.fieldChanges.find(
        (c) => c.fieldName === "start_date" && c.change === "modified",
      );
      expect(addedField).toBeDefined();
      expect(addedField?.after?.options).toEqual(["S", "M", "L", "XL"]);
      expect(modifiedField).toBeDefined();
      expect(modifiedField?.before?.label).toBe("Start Date");
      expect(modifiedField?.after?.label).toBe("Preferred Start Date");
    });
  });

  describe("Template registry & provisioning", () => {
    it("identifies Forma repositories and resolves templates", () => {
      expect(FORMA_TEMPLATE_LIST).toHaveLength(2);
      expect(getFormaTemplate("forma-starter")?.id).toBe("forma-starter");
      expect(getFormaTemplate("forma-forms")?.id).toBe("forma-forms");
      expect(getFormaTemplate("nonexistent")).toBeUndefined();

      expect(isFormaRepo(["README.md", "forma.json"])).toBe(true);
      expect(isFormaRepo({ "src/main.lisp": "(+ 1 2)" })).toBe(true);
      expect(isFormaRepo(["README.md", "package.json"])).toBe(false);
    });

    it("provisions a Forma repository via ForgeService", async () => {
      const git = PureTsGitBackendLive.pipe(
        Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
      );
      const forgeLayer = ForgeServiceLive.pipe(
        Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, git, NoopWebhookDispatcherLive)),
      );

      const program = Effect.gen(function* () {
        const forge = yield* ForgeService;
        yield* forge.createUser({ username: "ben", email: "ben@example.com", password: "secret" });
        const provisioned = yield* provisionFormaTemplate(forge, {
          owner: "ben",
          name: "forma-demo",
          templateId: "forma-forms",
        });

        const manifestBytes = yield* forge.readFile("ben", "forma-demo", "main", "forma.json");
        const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
          readonly name: string;
        };
        return { provisioned, manifest };
      }).pipe(Effect.provide(forgeLayer));

      const { provisioned, manifest } = await Effect.runPromise(program);
      expect(provisioned.repo.name).toBe("forma-demo");
      expect(manifest.name).toBe("forma-demo");
    });
  });

  describe("StepRunner (forma/check)", () => {
    const makeCtx = (
      uses: string,
      files: Readonly<Record<string, string>>,
      logs: Array<{ readonly stream: string; readonly message: string }>,
    ): StepExecutionContext => ({
      runId: "run-1",
      jobId: "check",
      stepIndex: 0,
      owner: "ben",
      repo: "forma-demo",
      ref: "refs/heads/main",
      sha: "0".repeat(40),
      step: { name: "Forma Check", uses },
      env: {},
      files,
      log: (message, stream = "stdout") =>
        Effect.sync(() => {
          logs.push({ stream, message });
        }),
    });

    it("passes on valid Forma repository", async () => {
      const logs: Array<{ readonly stream: string; readonly message: string }> = [];
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* StepRunner;
          return yield* runner.runStep(
            makeCtx("forma/check", FORMA_TEMPLATES["forma-forms"].files, logs),
          );
        }).pipe(Effect.provide(makeFormaStepRunnerLayer())),
      );

      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("forma/check passed");
      expect(logs.some((l) => l.message.includes("submit-form"))).toBe(true);
      expect(logs.some((l) => l.message.includes("Employee Onboarding"))).toBe(true);
    });

    it("fails with exitCode 1 and stderr diagnostics on invalid Forma code", async () => {
      const logs: Array<{ readonly stream: string; readonly message: string }> = [];
      const brokenFiles = {
        "forma.json": JSON.stringify({ name: "broken", exports: { ".": "./src/main.lisp" } }),
        "src/main.lisp": `(+ 1 "not-a-number")\n`,
      };
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* StepRunner;
          return yield* runner.runStep(makeCtx("forma/check", brokenFiles, logs));
        }).pipe(Effect.provide(makeFormaStepRunnerLayer())),
      );

      expect(result.exitCode).toBe(1);
      expect(logs.some((l) => l.stream === "stderr")).toBe(true);
    });

    it("delegates non-forma steps to the fallback runner", async () => {
      let fallbackCalled = false;
      const logs: Array<{ readonly stream: string; readonly message: string }> = [];
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* StepRunner;
          return yield* runner.runStep(makeCtx("actions/checkout@v4", {}, logs));
        }).pipe(
          Effect.provide(
            makeFormaStepRunnerLayer({
              runStep: () =>
                Effect.sync(() => {
                  fallbackCalled = true;
                  return { exitCode: 0, output: "fallback-ok" };
                }),
            }),
          ),
        ),
      );

      expect(fallbackCalled).toBe(true);
      expect(result.output).toBe("fallback-ok");
    });
  });
});
