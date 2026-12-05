import {
  AgentEventSchema,
  AgentRunnerDescriptorSchema,
  AgentSessionSchema,
  type AgentSessionStatus,
} from "@effect-forge/agents";
import { RepositorySchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { CommitStatusViewSchema, DiffFileViewSchema } from "./CommitsPage.js";
import { countDiffStats, renderMultiFileDiff } from "./DiffRenderer.js";
import { formatTimestamp, pageShell, renderMarkdown, shortRef } from "./Layout.js";
import {
  Badge,
  type BadgeTone,
  Button,
  type CheckRowItem,
  ChecksCard,
  EmptyState,
  Field,
  FileTree,
  type FileTreeItem,
  FormError,
  inputClass,
  PageHeader,
  PanelCard,
  type RuneStatus,
  selectClass,
  SplitPane,
  StatusDot,
  textareaClass,
  x,
} from "./primitives.js";

const sessionToRuneStatus = (status: AgentSessionStatus): RuneStatus => {
  switch (status) {
    case "completed":
      return "success";
    case "running":
      return "running";
    case "failed":
      return "failure";
    case "idle":
      return "pending";
    case "cancelled":
      return "muted";
  }
};

const sessionToBadgeTone = (status: AgentSessionStatus): BadgeTone => {
  switch (status) {
    case "completed":
      return "success";
    case "running":
      return "accent";
    case "failed":
      return "danger";
    case "idle":
      return "warning";
    case "cancelled":
      return "default";
  }
};

const checkStateToRune = (state: "pending" | "success" | "failure" | "error"): RuneStatus => {
  switch (state) {
    case "success":
      return "success";
    case "failure":
    case "error":
      return "failure";
    case "pending":
      return "pending";
  }
};

const readString = (obj: Readonly<Record<string, unknown>>, key: string): string => {
  const val = obj[key];
  return typeof val === "string" ? val : "";
};

export const AgentsListPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  sessions: Schema.Array(AgentSessionSchema),
  runners: Schema.optional(Schema.Array(AgentRunnerDescriptorSchema)),
  agentsEnabled: Schema.optional(Schema.Boolean),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type AgentsListPageProps = typeof AgentsListPagePropsSchema.Type;

export const AgentsListPageComponent = Html.component({
  name: "AgentsListPage",
  props: AgentsListPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Agents · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, sessions, currentUser, error } = h.props;
    const runners = h.props.runners ?? [];
    const agentsEnabled = h.props.agentsEnabled ?? true;
    const baseHref = `/${repo.owner}/${repo.name}/agents`;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "agents",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Agents" },
      ],
      content: h.div.class(x("stack")).children(
        FormError(h, error),
        !agentsEnabled
          ? PanelCard(h, {
              title: "Agents Unavailable",
              noPadding: true,
              body: EmptyState(h, "AgentService is not enabled on this server instance."),
            })
          : h.div.class(x("stack")).children(
              PanelCard(h, {
                title: "Start Agent Session",
                body: h.form
                  .attr("method", "post")
                  .attr("action", baseHref)
                  .children(
                    Field(h, {
                      htmlFor: "agent-prompt",
                      label: "Prompt",
                      control: h.textarea
                        .class(textareaClass())
                        .attr("id", "agent-prompt")
                        .attr("name", "prompt")
                        .attr("rows", "3")
                        .attr("required", "required")
                        .attr(
                          "placeholder",
                          "Describe the change to build, test, and verify on a dedicated branch...",
                        ),
                    }),
                    Field(h, {
                      htmlFor: "agent-runner",
                      label: "Runner / Provider",
                      control: h.select
                        .class(selectClass())
                        .attr("id", "agent-runner")
                        .attr("name", "runner")
                        .children(
                          ...(runners.length > 0
                            ? runners.map((r) =>
                                h.option
                                  .attr("value", r.id)
                                  .children(r.model ? `${r.name} (${r.model})` : r.name),
                              )
                            : [h.option.attr("value", "scripted").children("scripted")]),
                        ),
                    }),
                    h.div.class(x("grid2")).children(
                      Field(h, {
                        htmlFor: "agent-branch",
                        label: "Branch (optional)",
                        control: h.input
                          .class(inputClass(true))
                          .attr("id", "agent-branch")
                          .attr("name", "branch")
                          .attr("type", "text")
                          .attr("placeholder", "agent/auto-generated"),
                      }),
                      Field(h, {
                        htmlFor: "agent-base",
                        label: "Base Branch",
                        control: h.input
                          .class(inputClass(true))
                          .attr("id", "agent-base")
                          .attr("name", "baseBranch")
                          .attr("type", "text")
                          .value(repo.defaultBranch),
                      }),
                    ),
                    h.div
                      .class(x("formGroup"))
                      .children(
                        h.label
                          .class(x("inlineRow"))
                          .children(
                            h.input
                              .attr("type", "checkbox")
                              .attr("name", "autoOpenChange")
                              .attr("value", "on")
                              .checked(true),
                            " Automatically open Change (Pull Request) after commit",
                          ),
                      ),
                    h.div.class(x("formActions")).children(
                      Button(h, {
                        label: "Start Agent Session",
                        variant: "primary",
                        type: "submit",
                      }),
                    ),
                  ),
              }),
              PanelCard(h, {
                title: "Agent Sessions",
                headerRight: Badge(h, { label: `${sessions.length}`, mono: true }),
                noPadding: true,
                body:
                  sessions.length === 0
                    ? EmptyState(h, "No coding agent sessions yet. Start one above.")
                    : h.ul.class(x("list")).children(
                        ...sessions.map((session) =>
                          h.li.class(x("listItem")).children(
                            h.div.class(x("listItemMain")).children(
                              h.div.class(x("inlineRow")).children(
                                StatusDot(h, sessionToRuneStatus(session.status)),
                                h.a
                                  .class(x("quietLink"))
                                  .attr("href", `${baseHref}/${encodeURIComponent(session.id)}`)
                                  .children(session.title || session.id),
                                Badge(h, {
                                  label: session.status,
                                  tone: sessionToBadgeTone(session.status),
                                  mono: true,
                                }),
                                Badge(h, { label: shortRef(session.branch), mono: true }),
                                Badge(h, {
                                  label: session.model
                                    ? `${session.runner}:${session.model}`
                                    : session.runner,
                                  tone: "accent",
                                  mono: true,
                                }),
                                session.changeNumber !== null
                                  ? h.a
                                      .attr(
                                        "href",
                                        `/${repo.owner}/${repo.name}/pulls/${session.changeNumber}`,
                                      )
                                      .children(
                                        Badge(h, {
                                          label: `Change #${session.changeNumber}`,
                                          tone: "success",
                                          mono: true,
                                        }),
                                      )
                                  : undefined,
                              ),
                              h.div
                                .class(x("listItemMeta"))
                                .children(
                                  `Started by @${session.createdBy} · ${formatTimestamp(session.createdAt)}${session.headSha ? ` · ${session.headSha.slice(0, 7)}` : ""}`,
                                ),
                            ),
                            Button(h, {
                              label: "Open Workspace",
                              href: `${baseHref}/${encodeURIComponent(session.id)}`,
                              size: "sm",
                            }),
                          ),
                        ),
                      ),
              }),
            ),
      ),
    });
  },
});

