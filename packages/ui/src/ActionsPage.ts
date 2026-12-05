import { RepositorySchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { formatTimestamp, pageShell, shortRef } from "./Layout.js";
import {
  Badge,
  type BadgeTone,
  Button,
  type CheckRowItem,
  ChecksCard,
  DagCard,
  EmptyState,
  Field,
  FormError,
  inputClass,
  PageHeader,
  PanelCard,
  type RuneStatus,
  SplitPane,
  x,
} from "./primitives.js";

export const RunStatusSchema = Schema.Literals([
  "queued",
  "waiting_for_approval",
  "running",
  "success",
  "failure",
  "cancelled",
]);
export const StepStatusSchema = Schema.Literals([
  "queued",
  "waiting_for_approval",
  "running",
  "success",
  "failure",
  "cancelled",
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

type AnyRunStatus =
  | "queued"
  | "waiting_for_approval"
  | "running"
  | "success"
  | "failure"
  | "cancelled"
  | "skipped";

const runStatusTone = (status: AnyRunStatus): BadgeTone => {
  switch (status) {
    case "success":
      return "success";
    case "failure":
      return "danger";
    case "running":
      return "accent";
    case "queued":
    case "waiting_for_approval":
      return "warning";
    case "cancelled":
    case "skipped":
      return "default";
  }
};

const RunStatusBadge = <Msg>(h: Html.H<Msg>, status: AnyRunStatus) =>
  Badge(h, { label: status, tone: runStatusTone(status) });

/** "1.2s" / "340ms" between two ISO timestamps, if both are present. */
const formatDuration = (startedAt?: string, completedAt?: string): string | undefined => {
  if (!startedAt || !completedAt) return undefined;
  const ms = new Date(completedAt).getTime() - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
};

const toRuneStatus = (status: AnyRunStatus): RuneStatus => {
  switch (status) {
    case "success":
      return "success";
    case "failure":
      return "failure";
    case "running":
      return "running";
    case "queued":
    case "waiting_for_approval":
      return "pending";
    case "cancelled":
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
      content: h.div.class(x("stack")).children(
        FormError(h, error),
        !actionsEnabled
          ? PanelCard(h, {
              title: "Actions Unavailable",
              noPadding: true,
              body: EmptyState(h, "ActionsService is not enabled on this server instance."),
            })
          : undefined,
        actionsEnabled
          ? PanelCard(h, {
              title: "Workflow Runs",
              headerRight: Badge(h, { label: `${runs.length}` }),
              noPadding: true,
              body:
                runs.length === 0
                  ? EmptyState(h, "No workflow runs recorded yet.")
                  : h.ul.class(x("list")).children(
                      ...runs.map((run) => {
                        const runHref = `${baseHref}/runs/${encodeURIComponent(run.id)}`;
                        return h.li
                          .class(x("listItem"))
                          .children(
                            h.div
                              .class(x("listItemMain"))
                              .children(
                                h.div
                                  .class(x("inlineRow"))
                                  .children(
                                    RunStatusBadge(h, run.status),
                                    h.a
                                      .class(x("quietLink"))
                                      .attr("href", runHref)
                                      .children(run.workflowName),
                                    Badge(h, { label: shortRef(run.ref), mono: true }),
                                  ),
                                h.div
                                  .class(x("listItemMeta"))
                                  .children(
                                    [
                                      run.event,
                                      run.sha ? run.sha.slice(0, 7) : undefined,
                                      formatTimestamp(run.createdAt),
                                      run.workflowPath,
                                    ]
                                      .filter((part) => part !== undefined && part !== "")
                                      .join(" · "),
                                  ),
                              ),
                            Button(h, { label: "View Logs", href: runHref, size: "sm" }),
                          );
                      }),
                    ),
            })
          : undefined,
        actionsEnabled
          ? PanelCard(h, {
              title: "Dispatch Workflow",
              body: h.form
                .attr("method", "post")
                .attr("action", `${baseHref}/dispatch`)
                .children(
                  h.div.class(x("grid2")).children(
                    Field(h, {
                      label: "Workflow name or path",
                      htmlFor: "workflow",
                      control: h.input
                        .class(inputClass(true))
                        .attr("id", "workflow")
                        .attr("name", "workflow")
                        .attr("type", "text")
                        .attr("placeholder", workflows[0] ?? "validate.yml")
                        .value(workflows[0] ?? ""),
                    }),
                    Field(h, {
                      label: "Ref or branch",
                      htmlFor: "ref",
                      control: h.input
                        .class(inputClass(true))
                        .attr("id", "ref")
                        .attr("name", "ref")
                        .attr("type", "text")
                        .value(repo.defaultBranch),
                    }),
                  ),
                  h.div
                    .class(x("formActions"))
                    .children(
                      Button(h, { label: "Dispatch Workflow", type: "submit", variant: "primary" }),
                    ),
                ),
            })
          : undefined,
      ),
    });
  },
});

