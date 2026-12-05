import { Effect, Layer, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  inMemoryStepRunner,
  type LogStream,
  StepExecutionError,
  type StepExecutionContext,
  type StepExecutionResult,
  StepRunner,
  type StepRunnerShape,
} from "./Engine.js";

export type EffectStepHandler = (
  ctx: StepExecutionContext,
) => Effect.Effect<StepExecutionResult, StepExecutionError>;

/**
 * Built-in in-isolate `effect/validate-json` step handler.
 * Validates all `.json` files in `ctx.files` and reports parse errors.
 */
export const validateJsonStepHandler: EffectStepHandler = (ctx) =>
  Effect.gen(function* () {
    const files = ctx.files ?? {};
    const jsonEntries = Object.entries(files).filter(([path]) =>
      path.toLowerCase().endsWith(".json"),
    );

    if (jsonEntries.length === 0) {
      yield* ctx.log("No .json files found in repository snapshot", "system");
      return { exitCode: 0, output: "No .json files found" };
    }

    const errors: Array<string> = [];
    for (const [path, content] of jsonEntries) {
      try {
        JSON.parse(content);
        yield* ctx.log(`Valid JSON: ${path}`, "stdout");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const line = `Invalid JSON in ${path}: ${msg}`;
        yield* ctx.log(line, "stderr");
        errors.push(line);
      }
    }

    if (errors.length > 0) {
      return { exitCode: 1, output: errors.join("\n") };
    }

    yield* ctx.log(`Validated ${jsonEntries.length} JSON file(s) successfully`, "stdout");
    return { exitCode: 0, output: `Validated ${jsonEntries.length} JSON file(s)` };
  });

export const BUILTIN_EFFECT_STEP_HANDLERS: Readonly<Record<string, EffectStepHandler>> = {
  "effect/validate-json": validateJsonStepHandler,
};

/**
 * Creates a `StepRunner` layer that executes `uses: effect/<name>` steps
 * directly in-isolate (zero container cold start, Cloudflare Worker native).
 *
 * Includes the built-in `effect/validate-json` handler by default and merges
 * any custom `handlers`. Non-`effect/` steps delegate to `fallback` (or the
 * default in-memory runner).
 */
export const makeEffectStepRunnerLayer = (
  handlers?: Readonly<Record<string, EffectStepHandler>>,
  fallback?: StepRunnerShape,
): Layer.Layer<StepRunner> => {
  const registry = new Map<string, EffectStepHandler>(Object.entries(BUILTIN_EFFECT_STEP_HANDLERS));
  if (handlers) {
    for (const [key, handler] of Object.entries(handlers)) {
      registry.set(key, handler);
      if (!key.startsWith("effect/")) {
        registry.set(`effect/${key}`, handler);
      }
    }
  }

  const fallbackRunner = fallback ?? inMemoryStepRunner;

  return Layer.succeed(StepRunner, {
    runStep: (ctx) => {
      const uses = ctx.step.uses;
      if (uses !== undefined && uses.startsWith("effect/")) {
        const handler = registry.get(uses);
        if (!handler) {
          return Effect.fail(
            new StepExecutionError({
              message: `Unknown effect step handler: ${uses}`,
              exitCode: 1,
            }),
          );
        }
        return handler(ctx);
      }
      return fallbackRunner.runStep(ctx);
    },
  });
};

export interface HttpSandboxStepRunnerOptions {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
}

interface SandboxResponseLog {
  readonly message: string;
  readonly stream?: LogStream | undefined;
}

interface SandboxResponseBody {
  readonly exitCode?: number | undefined;
  readonly logs?: ReadonlyArray<string | SandboxResponseLog> | undefined;
  readonly output?: string | undefined;
}

/**
 * Creates a remote HTTP `StepRunner` layer targeting a Cloudflare Container,
 * Sandbox, or external Worker runner endpoint.
 *
 * POSTs `{ repoId, sha, ref, files, step, env }` and parses `{ exitCode, logs }`.
 */
export const makeHttpSandboxStepRunnerLayer = (
  options: HttpSandboxStepRunnerOptions,
): Layer.Layer<StepRunner> =>
  Layer.effect(
    StepRunner,
    Effect.gen(function* () {
      const maybeClient = yield* Effect.serviceOption(HttpClient.HttpClient);
      const getFetchClient = Effect.gen(function* () {
        return yield* HttpClient.HttpClient;
      }).pipe(Effect.provide(FetchHttpClient.layer));

      const client =
        options.fetcher !== undefined
          ? yield* getFetchClient.pipe(
              Effect.provideService(FetchHttpClient.Fetch, options.fetcher),
            )
          : Option.isSome(maybeClient)
            ? maybeClient.value
            : yield* getFetchClient;

      return {
        runStep: (ctx) =>
          Effect.gen(function* () {
            const payload = {
              repoId: `${ctx.owner}/${ctx.repo}`,
              owner: ctx.owner,
              repo: ctx.repo,
              runId: ctx.runId,
              jobId: ctx.jobId,
              ...(ctx.sha !== undefined ? { sha: ctx.sha } : {}),
              ref: ctx.ref,
              files: ctx.files ?? {},
              step: ctx.step,
              env: ctx.env,
            };

            const req = HttpClientRequest.post(options.endpoint).pipe(
              HttpClientRequest.setHeaders({
                "content-type": "application/json",
                ...options.headers,
              }),
              HttpClientRequest.bodyJsonUnsafe(payload),
            );

            const response = yield* client.execute(req).pipe(
              Effect.mapError(
                (err) =>
                  new StepExecutionError({
                    message: `HTTP sandbox request failed: ${String(err)}`,
                    exitCode: 1,
                  }),
              ),
            );

            if (response.status < 200 || response.status >= 300) {
              const text = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
              return yield* Effect.fail(
                new StepExecutionError({
                  message: `HTTP sandbox returned status ${response.status}${text ? `: ${text}` : ""}`,
                  exitCode: 1,
                }),
              );
            }

            const data = yield* response.json.pipe(
              Effect.map((v) => v as SandboxResponseBody),
              Effect.mapError(
                (err) =>
                  new StepExecutionError({
                    message: `Invalid JSON response from HTTP sandbox: ${String(err)}`,
                    exitCode: 1,
                  }),
              ),
            );

            const logs = data.logs ?? [];
            for (const entry of logs) {
              if (typeof entry === "string") {
                yield* ctx.log(entry, "stdout");
              } else if (entry && typeof entry.message === "string") {
                yield* ctx.log(entry.message, entry.stream ?? "stdout");
              }
            }

            const exitCode = typeof data.exitCode === "number" ? data.exitCode : 0;
            return {
              exitCode,
              ...(data.output !== undefined ? { output: data.output } : {}),
            };
          }),
      };
    }),
  );