export const AgentGateSummarySchema = Schema.Struct({
  canMerge: Schema.Boolean,
  blockers: Schema.Array(Schema.String),
});
export type AgentGateSummary = typeof AgentGateSummarySchema.Type;

export const AgentSessionPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  session: AgentSessionSchema,
  events: Schema.Array(AgentEventSchema),
  checks: Schema.Array(CommitStatusViewSchema),
  diffFiles: Schema.Array(DiffFileViewSchema),
  gate: Schema.optional(Schema.NullOr(AgentGateSummarySchema)),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type AgentSessionPageProps = typeof AgentSessionPagePropsSchema.Type;

const renderAgentEvent = <Msg>(
  h: Html.H<Msg>,
  event: typeof AgentEventSchema.Type,
  owner: string,
  repoName: string,
): View.Content<Msg> | undefined => {
  switch (event.type) {
    case "user_message": {
      const actor = readString(event.payload, "actor") || "user";
      const text = readString(event.payload, "prompt") || readString(event.payload, "text");
      return PanelCard(h, {
        header: [
          Badge(h, { label: "User", tone: "accent", mono: true }),
          h.strong.children(`@${actor}`),
        ],
        headerRight: h.span.class(x("muted")).children(formatTimestamp(event.createdAt)),
        body: renderMarkdown(h, text),
      });
    }
    case "assistant_message": {
      const text = readString(event.payload, "text") || readString(event.payload, "content");
      return PanelCard(h, {
        header: [Badge(h, { label: "Agent", tone: "success", mono: true })],
        headerRight: h.span.class(x("muted")).children(formatTimestamp(event.createdAt)),
        body: renderMarkdown(h, text),
      });
    }
    case "tool_call": {
      const tool = readString(event.payload, "tool") || readString(event.payload, "name") || "tool";
      const argsJson = JSON.stringify(event.payload.args ?? event.payload, null, 2);
      return h.details
        .class(x("panelCard"))
        .children(
          h.summary
            .class(x("panelHeader"))
            .children(
              h.span
                .class(x("inlineRow"))
                .children(
                  Badge(h, { label: "tool_call", tone: "default", mono: true }),
                  h.span.class(x("mono")).children(tool),
                ),
              h.span.class(x("muted")).children(formatTimestamp(event.createdAt)),
            ),
          h.pre.class(x("logTerminal")).children(argsJson),
        );
    }
    case "tool_result": {
      const tool = readString(event.payload, "tool") || readString(event.payload, "name") || "tool";
      const resultJson = JSON.stringify(event.payload.result ?? event.payload, null, 2);
      return h.details
        .class(x("panelCard"))
        .children(
          h.summary
            .class(x("panelHeader"))
            .children(
              h.span
                .class(x("inlineRow"))
                .children(
                  Badge(h, { label: "tool_result", tone: "success", mono: true }),
                  h.span.class(x("mono")).children(tool),
                ),
              h.span.class(x("muted")).children(formatTimestamp(event.createdAt)),
            ),
          h.pre.class(x("logTerminal")).children(resultJson),
        );
    }
    case "commit_created": {
      const sha = readString(event.payload, "sha") || readString(event.payload, "commitOid");
      const message = readString(event.payload, "message") || "Committed changes";
      return PanelCard(h, {
        header: [
          Badge(h, { label: "commit", tone: "accent", mono: true }),
          sha ? Badge(h, { label: sha.slice(0, 7), mono: true }) : undefined,
        ],
        headerRight: h.span.class(x("muted")).children(formatTimestamp(event.createdAt)),
        body: h.span.class(x("mono")).children(message),
      });
    }
    case "change_opened": {
      const num = typeof event.payload.number === "number" ? event.payload.number : undefined;
      const title = readString(event.payload, "title") || "Opened Change";
      return PanelCard(h, {
        header: [
          Badge(h, { label: "change", tone: "success", mono: true }),
          num !== undefined
            ? h.a.attr("href", `/${owner}/${repoName}/pulls/${num}`).children(`#${num} ${title}`)
            : h.span.children(title),
        ],
        headerRight: h.span.class(x("muted")).children(formatTimestamp(event.createdAt)),
      });
    }
    case "error": {
      const message = readString(event.payload, "message") || "Agent error";
      return FormError(h, message);
    }
    case "checks_updated":
    case "status_changed":
      return undefined;
  }
};

