import {
  ActionsService,
  type ActionsServiceShape,
  discoverAndRunWorkflows,
  type WorkflowRun,
} from "@effect-forge/actions";
import {
  type ForgeGitEvent,
  ForgeService,
  type ForgeServiceShape,
  GitEventDispatcher,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import type {
  CloudflareQueueBatchLike,
  CloudflareQueueLike,
  DurableObjectNamespaceLike,
} from "./Bindings.js";

const runGitEvent = (
  event: ForgeGitEvent,
  actions: ActionsServiceShape,
  forge: ForgeServiceShape,
): Effect.Effect<ReadonlyArray<WorkflowRun>> => {
  const trigger =
    event._tag === "Push"
      ? discoverAndRunWorkflows(event.owner, event.name, "push", event.ref, event.commitOid)
      : discoverAndRunWorkflows(
          event.owner,
          event.name,
          "pull_request",
          event.headRef,
          event.commitOid,
        );
  return trigger.pipe(
    Effect.provide(
      Layer.merge(Layer.succeed(ActionsService, actions), Layer.succeed(ForgeService, forge)),
    ),
  );
};

/**
 * `GitEventDispatcher` layer that enqueues `ForgeGitEvent` payloads onto a
 * Cloudflare Queue so `git push` / `POST /api/v1/repos/provision` return immediately
 * while workflows execute asynchronously in a Queue consumer.
 */
export const makeQueueGitEventDispatcherLayer = (
  queue: CloudflareQueueLike,
): Layer.Layer<GitEventDispatcher> =>
  Layer.succeed(GitEventDispatcher, {
    emit: (event) =>
      Effect.tryPromise({
        try: () => queue.send(event),
        catch: (err) => err,
      }).pipe(Effect.catch(() => Effect.void)),
  });

/**
 * Cloudflare Queue consumer handler that executes discovered workflows for every
 * `ForgeGitEvent` message in the batch and acknowledges each processed message.
 */
export const handleActionsQueueBatch = async (
  batch: CloudflareQueueBatchLike<ForgeGitEvent>,
  actions: ActionsServiceShape,
  forge: ForgeServiceShape,
): Promise<ReadonlyArray<WorkflowRun>> => {
  const allRuns: Array<WorkflowRun> = [];
  for (const msg of batch.messages) {
    try {
      const runs = await Effect.runPromise(runGitEvent(msg.body, actions, forge));
      allRuns.push(...runs);
      msg.ack?.();
    } catch (err) {
      msg.retry?.();
      throw err;
    }
  }
  return allRuns;
};

/**
 * `GitEventDispatcher` layer that dispatches `ForgeGitEvent` payloads to a
 * dedicated `ActionRunnerDurableObject` via `POST https://action-runner-do/dispatch`.
 */
export const makeActionRunnerDoGitEventDispatcherLayer = (
  ns: DurableObjectNamespaceLike,
): Layer.Layer<GitEventDispatcher> =>
  Layer.succeed(GitEventDispatcher, {
    emit: (event) =>
      Effect.tryPromise({
        try: async () => {
          const stub = ns.get(ns.idFromName(`${event.owner}/${event.name}`));
          await stub.fetch("https://action-runner-do/dispatch", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(event),
          });
        },
        catch: (err) => err,
      }).pipe(Effect.catch(() => Effect.void)),
  });

/**
 * Inside `ActionRunnerDurableObject.fetch(request)`: executes discovered workflows
 * for a dispatched `ForgeGitEvent` and returns `{ ok: true, runs }`.
 */
export const handleActionRunnerDurableObjectRequest = async (
  request: Request,
  actions: ActionsServiceShape,
  forge: ForgeServiceShape,
): Promise<Response> => {
  const url = new URL(request.url);
  const op = url.pathname.replace(/^\/+/, "");
  if (op !== "dispatch" || request.method !== "POST") {
    return new Response("Not Found", { status: 404 });
  }

  try {
    const event = (await request.json()) as ForgeGitEvent;
    if (!event || (event._tag !== "Push" && event._tag !== "PullRequest")) {
      return Response.json({ ok: false, error: "Invalid ForgeGitEvent payload" }, { status: 400 });
    }
    const runs = await Effect.runPromise(runGitEvent(event, actions, forge));
    return Response.json({ ok: true, runs });
  } catch (err) {
    return Response.json({ ok: false, error: String(err) }, { status: 500 });
  }
};
