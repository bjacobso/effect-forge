import { RepositorySchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { pageShell } from "./Layout.js";
import {
  type CheckRowItem,
  ChecksCard,
  DagCard,
  PanelCard,
  type RuneStatus,
  SplitPane,
} from "./primitives.js";

export const RunStatusSchema = Schema.Literals(["queued", "running", "success", "failure"]);
export const StepStatusSchema = Schema.Literals([
  "queued",
  "running",
  "success",
  "failure",
  "skipped",
]);
export const LogStreamSchema = Schema.Literals(["stdout", "stderr", "system"]);

export const StepLogViewSchema = Schema.Struct({
  timestamp: Schema.String,
  jobId: Schema.String,
  stepIndex: Schema.Number,
  stepName: Schema.String,
  stream: LogStreamSchema,
  message: Schema.String,
});
export type StepLogView = typeof StepLogViewSchema.Type;

export const StepRunViewSchema = Schema.Struct({
  index: Schema.Number,
  name: Schema.String,
  command: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  status: StepStatusSchema,
  exitCode: Schema.optional(Schema.Number),
  startedAt: Schema.optional(Schema.String),
  completedAt: Schema.optional(Schema.String),
});
export type StepRunView = typeof StepRunViewSchema.Type;

export const JobRunViewSchema = Schema.Struct({
  jobId: Schema.String,
  name: Schema.String,
  runsOn: Schema.String,
  status: RunStatusSchema,
  steps: Schema.Array(StepRunViewSchema),
  startedAt: Schema.optional(Schema.String),
  completedAt: Schema.optional(Schema.String),
});
export type JobRunView = typeof JobRunViewSchema.Type;

export const WorkflowRunViewSchema = Schema.Struct({
  id: Schema.String,
  executionId: Schema.String,
  owner: Schema.String,
  repo: Schema.String,
  workflowName: Schema.String,
  workflowPath: Schema.optional(Schema.String),
  event: Schema.String,
  ref: Schema.String,
  sha: Schema.optional(Schema.String),
  status: RunStatusSchema,
  jobs: Schema.Array(JobRunViewSchema),
  createdAt: Schema.String,
  startedAt: Schema.optional(Schema.String),
  completedAt: Schema.optional(Schema.String),
});
export type WorkflowRunView = typeof WorkflowRunViewSchema.Type;

const runStatusBadgeClass = (
  status: "queued" | "running" | "success" | "failure" | "skipped",
): string => {
  switch (status) {
    case "success":
      return "badge badge-open";
    case "failure":
      return "badge badge-closed";
    case "running":
      return "badge badge-accent";
    case "queued":
      return "badge badge-warn";
    case "skipped":
      return "badge";
  }
};

const toRuneStatus = (
  status: "queued" | "running" | "success" | "failure" | "skipped",
): RuneStatus => {
  switch (status) {
    case "success":
      return "success";
    case "failure":
      return "failure";
    case "running":
      return "running";
    case "queued":
      return "pending";
    case "skipped":
      return "muted";
  }
};

export const ActionsListPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  runs: Schema.Array(WorkflowRunViewSchema),
  workflows: Schema.optional(Schema.Array(Schema.String)),
  actionsEnabled: Schema.optional(Schema.Boolean),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ActionsListPageProps = typeof ActionsListPagePropsSchema.Type;

export const ActionsListPageComponent = Html.component({
  name: "ActionsListPage",
  props: ActionsListPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Actions · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, runs, currentUser, error } = h.props;
    const workflows = h.props.workflows ?? [];
    const actionsEnabled = h.props.actionsEnabled ?? true;
    const baseHref = `/${repo.owner}/${repo.name}/actions`;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "actions",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Actions" },
      ],
      content: h.div.children(
        error ? h.div.class("form-error").children(error) : undefined,
        !actionsEnabled
          ? PanelCard(h, {
              title: "Actions Unavailable",
              noPadding: true,
              body: h.div
                .class("empty-state")
                .children("ActionsService is not enabled on this server instance."),
            })
          : h.div.children(
              PanelCard(h, {
                title: "Dispatch Workflow",
                body: h.form
                  .attr("method", "post")
                  .attr("action", `${baseHref}/dispatch`)
                  .children(
                    h.div.class("grid-2").children(
                      h.div.class("form-group").children(
                        h.label
                          .class("form-label")
                          .attr("for", "workflow")
                          .children("Workflow Name / Path"),
                        h.input
                          .class("form-input")
                          .attr("id", "workflow")
                          .attr("name", "workflow")
                          .attr("type", "text")
                          .attr("placeholder", workflows[0] ?? "validate.yml")
                          .value(workflows[0] ?? ""),
                      ),
                      h.div
                        .class("form-group")
                        .children(
                          h.label.class("form-label").attr("for", "ref").children("Ref / Branch"),
                          h.input
                            .class("form-input mono")
                            .attr("id", "ref")
                            .attr("name", "ref")
                            .attr("type", "text")
                            .value(repo.defaultBranch),
                        ),
                    ),
                    h.div
                      .class("form-actions")
                      .children(
                        h.button
                          .class("btn btn-primary")
                          .attr("type", "submit")
                          .children("Dispatch Workflow"),
                      ),
                  ),
              }),
              PanelCard(h, {
                title: "Workflow Runs",
                headerRight: h.span.class("badge").children(`${runs.length}`),
                noPadding: true,
                body:
                  runs.length === 0
                    ? h.div.class("empty-state").children("No workflow runs recorded yet.")
                    : h.ul.class("list").children(
                        ...runs.map((run) =>
                          h.li.class("list-item").children(
                            h.div.children(
                              h.div.children(
                                h.span.class(runStatusBadgeClass(run.status)).children(run.status),
                                " ",
                                h.a
                                  .attr("href", `${baseHref}/runs/${encodeURIComponent(run.id)}`)
                                  .children(run.workflowName),
                                " ",
                                h.span.class("badge").children(run.event),
                                " ",
                                h.span.class("badge badge-accent mono").children(run.ref),
                                run.sha ? " " : undefined,
                                run.sha
                                  ? h.span.class("badge mono").children(run.sha.slice(0, 7))
                                  : undefined,
                              ),
                              h.div
                                .class("muted")
                                .children(
                                  `Run ${run.id} · ${run.createdAt}${run.workflowPath ? ` · ${run.workflowPath}` : ""}`,
                                ),
                            ),
                            h.a
                              .class("btn")
                              .attr("href", `${baseHref}/runs/${encodeURIComponent(run.id)}`)
                              .children("View Logs"),
                          ),
                        ),
                      ),
              }),
            ),
      ),
    });
  },
});