export const AgentSessionPageComponent = Html.component({
  name: "AgentSessionPage",
  props: AgentSessionPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(
      `${$.props.session.title || $.props.session.id} · Agents · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`,
    ),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, session, events, checks, diffFiles, gate, currentUser, error } = h.props;
    const baseHref = `/${repo.owner}/${repo.name}`;
    const agentsHref = `${baseHref}/agents`;
    const sessionHref = `${agentsHref}/${encodeURIComponent(session.id)}`;
    const isRunning = session.status === "running";
    const streamUrl = `/api/factory/v1/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/agents/${encodeURIComponent(session.id)}/stream`;

    const liveScript = `(function(){if(typeof EventSource==="undefined")return;var list=document.getElementById("agent-transcript");if(!list)return;var es=new EventSource(${JSON.stringify(streamUrl)});es.onmessage=function(ev){try{var data=JSON.parse(ev.data);if(data.type==="status_changed"){if(data.payload&&data.payload.status!=="running"){es.close();window.location.reload();}}else if(data.type==="assistant_message"||data.type==="commit_created"){var p=document.createElement("div");p.textContent="["+data.type+"] "+(data.payload&&(data.payload.text||data.payload.message)||"");list.appendChild(p);}}catch(_){}};es.onerror=function(){es.close();};})();`;

    let totalAdditions = 0;
    let totalDeletions = 0;
    const treeItems: Array<FileTreeItem> = diffFiles.map((file, idx) => {
      const stats = countDiffStats(file.unifiedDiff);
      totalAdditions += stats.additions;
      totalDeletions += stats.deletions;
      return {
        path: file.path,
        name: file.path,
        kind: "file",
        active: idx === 0,
        status: file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M",
        href: `#agent-diff-${idx}`,
      };
    });

    const checkRows: Array<CheckRowItem> = checks.map((c) => ({
      title: c.context,
      subtitle: c.description || c.state,
      status: checkStateToRune(c.state),
      meta: c.state,
      ...(c.targetUrl ? { href: c.targetUrl } : {}),
    }));

    const visibleEvents = events
      .map((ev) => renderAgentEvent(h, ev, repo.owner, repo.name))
      .filter((n) => n !== undefined);

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "agents",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: baseHref },
        { label: "Agents", href: agentsHref },
        { label: session.id },
      ],
      content: h.div.class(x("stack")).children(
        FormError(h, error),
        PageHeader(h, {
          title: session.title || session.id,
          meta: [
            StatusDot(h, sessionToRuneStatus(session.status)),
            Badge(h, {
              label: session.status,
              tone: sessionToBadgeTone(session.status),
              mono: true,
            }),
            isRunning
              ? Badge(h, { label: "Live", tone: "accent", id: "agent-live-badge" })
              : undefined,
            Badge(h, { label: shortRef(session.branch), mono: true }),
            Badge(h, {
              label: session.model ? `${session.runner}:${session.model}` : session.runner,
              tone: "accent",
              mono: true,
            }),
            session.headSha
              ? Badge(h, { label: session.headSha.slice(0, 7), mono: true })
              : undefined,
          ],
          actions: [
            session.changeNumber !== null
              ? Button(h, {
                  label: `Change #${session.changeNumber}`,
                  href: `${baseHref}/pulls/${session.changeNumber}`,
                  variant: "primary",
                })
              : h.form
                  .class(x("inlineForm"))
                  .attr("method", "post")
                  .attr("action", `${sessionHref}/open-change`)
                  .children(
                    Button(h, {
                      label: "Open Change",
                      variant: "primary",
                      type: "submit",
                    }),
                  ),
            session.status === "running" || session.status === "idle"
              ? h.form
                  .class(x("inlineForm"))
                  .attr("method", "post")
                  .attr("action", `${sessionHref}/cancel`)
                  .children(
                    Button(h, {
                      label: "Cancel",
                      variant: "danger",
                      type: "submit",
                    }),
                  )
              : undefined,
            Button(h, { label: "All sessions", href: agentsHref, variant: "ghost" }),
          ],
        }),
        SplitPane(h, {
          sidebar: [
            h.div
              .attr("id", "agent-transcript")
              .class(x("stack"))
              .children(
                ...(visibleEvents.length > 0
                  ? visibleEvents
                  : [
                      PanelCard(h, {
                        noPadding: true,
                        body: EmptyState(h, "No transcript events yet."),
                      }),
                    ]),
              ),
            ChecksCard(h, {
              title: "Checks",
              summary:
                checks.length === 0
                  ? "No checks"
                  : `${checks.filter((c) => c.state === "success").length}/${checks.length} passed`,
              checks:
                checkRows.length > 0
                  ? checkRows
                  : [
                      {
                        title: "No CI checks yet",
                        subtitle: "Workflows run automatically on commit",
                        status: "muted",
                      },
                    ],
            }),
            PanelCard(h, {
              title: "Follow-Up Prompt",
              body: h.form
                .attr("method", "post")
                .attr("action", `${sessionHref}/messages`)
                .children(
                  Field(h, {
                    htmlFor: "agent-followup",
                    label: "Message",
                    control: h.textarea
                      .class(textareaClass())
                      .attr("id", "agent-followup")
                      .attr("name", "prompt")
                      .attr("rows", "3")
                      .attr("required", "required")
                      .attr("placeholder", "Ask the agent to refine, fix checks, or add tests..."),
                  }),
                  h.div
                    .class(x("formActions"))
                    .children(
                      Button(h, { label: "Send Follow-Up", variant: "primary", type: "submit" }),
                    ),
                ),
            }),
          ],
          main: [
            PanelCard(h, {
              title: "Change & Merge Gate",
              headerRight: gate
                ? Badge(h, {
                    label: gate.canMerge ? "Ready to merge" : `${gate.blockers.length} blocker(s)`,
                    tone: gate.canMerge ? "success" : "warning",
                    mono: true,
                  })
                : undefined,
              body: h.div.class(x("stack")).children(
                gate && gate.blockers.length > 0
                  ? h.ul
                      .class(x("list"))
                      .children(
                        ...gate.blockers.map((blocker) =>
                          h.li
                            .class(x("listItem"))
                            .children(h.span.class(x("muted")).children(blocker)),
                        ),
                      )
                  : h.div
                      .class(x("muted"))
                      .children(
                        session.changeNumber !== null
                          ? `Linked to Change #${session.changeNumber} (${shortRef(session.branch)} -> ${shortRef(session.baseBranch)}).`
                          : `Branch ${shortRef(session.branch)} targeting ${shortRef(session.baseBranch)}.`,
                      ),
                h.div.class(x("inlineRow")).children(
                  session.changeNumber !== null
                    ? h.form
                        .class(x("inlineForm"))
                        .attr("method", "post")
                        .attr("action", `${baseHref}/pulls/${session.changeNumber}/merge`)
                        .children(
                          Button(h, {
                            label: "Approve & Merge",
                            variant: "primary",
                            type: "submit",
                          }),
                        )
                    : h.form
                        .class(x("inlineForm"))
                        .attr("method", "post")
                        .attr("action", `${sessionHref}/open-change`)
                        .children(
                          Button(h, {
                            label: "Open Change",
                            variant: "primary",
                            type: "submit",
                          }),
                        ),
                  session.changeNumber !== null
                    ? Button(h, {
                        label: `View Change #${session.changeNumber}`,
                        href: `${baseHref}/pulls/${session.changeNumber}`,
                      })
                    : undefined,
                ),
              ),
            }),
            FileTree(h, {
              title: "Git changes",
              additions: totalAdditions,
              deletions: totalDeletions,
              items: treeItems,
              showFilter: true,
              filterPlaceholder: "Filter changed files...",
            }),
            diffFiles.length > 0
              ? renderMultiFileDiff(
                  h,
                  diffFiles.map((f, idx) => ({
                    path: f.path,
                    status: f.status,
                    unifiedDiff: f.unifiedDiff,
                    id: `agent-diff-${idx}`,
                  })),
                  { defaultMode: "split" },
                )
              : PanelCard(h, {
                  title: "Diff",
                  noPadding: true,
                  body: EmptyState(h, "No file changes on this branch yet."),
                }),
          ],
        }),
        isRunning ? h.el("script", liveScript) : undefined,
      ),
    });
  },
});
