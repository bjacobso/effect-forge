import { Effect, Layer, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { type ActionsError, ActionsService, type StepLog } from "./Engine.js";

const errorToResponse = (err: ActionsError): HttpServerResponse.HttpServerResponse => {
  switch (err._tag) {
    case "ActionsNotFoundError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: `${err.entity} not found: ${err.key}` },
        { status: 404 },
      );
    case "ActionsValidationError":
    case "WorkflowParseError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: err.message },
        { status: 400 },
      );
    case "StepExecutionError":
    case "ActionsStorageError":
      return HttpServerResponse.jsonUnsafe(
        { error: err._tag, message: err.message },
        { status: 500 },
      );
  }
};

const handleActions = <R>(
  eff: Effect.Effect<HttpServerResponse.HttpServerResponse, ActionsError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  Effect.catch(eff, (err) => Effect.succeed(errorToResponse(err)));

const readJsonBody = <T extends Record<string, unknown>>(
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<T, never> =>
  req.json.pipe(
    Effect.map((v) => (typeof v === "object" && v !== null ? (v as T) : ({} as T))),
    Effect.catch(() => Effect.succeed({} as T)),
  );

const queryParam = (req: HttpServerRequest.HttpServerRequest, key: string): string | undefined => {
  const url = new URL(req.url, "http://localhost");
  return url.searchParams.get(key) ?? undefined;
};

const formatLogsAsText = (logs: ReadonlyArray<StepLog>): string =>
  logs
    .map(
      (entry) =>
        `${entry.timestamp} [${entry.jobId}/${entry.stepName}] (${entry.stream}) ${entry.message}`,
    )
    .join("\n");

/**
 * Registers Forgejo-compatible Actions API routes onto an Effect `HttpRouter`:
 * - `GET  /api/v1/repos/:owner/:repo/actions/runs`
 * - `POST /api/v1/repos/:owner/:repo/actions/dispatch`
 * - `GET  /api/v1/repos/:owner/:repo/actions/runs/:runId`
 * - `POST /api/v1/repos/:owner/:repo/actions/runs/:runId/approve`
 * - `POST /api/v1/repos/:owner/:repo/actions/runs/:runId/cancel`
 * - `GET  /api/v1/repos/:owner/:repo/actions/runs/:runId/logs`
 * - `GET  /api/v1/repos/:owner/:repo/actions/runs/:runId/logs/stream` (SSE)
 */
export const ActionsRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const actions = yield* ActionsService;

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/actions/runs", () =>
      handleActions(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repo = params.repo ?? "";
          const runs = yield* actions.listRuns(owner, repo);
          return HttpServerResponse.jsonUnsafe(runs);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/actions/dispatch", (req) =>
      handleActions(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repo = params.repo ?? "";
          const body = yield* readJsonBody<{
            workflow?: string | undefined;
            yaml?: string | undefined;
            event?: string | undefined;
            ref?: string | undefined;
            sha?: string | undefined;
            inputs?: Record<string, string> | undefined;
            secrets?: Record<string, string> | undefined;
            environment?: string | undefined;
            requireApproval?: boolean | undefined;
            timeoutMs?: number | undefined;
            async?: boolean | undefined;
          }>(req);

          const run = yield* actions.dispatch({
            owner,
            repo,
            ...(body.workflow !== undefined ? { workflow: body.workflow } : {}),
            ...(body.yaml !== undefined ? { yaml: body.yaml } : {}),
            ...(body.event !== undefined ? { event: body.event } : {}),
            ...(body.ref !== undefined ? { ref: body.ref } : {}),
            ...(body.sha !== undefined ? { sha: body.sha } : {}),
            ...(body.inputs !== undefined ? { inputs: body.inputs } : {}),
            ...(body.secrets !== undefined ? { secrets: body.secrets } : {}),
            ...(body.environment !== undefined ? { environment: body.environment } : {}),
            ...(body.requireApproval !== undefined
              ? { requireApproval: body.requireApproval }
              : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...(body.async !== undefined ? { async: body.async } : {}),
          });
          return HttpServerResponse.jsonUnsafe(run, { status: 201 });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/actions/runs/:runId", () =>
      handleActions(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repo = params.repo ?? "";
          const runId = params.runId ?? "";
          const run = yield* actions.getRun(owner, repo, runId);
          return HttpServerResponse.jsonUnsafe(run);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/actions/runs/:runId/approve", (req) =>
      handleActions(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repo = params.repo ?? "";
          const runId = params.runId ?? "";
          yield* actions.getRun(owner, repo, runId);
          const body = yield* readJsonBody<{ approver?: string | undefined }>(req);
          const approver = body.approver?.trim() || "admin";
          const approved = yield* actions.approveRun(runId, approver);
          return HttpServerResponse.jsonUnsafe(approved);
        }),
      ),
    );

    yield* router.add("POST", "/api/v1/repos/:owner/:repo/actions/runs/:runId/cancel", () =>
      handleActions(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repo = params.repo ?? "";
          const runId = params.runId ?? "";
          yield* actions.getRun(owner, repo, runId);
          const cancelled = yield* actions.cancelRun(runId);
          return HttpServerResponse.jsonUnsafe(cancelled);
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/actions/runs/:runId/logs", (req) =>
      handleActions(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repo = params.repo ?? "";
          const runId = params.runId ?? "";
          const logs = yield* actions.getRunLogs(owner, repo, runId);
          const format = queryParam(req, "format");
          const accept = req.headers["accept"] ?? "";
          if (format === "text" || accept.includes("text/plain")) {
            return HttpServerResponse.text(formatLogsAsText(logs), {
              headers: { "content-type": "text/plain; charset=utf-8" },
            });
          }
          return HttpServerResponse.jsonUnsafe({ runId, logs });
        }),
      ),
    );

    yield* router.add("GET", "/api/v1/repos/:owner/:repo/actions/runs/:runId/logs/stream", () =>
      handleActions(
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repo = params.repo ?? "";
          const runId = params.runId ?? "";
          const initialRun = yield* actions.getRun(owner, repo, runId);
          const encoder = new TextEncoder();

          const logEvents = actions.streamRunLogs(owner, repo, runId).pipe(
            Stream.map((entry) => encoder.encode(`data: ${JSON.stringify(entry)}\n\n`)),
            Stream.catch(() => Stream.empty),
          );

          const doneEvent = Stream.fromEffect(
            actions.getRun(owner, repo, runId).pipe(
              Effect.map((r) =>
                encoder.encode(`event: done\ndata: ${JSON.stringify({ status: r.status })}\n\n`),
              ),
              Effect.catch(() =>
                Effect.succeed(
                  encoder.encode(
                    `event: done\ndata: ${JSON.stringify({ status: initialRun.status })}\n\n`,
                  ),
                ),
              ),
            ),
          );

          const sseStream = Stream.concat(logEvents, doneEvent);
          return HttpServerResponse.stream(sseStream, {
            contentType: "text/event-stream; charset=utf-8",
            headers: {
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }),
      ),
    );
  }),
);

/**
 * Convenience helper to turn `ActionsRoutesLive` + an `ActionsService` layer
 * into a standard Web `Request => Promise<Response>` handler.
 */
export const makeActionsWebHandler = <E>(actionsLayer: Layer.Layer<ActionsService, E>) =>
  HttpRouter.toWebHandler(ActionsRoutesLive.pipe(Layer.provide(actionsLayer)));
