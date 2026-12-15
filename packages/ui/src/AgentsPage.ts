import {
  AgentEventSchema,
  AgentRunnerDescriptorSchema,
  type AgentSession,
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
  PanelCard,
  type RuneStatus,
  selectClass,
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

const sessionStatusLabel = (status: AgentSessionStatus): string => {
  switch (status) {
    case "running":
      return "Working";
    case "completed":
      return "Completed";
    case "idle":
      return "Ready";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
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

const summarizeToolArgs = (payload: Readonly<Record<string, unknown>>): string => {
  const args =
    typeof payload.args === "object" && payload.args !== null
      ? (payload.args as Readonly<Record<string, unknown>>)
      : payload;
  for (const key of ["path", "filePath", "command", "branch", "title", "ref"]) {
    const v = args[key];
    if (typeof v === "string" && v.length > 0) {
      return v.length > 60 ? `${v.slice(0, 57)}...` : v;
    }
  }
  return "";
};

const AGENTS_CHAT_CSS = `
.ef-agent-shell {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
@media (max-width: 860px) {
  .ef-agent-shell {
    grid-template-columns: minmax(0, 1fr);
  }
}
.ef-agent-sidebar {
  background: var(--x1us9mpt, #131316);
  border: 1px solid var(--x1b6v50l, #26262c);
  border-radius: 10px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  position: sticky;
  top: 12px;
}
@media (max-width: 860px) {
  .ef-agent-sidebar { position: static; }
}
.ef-sidebar-main-link {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--x1m70zse, #18181b);
  border: 1px solid var(--x1b6v50l, #26262c);
  color: var(--xdj5ykz, #ececef);
  text-decoration: none;
}
.ef-sidebar-main-link:hover {
  border-color: var(--x2bljvz, #34343d);
  background: var(--x1ubwn3g, #1c1c21);
}
.ef-sidebar-label {
  font-family: var(--x11a05p5, ui-monospace, monospace);
  font-size: 11px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--x1f60q46, #63636b);
  padding: 2px 6px 0;
}
.ef-session-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ef-session-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  color: var(--xdj5ykz, #ececef);
  text-decoration: none;
  transition: background 0.12s, border-color 0.12s;
}
.ef-session-item:hover {
  background: var(--x1ubwn3g, #1c1c21);
}
.ef-session-item[data-active="true"] {
  background: var(--x2lk3qz, #202025);
  border-color: var(--x2bljvz, #34343d);
}
.ef-session-item-title {
  font-size: 13px;
  font-weight: 500;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ef-session-item-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--xj4366o, #8b8b93);
}
.ef-agent-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ef-agent-header {
  background: var(--x1us9mpt, #131316);
  border: 1px solid var(--x1b6v50l, #26262c);
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ef-agent-header-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}
.ef-agent-title {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  line-height: 1.25;
}
.ef-agent-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--x1b6v50l, #26262c);
}
.ef-agent-tab {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--xj4366o, #8b8b93);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.ef-agent-tab:hover {
  color: var(--xdj5ykz, #ececef);
  background: var(--x1ubwn3g, #1c1c21);
}
.ef-agent-tab[data-active="true"] {
  background: var(--x2lk3qz, #202025);
  color: var(--xdj5ykz, #ececef);
  border-color: var(--x2bljvz, #34343d);
}
.ef-agent-summary-line {
  font-family: var(--x11a05p5, ui-monospace, monospace);
  font-size: 11.5px;
  color: var(--x1f60q46, #63636b);
}
.ef-agent-workspace[data-active-tab="chat"] [data-agent-panel="pr"],
.ef-agent-workspace[data-active-tab="chat"] [data-agent-panel="code"],
.ef-agent-workspace[data-active-tab="chat"] [data-agent-panel="forma"],
.ef-agent-workspace[data-active-tab="pr"] [data-agent-panel="chat"],
.ef-agent-workspace[data-active-tab="pr"] [data-agent-panel="code"],
.ef-agent-workspace[data-active-tab="pr"] [data-agent-panel="forma"],
.ef-agent-workspace[data-active-tab="code"] [data-agent-panel="chat"],
.ef-agent-workspace[data-active-tab="code"] [data-agent-panel="pr"],
.ef-agent-workspace[data-active-tab="code"] [data-agent-panel="forma"],
.ef-agent-workspace[data-active-tab="forma"] [data-agent-panel="chat"],
.ef-agent-workspace[data-active-tab="forma"] [data-agent-panel="pr"],
.ef-agent-workspace[data-active-tab="forma"] [data-agent-panel="code"] {
  display: none;
}
.ef-chat-column {
  max-width: 760px;
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.ef-chat-user {
  align-self: flex-end;
  max-width: 85%;
  min-width: 0;
  background: var(--x14lepqf, rgba(96, 165, 250, 0.14));
  border: 1px solid color-mix(in srgb, var(--xkmrgn1, #60a5fa) 30%, transparent);
  border-radius: 14px 14px 4px 14px;
  padding: 10px 14px;
  overflow-wrap: anywhere;
}
.ef-chat-user-meta {
  font-size: 11px;
  font-family: var(--x11a05p5, ui-monospace, monospace);
  color: var(--xkmrgn1, #60a5fa);
  margin-bottom: 4px;
}
.ef-chat-assistant {
  align-self: flex-start;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  background: var(--x1us9mpt, #131316);
  border: 1px solid var(--x1b6v50l, #26262c);
  border-radius: 12px;
  padding: 14px 16px;
  overflow-wrap: anywhere;
}
.ef-chat-assistant-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 11.5px;
  color: var(--xj4366o, #8b8b93);
}
.ef-chat-bubble-body {
  min-width: 0;
  max-width: 100%;
}
.ef-chat-bubble-body .prose {
  min-width: 0;
  max-width: 100%;
  font-size: 13.5px;
  line-height: 1.6;
}
.ef-chat-bubble-body .prose h1,
.ef-chat-bubble-body .prose h2,
.ef-chat-bubble-body .prose h3,
.ef-chat-bubble-body .prose h4 {
  margin: 0.9em 0 0.4em;
  line-height: 1.3;
  font-weight: 600;
}
.ef-chat-bubble-body .prose > :first-child { margin-top: 0; }
.ef-chat-bubble-body .prose > :last-child { margin-bottom: 0; }
.ef-chat-bubble-body .prose p { margin: 0 0 0.7em; }
.ef-chat-bubble-body .prose ul,
.ef-chat-bubble-body .prose ol { margin: 0 0 0.7em; padding-left: 1.4em; }
.ef-chat-bubble-body .prose li + li { margin-top: 0.25em; }
.ef-chat-bubble-body .prose pre {
  background: var(--x15fsucs, #101013);
  border: 1px solid var(--x1b6v50l, #26262c);
  border-radius: 8px;
  padding: 12px;
  margin: 0.7em 0;
  overflow-x: auto;
  max-width: 100%;
  font-family: var(--x11a05p5, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.55;
}
.ef-chat-bubble-body .prose code {
  font-family: var(--x11a05p5, ui-monospace, monospace);
  font-size: 0.9em;
  background: var(--x2lk3qz, #202025);
  padding: 1px 5px;
  border-radius: 4px;
}
.ef-chat-bubble-body .prose pre code {
  background: transparent;
  padding: 0;
}
.ef-chat-bubble-body .prose blockquote {
  margin: 0.7em 0;
  padding-left: 12px;
  border-left: 3px solid var(--x2bljvz, #34343d);
  color: var(--xj4366o, #8b8b93);
}
.ef-chat-bubble-body .prose table {
  border-collapse: collapse;
  max-width: 100%;
  display: block;
  overflow-x: auto;
}
.ef-lifecycle-line {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 6px;
  font-family: var(--x11a05p5, ui-monospace, monospace);
  font-size: 12px;
  color: var(--xj4366o, #8b8b93);
}
.ef-tool-call {
  border: 1px solid var(--x1b6v50l, #26262c);
  border-radius: 8px;
  background: var(--x1m70zse, #18181b);
  overflow: hidden;
  max-width: 100%;
}
.ef-tool-call > summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  cursor: pointer;
  font-family: var(--x11a05p5, ui-monospace, monospace);
  font-size: 12px;
  color: var(--xj4366o, #8b8b93);
}
.ef-tool-call > summary::-webkit-details-marker { display: none; }
.ef-tool-call > summary:hover {
  background: var(--x1ubwn3g, #1c1c21);
  color: var(--xdj5ykz, #ececef);
}
.ef-tool-call-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ef-tool-call-body {
  border-top: 1px solid var(--x1b6v50l, #26262c);
  background: var(--x15fsucs, #101013);
  padding: 10px 12px;
  margin: 0;
  font-family: var(--x11a05p5, ui-monospace, monospace);
  font-size: 11.5px;
  line-height: 1.5;
  overflow-x: auto;
  max-width: 100%;
  color: var(--xdj5ykz, #ececef);
}
.ef-inline-pr-card {
  background: var(--x1us9mpt, #131316);
  border: 1px solid var(--x2bljvz, #34343d);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ef-composer-wrap {
  max-width: 760px;
  width: 100%;
  margin: 4px auto 0;
  position: sticky;
  bottom: 12px;
  z-index: 5;
  background: var(--x1us9mpt, #131316);
  border: 1px solid var(--x2bljvz, #34343d);
  border-radius: 12px;
  padding: 10px 12px;
  box-shadow: 0 12px 32px -12px rgba(0, 0, 0, 0.55);
}
.ef-composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}
`;

const WORKSPACE_INTERACTION_SCRIPT = `(function(){
  var ws=document.querySelector(".ef-agent-workspace");
  var tabBtns=document.querySelectorAll("[data-agent-tab]");
  function setTab(name){
    if(!ws)return;
    ws.setAttribute("data-active-tab",name);
    tabBtns.forEach(function(b){b.setAttribute("data-active",b.getAttribute("data-agent-tab")===name?"true":"false");});
  }
  tabBtns.forEach(function(btn){
    btn.addEventListener("click",function(){
      var target=btn.getAttribute("data-agent-tab");
      if(target)setTab(target);
    });
  });
  document.querySelectorAll("[data-switch-tab]").forEach(function(btn){
    btn.addEventListener("click",function(){
      var target=btn.getAttribute("data-switch-tab");
      if(target)setTab(target);
    });
  });
  document.querySelectorAll("textarea[data-cmd-submit]").forEach(function(ta){
    ta.addEventListener("keydown",function(ev){
      if((ev.metaKey||ev.ctrlKey)&&ev.key==="Enter"){
        ev.preventDefault();
        var form=ta.closest("form");
        if(form)form.submit();
      }
    });
  });
})();`;

const renderSessionsSidebar = <Msg>(
  h: Html.H<Msg>,
  owner: string,
  repoName: string,
  sessions: ReadonlyArray<AgentSession>,
  activeSessionId: string | null,
): View.Content<Msg> => {
  const baseHref = `/${owner}/${repoName}`;
  const agentsHref = `${baseHref}/agents`;

  return h.aside.class("ef-agent-sidebar").children(
    h.a
      .class("ef-sidebar-main-link")
      .attr("href", baseHref)
      .children(
        h.strong.children("Main"),
        h.span.class(x("muted")).children("Repository overview & files"),
      ),
    h.div.class("ef-sidebar-label").children(`Sessions (${sessions.length})`),
    sessions.length === 0
      ? h.div.class(x("muted")).children("No sessions yet.")
      : h.ul.class("ef-session-list").children(
          ...sessions.map((s) =>
            h.li.children(
              h.a
                .class("ef-session-item")
                .attr("href", `${agentsHref}/${encodeURIComponent(s.id)}`)
                .attr("data-active", s.id === activeSessionId ? "true" : "false")
                .children(
                  h.span.class("ef-session-item-title").children(s.title || s.id),
                  h.span
                    .class("ef-session-item-meta")
                    .children(
                      StatusDot(h, sessionToRuneStatus(s.status)),
                      h.span.children(sessionStatusLabel(s.status)),
                      s.changeNumber !== null
                        ? Badge(h, { label: `PR #${s.changeNumber}`, tone: "success", mono: true })
                        : undefined,
                    ),
                ),
            ),
          ),
        ),
    Button(h, {
      label: "+ New session",
      href: `${agentsHref}?new=1`,
      variant: activeSessionId === null ? "primary" : "secondary",
      size: "sm",
    }),
  );
};

export const AgentsListPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  sessions: Schema.Array(AgentSessionSchema),
  runners: Schema.optional(Schema.Array(AgentRunnerDescriptorSchema)),
  agentsEnabled: Schema.optional(Schema.Boolean),
  isFormaRepo: Schema.optional(Schema.Boolean),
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
    const { repo, sessions, isFormaRepo, currentUser, error } = h.props;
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
        isFormaRepo: Boolean(isFormaRepo),
        activeTab: "agents",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Agents" },
      ],
      content: h.div.class(x("stack")).children(
        h.el("style", AGENTS_CHAT_CSS),
        FormError(h, error),
        !agentsEnabled
          ? PanelCard(h, {
              title: "Agents Unavailable",
              noPadding: true,
              body: EmptyState(h, "AgentService is not enabled on this server instance."),
            })
          : h.div.class("ef-agent-shell").children(
              renderSessionsSidebar(h, repo.owner, repo.name, sessions, null),
              h.div.class("ef-agent-main").children(
                h.div.class("ef-chat-column").children(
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
                            .attr("rows", "4")
                            .attr("required", "required")
                            .attr("data-cmd-submit", "true")
                            .attr(
                              "placeholder",
                              "Describe the change to build, test, and verify on a dedicated branch. Ctrl/⌘+Enter sends.",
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
                ),
              ),
            ),
        h.el("script", WORKSPACE_INTERACTION_SCRIPT),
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
  sessions: Schema.optional(Schema.Array(AgentSessionSchema)),
  runners: Schema.optional(Schema.Array(AgentRunnerDescriptorSchema)),
  events: Schema.Array(AgentEventSchema),
  checks: Schema.Array(CommitStatusViewSchema),
  diffFiles: Schema.Array(DiffFileViewSchema),
  gate: Schema.optional(Schema.NullOr(AgentGateSummarySchema)),
  initialTab: Schema.optional(Schema.Literals(["chat", "pr", "code", "forma"])),
  isFormaRepo: Schema.optional(Schema.Boolean),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type AgentSessionPageProps = typeof AgentSessionPagePropsSchema.Type;

interface GroupedToolEntry {
  readonly kind: "tool";
  readonly toolName: string;
  readonly summary: string;
  readonly argsJson: string;
  readonly resultJson: string | null;
  readonly timestamp: string;
}

type TimelineItem =
  | { readonly kind: "event"; readonly event: typeof AgentEventSchema.Type }
  | GroupedToolEntry;

const buildTimeline = (
  events: ReadonlyArray<typeof AgentEventSchema.Type>,
): ReadonlyArray<TimelineItem> => {
  const items: Array<TimelineItem> = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === "tool_call") {
      const toolName = readString(ev.payload, "tool") || readString(ev.payload, "name") || "tool";
      const summary = summarizeToolArgs(ev.payload);
      const argsJson = JSON.stringify(ev.payload.args ?? ev.payload, null, 2);
      const next = events[i + 1];
      let resultJson: string | null = null;
      if (next && next.type === "tool_result") {
        const nextTool =
          readString(next.payload, "tool") || readString(next.payload, "name") || toolName;
        if (nextTool === toolName) {
          resultJson = JSON.stringify(next.payload.result ?? next.payload, null, 2);
          i += 1;
        }
      }
      items.push({
        kind: "tool",
        toolName,
        summary,
        argsJson,
        resultJson,
        timestamp: ev.createdAt,
      });
    } else if (ev.type === "tool_result") {
      const toolName = readString(ev.payload, "tool") || readString(ev.payload, "name") || "tool";
      items.push({
        kind: "tool",
        toolName,
        summary: "",
        argsJson: "",
        resultJson: JSON.stringify(ev.payload.result ?? ev.payload, null, 2),
        timestamp: ev.createdAt,
      });
    } else {
      items.push({ kind: "event", event: ev });
    }
  }
  return items;
};

const renderTimelineItem = <Msg>(
  h: Html.H<Msg>,
  item: TimelineItem,
  owner: string,
  repoName: string,
): View.Content<Msg> | undefined => {
  if (item.kind === "tool") {
    const combinedBody = item.resultJson
      ? item.argsJson
        ? `// args\n${item.argsJson}\n\n// result\n${item.resultJson}`
        : item.resultJson
      : item.argsJson;
    return h.details
      .class("ef-tool-call")
      .children(
        h.summary.children(
          h.span
            .class("ef-tool-call-left")
            .children(
              h.span.children("⚙"),
              h.strong.children(item.toolName),
              item.summary ? h.span.class(x("muted")).children(item.summary) : undefined,
            ),
          h.span
            .class(x("inlineRow"))
            .children(
              StatusDot(h, item.resultJson !== null ? "success" : "running"),
              h.span.class(x("muted")).children(formatTimestamp(item.timestamp)),
            ),
        ),
        h.pre.class("ef-tool-call-body").children(combinedBody),
      );
  }

  const event = item.event;
  switch (event.type) {
    case "user_message": {
      const actor = readString(event.payload, "actor") || "user";
      const text = readString(event.payload, "prompt") || readString(event.payload, "text");
      return h.article
        .class("ef-chat-user")
        .children(
          h.div
            .class("ef-chat-user-meta")
            .children(`@${actor} · ${formatTimestamp(event.createdAt)}`),
          h.div.class("ef-chat-bubble-body").children(renderMarkdown(h, text)),
        );
    }
    case "assistant_message": {
      const text = readString(event.payload, "text") || readString(event.payload, "content");
      return h.article
        .class("ef-chat-assistant")
        .children(
          h.div
            .class("ef-chat-assistant-meta")
            .children(
              Badge(h, { label: "Agent", tone: "success", mono: true }),
              h.span.children(formatTimestamp(event.createdAt)),
            ),
          h.div.class("ef-chat-bubble-body").children(renderMarkdown(h, text)),
        );
    }
    case "commit_created": {
      const sha = readString(event.payload, "sha") || readString(event.payload, "commitOid");
      const message = readString(event.payload, "message") || "Committed changes";
      return h.div
        .class("ef-lifecycle-line")
        .children(
          StatusDot(h, "success"),
          h.span.children(`Committed ${sha ? sha.slice(0, 7) : ""} — ${message}`),
        );
    }
    case "change_opened": {
      const num = typeof event.payload.number === "number" ? event.payload.number : undefined;
      const title = readString(event.payload, "title") || "Opened Change";
      return h.div
        .class("ef-lifecycle-line")
        .children(
          StatusDot(h, "success"),
          num !== undefined
            ? h.a
                .attr("href", `/${owner}/${repoName}/pulls/${num}`)
                .children(`Opened PR #${num} — ${title}`)
            : h.span.children(`Opened PR — ${title}`),
        );
    }
    case "error": {
      const message = readString(event.payload, "message") || "Agent error";
      return FormError(h, message);
    }
    case "checks_updated":
    case "status_changed":
    case "tool_call":
    case "tool_result":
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
    const { repo, session, events, checks, diffFiles, gate, isFormaRepo, currentUser, error } =
      h.props;
    const allSessions = h.props.sessions ?? [session];
    const activeTab = h.props.initialTab ?? "chat";
    const baseHref = `/${repo.owner}/${repo.name}`;
    const agentsHref = `${baseHref}/agents`;
    const sessionHref = `${agentsHref}/${encodeURIComponent(session.id)}`;
    const isRunning = session.status === "running";
    const streamUrl = `/api/factory/v1/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/agents/${encodeURIComponent(session.id)}/stream`;

    const liveScript = `(function(){if(typeof EventSource==="undefined")return;var list=document.getElementById("agent-transcript");if(!list)return;var es=new EventSource(${JSON.stringify(streamUrl)});es.onmessage=function(ev){try{var data=JSON.parse(ev.data);if(data.type==="status_changed"){if(data.payload&&data.payload.status!=="running"){es.close();window.location.reload();}}else if(data.type==="assistant_message"||data.type==="commit_created"){var p=document.createElement("div");p.className="ef-lifecycle-line";p.textContent="["+data.type+"] "+(data.payload&&(data.payload.text||data.payload.message)||"");list.appendChild(p);}}catch(_){}};es.onerror=function(){es.close();};})();`;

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

    const passingChecks = checks.filter((c) => c.state === "success").length;
    const timeline = buildTimeline(events);
    const turnCount = events.filter((e) => e.type === "user_message").length;
    const toolCount = timeline.filter((t) => t.kind === "tool").length;
    const visibleItems = timeline
      .map((item) => renderTimelineItem(h, item, repo.owner, repo.name))
      .filter((n) => n !== undefined);

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        isFormaRepo: Boolean(isFormaRepo),
        activeTab: "agents",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: baseHref },
        { label: "Agents", href: agentsHref },
        { label: session.id },
      ],
      content: h.div.class(x("stack")).children(
        h.el("style", AGENTS_CHAT_CSS),
        FormError(h, error),
        h.div.class("ef-agent-shell").children(
          renderSessionsSidebar(h, repo.owner, repo.name, allSessions, session.id),
          h.div
            .class("ef-agent-main ef-agent-workspace")
            .attr("data-active-tab", activeTab)
            .children(
              // Sticky Session Header + 3-Tab Switcher
              h.header.class("ef-agent-header").children(
                h.div.class("ef-agent-header-top").children(
                  h.div.class(x("stack")).children(
                    h.div.class(x("inlineRow")).children(
                      StatusDot(h, sessionToRuneStatus(session.status)),
                      Badge(h, {
                        label: session.status,
                        tone: sessionToBadgeTone(session.status),
                        mono: true,
                      }),
                      isRunning
                        ? Badge(h, { label: "Live", tone: "accent", id: "agent-live-badge" })
                        : undefined,
                      h.h2.class("ef-agent-title").children(session.title || session.id),
                    ),
                    h.div.class(x("inlineRow")).children(
                      Badge(h, { label: shortRef(session.branch), mono: true }),
                      h.span.class(x("muted")).children(`Started by @${session.createdBy}`),
                      Badge(h, {
                        label: session.model
                          ? `${session.runner}:${session.model}`
                          : session.runner,
                        tone: "accent",
                        mono: true,
                      }),
                      session.headSha
                        ? Badge(h, { label: session.headSha.slice(0, 7), mono: true })
                        : undefined,
                    ),
                  ),
                  h.div.class(x("inlineRow")).children(
                    session.changeNumber !== null
                      ? Button(h, {
                          label: `PR #${session.changeNumber}`,
                          href: `${baseHref}/pulls/${session.changeNumber}`,
                          variant: "primary",
                          size: "sm",
                        })
                      : h.form
                          .class(x("inlineForm"))
                          .attr("method", "post")
                          .attr("action", `${sessionHref}/open-change`)
                          .children(
                            Button(h, {
                              label: "Open Change",
                              variant: "primary",
                              size: "sm",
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
                              label: "Stop",
                              variant: "danger",
                              size: "sm",
                              type: "submit",
                            }),
                          )
                      : undefined,
                  ),
                ),
                h.div
                  .class("ef-agent-tabs")
                  .attr("role", "tablist")
                  .children(
                    h.button
                      .class("ef-agent-tab")
                      .attr("type", "button")
                      .attr("role", "tab")
                      .attr("data-agent-tab", "chat")
                      .attr("data-active", activeTab === "chat" ? "true" : "false")
                      .children("Chat"),
                    h.button
                      .class("ef-agent-tab")
                      .attr("type", "button")
                      .attr("role", "tab")
                      .attr("data-agent-tab", "pr")
                      .attr("data-active", activeTab === "pr" ? "true" : "false")
                      .children(
                        session.changeNumber !== null
                          ? `PR #${session.changeNumber} & Checks`
                          : "PR & Checks",
                        checks.length > 0
                          ? Badge(h, {
                              label: `${passingChecks}/${checks.length}`,
                              tone: passingChecks === checks.length ? "success" : "warning",
                              mono: true,
                            })
                          : undefined,
                      ),
                    h.button
                      .class("ef-agent-tab")
                      .attr("type", "button")
                      .attr("role", "tab")
                      .attr("data-agent-tab", "code")
                      .attr("data-active", activeTab === "code" ? "true" : "false")
                      .children(
                        "Code & Diff",
                        diffFiles.length > 0
                          ? Badge(h, {
                              label: `+${totalAdditions} -${totalDeletions}`,
                              mono: true,
                            })
                          : undefined,
                      ),
                    isFormaRepo
                      ? h.button
                          .class("ef-agent-tab")
                          .attr("type", "button")
                          .attr("role", "tab")
                          .attr("data-agent-tab", "forma")
                          .attr("data-active", activeTab === "forma" ? "true" : "false")
                          .children("Forma Preview")
                      : undefined,
                    h.span
                      .class("ef-agent-summary-line")
                      .children(
                        `${turnCount} turn${turnCount === 1 ? "" : "s"} · ${toolCount} tool call${toolCount === 1 ? "" : "s"} · ${diffFiles.length} file${diffFiles.length === 1 ? "" : "s"} changed`,
                      ),
                  ),
              ),

              // Panel 1: Centered Fixed-Width Chat + Sticky Bottom Composer
              h.section.attr("data-agent-panel", "chat").children(
                h.div
                  .attr("id", "agent-transcript")
                  .class("ef-chat-column")
                  .children(
                    ...(visibleItems.length > 0
                      ? visibleItems
                      : [EmptyState(h, "No transcript events yet.")]),
                    session.changeNumber !== null
                      ? h.div.class("ef-inline-pr-card").children(
                          h.div.class(x("inlineRow")).children(
                            Badge(h, {
                              label: `PR #${session.changeNumber}`,
                              tone: "success",
                              mono: true,
                            }),
                            Badge(h, {
                              label: `${shortRef(session.branch)} -> ${shortRef(session.baseBranch)}`,
                              mono: true,
                            }),
                            diffFiles.length > 0
                              ? Badge(h, {
                                  label: `${diffFiles.length} files · +${totalAdditions} -${totalDeletions}`,
                                  mono: true,
                                })
                              : undefined,
                            ...checks.map((c) =>
                              Badge(h, {
                                label: `${c.state === "success" ? "✓" : "•"} ${c.context}`,
                                tone:
                                  c.state === "success"
                                    ? "success"
                                    : c.state === "failure" || c.state === "error"
                                      ? "danger"
                                      : "warning",
                                mono: true,
                              }),
                            ),
                          ),
                          h.div.class(x("inlineRow")).children(
                            h.button
                              .class(x("button", "buttonSm"))
                              .attr("type", "button")
                              .attr("data-switch-tab", "code")
                              .children("Inspect Code & Diff"),
                            h.button
                              .class(x("button", "buttonSm"))
                              .attr("type", "button")
                              .attr("data-switch-tab", "pr")
                              .children("View Checks & Gate"),
                            Button(h, {
                              label: `Open PR #${session.changeNumber}`,
                              href: `${baseHref}/pulls/${session.changeNumber}`,
                              size: "sm",
                              variant: "ghost",
                            }),
                          ),
                        )
                      : undefined,
                  ),
                h.div.class("ef-composer-wrap").children(
                  h.form
                    .attr("method", "post")
                    .attr("action", `${sessionHref}/messages`)
                    .children(
                      h.textarea
                        .class(textareaClass())
                        .attr("id", "agent-followup")
                        .attr("name", "prompt")
                        .attr("rows", "2")
                        .attr("required", "required")
                        .attr("data-cmd-submit", "true")
                        .attr(
                          "placeholder",
                          "Steer the agent: ask for changes, answer its question, or give it a next step. Ctrl/⌘+Enter sends.",
                        ),
                      h.div.class("ef-composer-actions").children(
                        h.span.class(x("muted")).children("Follow-Up Prompt · Ctrl/⌘+Enter sends"),
                        h.div.class(x("inlineRow")).children(
                          Button(h, {
                            label: "Send Follow-Up",
                            variant: "primary",
                            size: "sm",
                            type: "submit",
                          }),
                        ),
                      ),
                    ),
                ),
              ),

              // Panel 2: PR & Checks
              h.section
                .attr("data-agent-panel", "pr")
                .class(x("stack"))
                .children(
                  PanelCard(h, {
                    title: "Change & Merge Gate",
                    headerRight: gate
                      ? Badge(h, {
                          label: gate.canMerge
                            ? "Ready to merge"
                            : `${gate.blockers.length} blocker(s)`,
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
                                ? `Linked to PR #${session.changeNumber} (${shortRef(session.branch)} -> ${shortRef(session.baseBranch)}).`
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
                              label: `View full PR #${session.changeNumber}`,
                              href: `${baseHref}/pulls/${session.changeNumber}`,
                            })
                          : undefined,
                      ),
                    ),
                  }),
                  ChecksCard(h, {
                    title: "CI Checks",
                    summary:
                      checks.length === 0
                        ? "No checks"
                        : `${passingChecks}/${checks.length} passed`,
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
                ),

              // Panel 3: Code & Diff
              h.section
                .attr("data-agent-panel", "code")
                .class(x("stack"))
                .children(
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
                ),

              // Panel 4: Forma Preview & Semantic Diff
              isFormaRepo
                ? h.section
                    .attr("data-agent-panel", "forma")
                    .class(x("stack"))
                    .children(
                      PanelCard(h, {
                        title: "Forma Preview & Semantic Diff",
                        headerRight: h.div.class(x("inlineRow")).children(
                          Button(h, {
                            label: "Open in Forma IDE",
                            href: `${baseHref}/forma/ide?ref=${encodeURIComponent(shortRef(session.branch))}`,
                            size: "sm",
                          }),
                          Button(h, {
                            label: "Full Preview",
                            href: `${baseHref}/forma/preview?ref=${encodeURIComponent(shortRef(session.branch))}&base=${encodeURIComponent(shortRef(session.baseBranch))}`,
                            size: "sm",
                            variant: "primary",
                          }),
                        ),
                        noPadding: true,
                        body: h.iframe
                          .attr(
                            "src",
                            `${baseHref}/forma/preview?ref=${encodeURIComponent(shortRef(session.branch))}&base=${encodeURIComponent(shortRef(session.baseBranch))}&embed=1`,
                          )
                          .attr("title", `Forma Preview for ${shortRef(session.branch)}`)
                          .attr("style", "width:100%;min-height:480px;border:0;display:block;"),
                      }),
                    )
                : undefined,
            ),
        ),
        h.el("script", WORKSPACE_INTERACTION_SCRIPT),
        isRunning ? h.el("script", liveScript) : undefined,
      ),
    });
  },
});