export const ActionRunDetailPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  run: WorkflowRunViewSchema,
  logs: Schema.Array(StepLogViewSchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ActionRunDetailPageProps = typeof ActionRunDetailPagePropsSchema.Type;

export const ActionRunDetailPageComponent = Html.component({
  name: "ActionRunDetailPage",
  props: ActionRunDetailPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(
      `${$.props.run.workflowName} (${$.props.run.status}) · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`,
    ),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, run, logs, currentUser } = h.props;
    const actionsHref = `/${repo.owner}/${repo.name}/actions`;
    const encodedOwner = encodeURIComponent(repo.owner);
    const encodedRepo = encodeURIComponent(repo.name);
    const encodedRunId = encodeURIComponent(run.id);
    const rawLogsHref = `/api/v1/repos/${encodedOwner}/${encodedRepo}/actions/runs/${encodedRunId}/logs?format=text`;
    const streamLogsUrl = `/api/v1/repos/${encodedOwner}/${encodedRepo}/actions/runs/${encodedRunId}/logs/stream`;
    const isActive = run.status === "queued" || run.status === "running";

    const liveStreamScript = `(function(){if(typeof EventSource==="undefined")return;var term=document.getElementById("action-log-terminal");if(!term)return;var badge=document.getElementById("live-log-badge");var es=new EventSource(${JSON.stringify(streamLogsUrl)});es.onmessage=function(ev){try{var entry=JSON.parse(ev.data);var row=document.createElement("div");row.className=entry.stream==="stderr"?"log-line log-stderr":entry.stream==="system"?"log-line log-system":"log-line";var ts=document.createElement("span");ts.className="log-time";ts.textContent=entry.timestamp||"";var msg=document.createElement("span");msg.textContent="["+entry.jobId+"/"+entry.stepName+"] "+entry.message;row.appendChild(ts);row.appendChild(msg);term.appendChild(row);}catch(_){}};es.addEventListener("done",function(){es.close();if(badge){badge.textContent="Completed";}});es.onerror=function(){es.close();};})();`;

    const dagNodes = run.jobs.map((job, idx) => ({
      id: job.jobId,
      label: job.name,
      subtitle: job.runsOn,
      status: toRuneStatus(job.status),
      dependsOn: idx > 0 ? [run.jobs[idx - 1]!.jobId] : [],
    }));

    const stepChecks: Array<CheckRowItem> = run.jobs.flatMap((job) =>
      job.steps.map((step) => ({
        title: `${step.index + 1}. ${step.name}`,
        subtitle: step.uses
          ? `uses: ${step.uses}`
          : step.command
            ? `run: ${step.command}`
            : job.name,
        status: toRuneStatus(step.status),
        ...(step.exitCode !== undefined ? { meta: `exit ${step.exitCode}` } : {}),
      })),
    );

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "actions",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Actions", href: actionsHref },
        { label: run.id },
      ],
      content: h.div.children(
        h.div
          .class("toolbar")
          .children(
            h.div.children(
              h.h2.children(run.workflowName),
              h.div
                .class("branch-selector")
                .children(
                  h.span.class(runStatusBadgeClass(run.status)).children(run.status),
                  isActive
                    ? h.span
                        .attr("id", "live-log-badge")
                        .class("badge badge-accent")
                        .children("Live")
                    : undefined,
                  h.span.class("badge").children(run.event),
                  h.span.class("badge badge-accent mono").children(run.ref),
                  run.sha ? h.span.class("badge mono").children(run.sha.slice(0, 7)) : undefined,
                  h.span.class("muted").children(`Created ${run.createdAt}`),
                ),
            ),
            h.div
              .class("branch-selector")
              .children(
                h.a.class("btn").attr("href", rawLogsHref).children("Raw Logs"),
                h.a.class("btn").attr("href", actionsHref).children("Back to Actions"),
              ),
          ),
        SplitPane(h, {
          sidebar: [
            ChecksCard(h, {
              title: "Steps",
              summary: `${stepChecks.filter((c) => c.status === "success").length}/${stepChecks.length} passed`,
              checks:
                stepChecks.length > 0
                  ? stepChecks
                  : [{ title: "Waiting for steps", status: toRuneStatus(run.status) }],
            }),
          ],
          main: [
            dagNodes.length > 0
              ? DagCard(h, {
                  title: "Workflow DAG",
                  nodes: dagNodes,
                })
              : undefined,
            ...run.jobs.map((job) =>
              PanelCard(h, {
                title: job.name,
                headerRight: h.span
                  .class("branch-selector")
                  .children(
                    h.span.class(runStatusBadgeClass(job.status)).children(job.status),
                    h.span.class("badge mono").children(job.runsOn),
                  ),
                noPadding: true,
                body:
                  job.steps.length === 0
                    ? h.div.class("empty-state").children("No steps in this job.")
                    : h.ul
                        .class("list")
                        .children(
                          ...job.steps.map((step) =>
                            h.li
                              .class("list-item")
                              .children(
                                h.div.children(
                                  h.div.children(
                                    h.span
                                      .class(runStatusBadgeClass(step.status))
                                      .children(step.status),
                                    " ",
                                    h.strong.children(`${step.index + 1}. ${step.name}`),
                                  ),
                                  step.uses
                                    ? h.div.class("muted mono").children(`uses: ${step.uses}`)
                                    : step.command
                                      ? h.div.class("muted mono").children(`run: ${step.command}`)
                                      : undefined,
                                ),
                                step.exitCode !== undefined
                                  ? h.span.class("badge mono").children(`exit ${step.exitCode}`)
                                  : undefined,
                              ),
                          ),
                        ),
              }),
            ),
            PanelCard(h, {
              title: "Step Logs",
              headerRight: h.span.class("badge").children(`${logs.length}`),
              noPadding: true,
              body:
                logs.length === 0 && !isActive
                  ? h.div.class("empty-state").children("No logs captured for this run.")
                  : h.pre
                      .attr("id", "action-log-terminal")
                      .class("log-terminal")
                      .children(
                        ...logs.map((entry) =>
                          h.div
                            .class(
                              entry.stream === "stderr"
                                ? "log-line log-stderr"
                                : entry.stream === "system"
                                  ? "log-line log-system"
                                  : "log-line",
                            )
                            .children(
                              h.span.class("log-time").children(entry.timestamp),
                              h.span.children(
                                `[${entry.jobId}/${entry.stepName}] ${entry.message}`,
                              ),
                            ),
                        ),
                      ),
            }),
          ],
        }),
        isActive ? h.el("script", liveStreamScript) : undefined,
      ),
    });
  },
});
