import {
  inMemoryStepRunner,
  type StepExecutionContext,
  StepExecutionError,
  type StepExecutionResult,
  StepRunner,
  type StepRunnerShape,
} from "@effect-forge/actions";
import { Effect, Layer } from "effect";
import { evaluateFormaProject } from "./Engine.js";

export const FORMA_CHECK_ACTION = "forma/check";

const isFormaCheckAction = (uses: string | undefined): boolean =>
  uses !== undefined && (uses === FORMA_CHECK_ACTION || uses.startsWith(`${FORMA_CHECK_ACTION}@`));

/**
 * In-isolate CI step handler for `uses: forma/check`.
 * Typechecks, checks effects, expands, and evaluates all Forma files in `ctx.files`.
 */
export const formaCheckStepHandler = (
  ctx: StepExecutionContext,
): Effect.Effect<StepExecutionResult, StepExecutionError> =>
  Effect.gen(function* () {
    const files = ctx.files ?? {};
    const entryOverride = ctx.step.with?.entry ?? ctx.step.with?.file;

    yield* ctx.log("Running forma/check in-isolate...", "system");

    const result = yield* Effect.tryPromise({
      try: () =>
        evaluateFormaProject(
          files,
          entryOverride !== undefined ? { entryFile: entryOverride } : undefined,
        ),
      catch: (err) =>
        new StepExecutionError({
          message: `Forma engine failed: ${err instanceof Error ? err.message : String(err)}`,
          exitCode: 1,
        }),
    });

    if (result.entryFile) {
      yield* ctx.log(
        `Entry: ${result.entryFile} (${result.files.length} .lisp file(s), ${result.durationMs}ms)`,
        "stdout",
      );
    }

    if (result.inferredType) {
      yield* ctx.log(`Inferred type: ${result.inferredType}`, "stdout");
    }

    if (result.contracts.length > 0) {
      yield* ctx.log(`Contracts (${result.contracts.length}):`, "stdout");
      for (const c of result.contracts) {
        const effSuffix =
          c.effects && c.effects.length > 0 ? ` [effects: ${c.effects.join(", ")}]` : "";
        const errSuffix =
          c.errors && c.errors.length > 0 ? ` [errors: ${c.errors.join(", ")}]` : "";
        yield* ctx.log(`  [${c.kind}] ${c.name} :: ${c.type}${errSuffix}${effSuffix}`, "stdout");
      }
    }

    if (result.forms.length > 0) {
      yield* ctx.log(
        `Elaborated forms (${result.forms.length}): ${result.forms.map((f) => `${f.title} (${f.fields.length} fields)`).join(", ")}`,
        "stdout",
      );
    }

    for (const diag of result.diagnostics) {
      const stream = diag.severity === "error" ? "stderr" : "stdout";
      const line = `${diag.file}:${diag.line}:${diag.col} [${diag.severity}] ${diag.code}: ${diag.message}`;
      yield* ctx.log(line, stream);
    }

    if (!result.ok) {
      const errorCount = result.diagnostics.filter((d) => d.severity === "error").length;
      const summary = `forma/check failed with ${errorCount} error(s)`;
      yield* ctx.log(summary, "stderr");
      return { exitCode: 1, output: summary };
    }

    const summary = `forma/check passed (${result.contracts.length} contract(s), ${result.forms.length} form(s))`;
    yield* ctx.log(summary, "stdout");
    return { exitCode: 0, output: summary };
  });

/**
 * Wraps an existing `StepRunnerShape` so `uses: forma/check` runs in-isolate
 * while all other steps delegate to `fallback`.
 */
export const wrapStepRunnerWithForma = (fallback: StepRunnerShape): StepRunnerShape => ({
  runStep: (ctx) => {
    if (isFormaCheckAction(ctx.step.uses)) {
      return formaCheckStepHandler(ctx);
    }
    return fallback.runStep(ctx);
  },
});

/**
 * Creates a `StepRunner` layer that handles `uses: forma/check` in-isolate
 * and delegates all other steps to `fallback` (or `inMemoryStepRunner`).
 */
export const makeFormaStepRunnerLayer = (fallback?: StepRunnerShape): Layer.Layer<StepRunner> =>
  Layer.succeed(StepRunner, wrapStepRunnerWithForma(fallback ?? inMemoryStepRunner));

/**
 * Wraps an existing `Layer<StepRunner, E, R>` so `uses: forma/check` runs in-isolate
 * while preserving all other step runners (e.g. `NodeShellStepRunner`, `ArchilStepRunner`,
 * or `makeEffectStepRunnerLayer`).
 */
export const makeFormaStepRunnerLayerFromLayer = <E, R>(
  fallbackLayer: Layer.Layer<StepRunner, E, R>,
): Layer.Layer<StepRunner, E, R> =>
  Layer.effect(
    StepRunner,
    Effect.gen(function* () {
      const fallback = yield* StepRunner;
      return wrapStepRunnerWithForma(fallback);
    }),
  ).pipe(Layer.provide(fallbackLayer));