/** "2026-12-04T22:59:33.199Z" -> "22:59:33.199" for dense log gutters. */
const logTime = (timestamp: string): string => timestamp.replace(/^.*T/, "").replace(/Z$/, "");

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

    const logLineClass = {
      stdout: x("logLine"),
      stderr: x("logLine", "logStderr"),
      system: x("logLine", "logSystem"),
    } as const;
    const logTimeClass = x("logTime");
    const logScopeClass = x("logScope");

    const liveStreamScript = `(function(){if(typeof EventSource==="undefined")return;var term=document.getElementById("action-log-terminal");if(!term)return;var cls=${JSON.stringify(logLineClass)};var badge=document.getElementById("live-log-badge");var es=new EventSource(${JSON.stringify(streamLogsUrl)});es.onmessage=function(ev){try{var entry=JSON.parse(ev.data);var row=document.createElement("div");row.className=cls[entry.stream]||cls.stdout;row.setAttribute("data-stream",entry.stream||"stdout");var ts=document.createElement("span");ts.className=${JSON.stringify(logTimeClass)};ts.textContent=(entry.timestamp||"").replace(/^.*T/,"").replace(/Z$/,"");ts.title=entry.timestamp||"";var scope=document.createElement("span");scope.className=${JSON.stringify(logScopeClass)};scope.textContent=entry.jobId+" / "+entry.stepName;var msg=document.createElement("span");msg.textContent=entry.message;row.appendChild(ts);row.appendChild(scope);row.appendChild(msg);term.appendChild(row);}catch(_){}};es.addEventListener("done",function(){es.close();if(badge){badge.textContent="Completed";}});es.onerror=function(){es.close();};})();`;

    const dagNodes = run.jobs.map((job, idx) => ({
      id: job.jobId,
      label: job.name,
      subtitle: job.runsOn,
      status: toRuneStatus(job.status),
      dependsOn: idx > 0 ? [run.jobs[idx - 1]!.jobId] : [],
    }));

    const passedSteps = (job: (typeof run.jobs)[number]) =>
      job.steps.filter((step) => step.status === "success").length;

    const jobRows: Array<CheckRowItem> = run.jobs.map((job) => ({
      title: job.name,
      subtitle: `${job.runsOn} · ${passedSteps(job)}/${job.steps.length} steps`,
      status: toRuneStatus(job.status),
      href: `#job-${job.jobId}`,
      ...(formatDuration(job.startedAt, job.completedAt)
        ? { meta: formatDuration(job.startedAt, job.completedAt) }
        : {}),
    }));

    const stepRows = (job: (typeof run.jobs)[number]): Array<CheckRowItem> =>
      job.steps.map((step) => {
        const meta = [
          step.exitCode !== undefined ? `exit ${step.exitCode}` : undefined,
          formatDuration(step.startedAt, step.completedAt),
        ]
          .filter((part): part is string => part !== undefined)
          .join(" · ");
        return {
          title: `${step.index + 1}. ${step.name}`,
          subtitle: step.uses
            ? `uses: ${step.uses}`
            : step.command
              ? `run: ${step.command}`
              : undefined,
          status: toRuneStatus(step.status),
          ...(meta ? { meta } : {}),
        };
      });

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
        PageHeader(h, {
          title: run.workflowName,
          meta: [
            RunStatusBadge(h, run.status),
            isActive
              ? Badge(h, { label: "Live", tone: "accent", id: "live-log-badge" })
              : undefined,
            Badge(h, { label: run.event }),
            Badge(h, { label: shortRef(run.ref), mono: true }),
            run.sha ? Badge(h, { label: run.sha.slice(0, 7), mono: true }) : undefined,
            h.span.class(x("muted")).children(formatTimestamp(run.createdAt)),
          ],
          actions: [
            run.status === "waiting_for_approval"
              ? h.form
                  .class(x("inlineForm"))
                  .attr("method", "post")
                  .attr(
                    "action",
                    `/${repo.owner}/${repo.name}/actions/runs/${encodeURIComponent(run.id)}/approve`,
                  )
                  .children(
                    Button(h, {
                      label: "Approve Run",
                      variant: "primary",
                      type: "submit",
                    }),
                  )
              : undefined,
            Button(h, { label: "Raw Logs", href: rawLogsHref }),
            Button(h, { label: "All runs", href: actionsHref, variant: "ghost" }),
          ],
        }),
        SplitPane(h, {
          sidebar: [
            ChecksCard(h, {
              title: "Jobs",
              summary: `${run.jobs.filter((job) => job.status === "success").length}/${run.jobs.length} passed`,
              checks:
                jobRows.length > 0
                  ? jobRows
                  : [{ title: "Waiting for jobs", status: toRuneStatus(run.status) }],
            }),
          ],
          main: [
            // A graph only says something once there is more than one job.
            dagNodes.length > 1
              ? DagCard(h, { title: "Workflow graph", nodes: dagNodes })
              : undefined,
            ...run.jobs.map((job) =>
              h.div.attr("id", `job-${job.jobId}`).children(
                job.steps.length === 0
                  ? PanelCard(h, {
                      title: job.name,
                      headerRight: RunStatusBadge(h, job.status),
                      noPadding: true,
                      body: EmptyState(h, "No steps in this job."),
                    })
                  : ChecksCard(h, {
                      title: job.name,
                      summary: `${job.runsOn} · ${passedSteps(job)}/${job.steps.length} passed`,
                      checks: stepRows(job),
                    }),
              ),
            ),
            PanelCard(h, {
              title: "Logs",
              headerRight: Badge(h, { label: `${logs.length}` }),
              noPadding: true,
              body:
                logs.length === 0 && !isActive
                  ? EmptyState(h, "No logs captured for this run.")
                  : h.pre
                      .attr("id", "action-log-terminal")
                      .class(x("logTerminal"))
                      .children(
                        ...logs.map((entry) =>
                          h.div
                            .class(logLineClass[entry.stream])
                            .attr("data-stream", entry.stream)
                            .children(
                              h.span
                                .class(logTimeClass)
                                .attr("title", entry.timestamp)
                                .children(logTime(entry.timestamp)),
                              h.span
                                .class(logScopeClass)
                                .children(`${entry.jobId} / ${entry.stepName}`),
                              h.span.children(entry.message),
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
