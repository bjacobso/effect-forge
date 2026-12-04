import { Effect, Schema } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead, HtmlServer, Markdown, MarkdownParser } from "effect/ui/html";
import {
  LetterBadge,
  PanelCard,
  STYLEX_CSS,
  WorkspaceBar,
  type WorkspaceTabItem,
} from "./primitives.js";

export interface Breadcrumb {
  readonly label: string;
  readonly href?: string | undefined;
}

export interface RepoNavContext {
  readonly owner: string;
  readonly repo: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly description?: string | undefined;
  readonly activeTab: "code" | "commits" | "issues" | "pulls" | "actions";
}

export const FORGE_STYLESHEET = `
:root {
  color-scheme: dark light;
  --bg: #0c0c0e;
  --bg-subtle: #131316;
  --bg-elevated: #18181b;
  --bg-hover: #1c1c21;
  --fg: #ececef;
  --fg-muted: #8b8b93;
  --border: #26262c;
  --border-strong: #34343d;
  --accent: #60a5fa;
  --accent-hover: #93c5fd;
  --accent-subtle: rgba(96, 165, 250, 0.14);
  --nav-bg: #131316;
  --nav-fg: #ececef;
  --nav-muted: #8b8b93;
  --success: #4ade80;
  --success-bg: rgba(74, 222, 128, 0.14);
  --danger: #f87171;
  --danger-bg: rgba(248, 113, 113, 0.14);
  --purple: #c084fc;
  --purple-bg: rgba(192, 132, 252, 0.14);
  --warn: #fbbf24;
  --warn-bg: rgba(251, 191, 36, 0.14);
  --diff-add-bg: #11251a;
  --diff-add-num: #1b4332;
  --diff-del-bg: #2a1518;
  --diff-del-num: #4c1d24;
  --diff-hunk-bg: rgba(96, 165, 250, 0.1);
  --diff-hunk-fg: #60a5fa;
  --code-bg: #101013;
  --radius: 6px;
  --radius-lg: 10px;
  --font-sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  --font-mono: "JetBrains Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0c0c0e;
    --bg-subtle: #131316;
    --bg-elevated: #18181b;
    --bg-hover: #1c1c21;
    --fg: #ececef;
    --fg-muted: #8b8b93;
    --border: #26262c;
    --border-strong: #34343d;
  }
}

:root[data-theme="light"] {
  color-scheme: light;
  --bg: #f4f4f6;
  --bg-subtle: #ffffff;
  --bg-elevated: #fafafb;
  --bg-hover: #ededf1;
  --fg: #141418;
  --fg-muted: #585862;
  --border: #e2e2e8;
  --border-strong: #c8c8d2;
  --accent: #2563eb;
  --accent-hover: #1d4ed8;
  --accent-subtle: rgba(37, 99, 235, 0.1);
  --nav-bg: #ffffff;
  --nav-fg: #141418;
  --nav-muted: #585862;
  --success: #16a34a;
  --success-bg: rgba(22, 163, 74, 0.12);
  --danger: #dc2626;
  --danger-bg: rgba(220, 38, 38, 0.12);
  --purple: #7c3aed;
  --purple-bg: rgba(124, 58, 237, 0.12);
  --warn: #d97706;
  --warn-bg: rgba(217, 119, 6, 0.12);
  --diff-add-bg: #e6f9ed;
  --diff-add-num: #bbf7d0;
  --diff-del-bg: #fdecec;
  --diff-del-num: #fecaca;
  --diff-hunk-bg: #eff6ff;
  --diff-hunk-fg: #2563eb;
  --code-bg: #f8f8fa;
}

*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.5;
  color: var(--fg);
  background: var(--bg);
  -webkit-font-smoothing: antialiased;
}

a {
  color: var(--accent);
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
  color: var(--accent-hover);
}

.page {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.repo-header {
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--border);
  padding: 12px 20px 0;
}

.repo-header-inner {
  max-width: 1360px;
  margin: 0 auto;
}

.repo-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 4px;
}

.repo-title {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.repo-desc {
  margin: 0 0 10px;
  color: var(--fg-muted);
  font-size: 12.5px;
}

.repo-tabs {
  display: flex;
  gap: 2px;
  margin-top: 4px;
}

.repo-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  color: var(--fg-muted);
  font-weight: 500;
  font-size: 12.5px;
  border-bottom: 2px solid transparent;
}

.repo-tab:hover {
  color: var(--fg);
  text-decoration: none;
  border-bottom-color: var(--border-strong);
}

.repo-tab.active {
  color: var(--fg);
  font-weight: 600;
  border-bottom-color: var(--accent);
}

.container {
  max-width: 1360px;
  width: 100%;
  margin: 0 auto;
  padding: 16px 20px;
  flex: 1;
}

.breadcrumbs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  color: var(--fg-muted);
  margin-bottom: 12px;
}

.breadcrumb-sep {
  color: var(--fg-muted);
  opacity: 0.5;
}

.card {
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  overflow: hidden;
  margin-bottom: 12px;
}

.card-header {
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border);
  padding: 9px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-weight: 600;
  font-size: 12.5px;
}

.card-body {
  padding: 14px;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 12px;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--fg-muted);
}

.badge-open {
  background: var(--success-bg);
  color: var(--success);
  border-color: transparent;
}

.badge-closed {
  background: var(--danger-bg);
  color: var(--danger);
  border-color: transparent;
}

.badge-merged {
  background: var(--purple-bg);
  color: var(--purple);
  border-color: transparent;
}

.badge-accent {
  background: var(--accent-subtle);
  color: var(--accent);
  border-color: transparent;
}

.badge-warn {
  background: var(--warn-bg);
  color: var(--warn);
  border-color: transparent;
}

.mono {
  font-family: var(--font-mono);
  font-size: 12px;
}

.muted {
  color: var(--fg-muted);
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 12px;
}

.branch-selector {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.branch-pill {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 11.5px;
}

.branch-pill:hover {
  color: var(--fg);
  text-decoration: none;
  border-color: var(--border-strong);
}

.branch-pill.active {
  border-color: var(--accent);
  background: var(--accent-subtle);
  color: var(--accent);
  font-weight: 600;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  text-decoration: none;
}

.btn-primary {
  background: var(--accent);
  color: #09090b;
  border-color: transparent;
  font-weight: 600;
}

.btn-primary:hover {
  opacity: 0.92;
  color: #09090b;
}

.btn-danger {
  background: var(--danger);
  color: #09090b;
  border-color: transparent;
  font-weight: 600;
}

.btn-danger:hover {
  opacity: 0.92;
  color: #09090b;
}

.table {
  width: 100%;
  border-collapse: collapse;
}

.table th,
.table td {
  padding: 7px 12px;
  text-align: left;
  border-bottom: 1px solid var(--border);
}

.table tr:last-child td {
  border-bottom: none;
}

.table tbody tr:hover {
  background: var(--bg-hover);
}

.table th {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fg-muted);
  font-weight: 600;
  background: var(--bg-elevated);
}

.list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.list-item {
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.list-item:last-child {
  border-bottom: none;
}

.list-item:hover {
  background: var(--bg-hover);
}

.code-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.55;
  background: var(--code-bg);
}

.code-table td {
  padding: 0 12px;
  vertical-align: top;
}

.code-ln {
  width: 1%;
  min-width: 44px;
  text-align: right;
  color: var(--fg-muted);
  user-select: none;
  border-right: 1px solid var(--border);
}

.code-ln a {
  color: inherit;
}

.code-line {
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
}

.diff-table td {
  padding: 0 10px;
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-line-add {
  background: var(--diff-add-bg);
  box-shadow: inset 2px 0 0 #22c55e;
}

.diff-line-add .diff-gutter {
  background: var(--diff-add-num);
  color: var(--success);
}

.diff-line-del {
  background: var(--diff-del-bg);
  box-shadow: inset 2px 0 0 #ef4444;
}

.diff-line-del .diff-gutter {
  background: var(--diff-del-num);
  color: var(--danger);
}

.diff-line-hunk {
  background: var(--diff-hunk-bg);
  color: var(--diff-hunk-fg);
}

.diff-gutter {
  width: 24px;
  text-align: center;
  user-select: none;
  color: var(--fg-muted);
  border-right: 1px solid var(--border);
}

.comment-card {
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  margin-bottom: 10px;
  overflow: hidden;
}

.comment-header {
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border);
  padding: 7px 12px;
  font-size: 12px;
  display: flex;
  justify-content: space-between;
  gap: 8px;
}

.comment-body {
  padding: 12px 14px;
}

.prose h1, .prose h2, .prose h3 {
  margin-top: 1em;
  margin-bottom: 0.45em;
  line-height: 1.25;
}

.prose h1:first-child, .prose h2:first-child {
  margin-top: 0;
}

.prose pre {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 10px 12px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 12px;
}

.prose code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  background: var(--bg-elevated);
  padding: 2px 5px;
  border-radius: 4px;
}

.prose pre code {
  background: transparent;
  padding: 0;
}

.empty-state {
  padding: 28px 16px;
  text-align: center;
  color: var(--fg-muted);
}

.form-group {
  margin-bottom: 12px;
}

.form-label {
  display: block;
  font-weight: 600;
  margin-bottom: 4px;
  font-size: 12px;
  color: var(--fg-muted);
}

.form-input,
.form-textarea,
.form-select {
  width: 100%;
  padding: 6px 10px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  font-family: inherit;
  font-size: 12.5px;
}

.form-textarea {
  resize: vertical;
  line-height: 1.5;
}

.form-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
}

.form-error {
  padding: 9px 12px;
  border-radius: var(--radius);
  background: var(--danger-bg);
  color: var(--danger);
  margin-bottom: 12px;
  font-size: 12.5px;
}

.inline-form {
  display: inline-flex;
  align-items: center;
  margin: 0;
}

.nav-user {
  color: var(--nav-fg);
  font-weight: 600;
  font-size: 12px;
}

.nav-btn {
  background: transparent;
  border: 1px solid var(--border-strong);
  color: var(--nav-fg);
  border-radius: var(--radius);
  padding: 3px 9px;
  font-size: 11.5px;
  cursor: pointer;
}

.nav-btn:hover {
  background: var(--bg-hover);
}

.status-list {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  text-decoration: none;
}

.status-pill:hover {
  text-decoration: none;
  opacity: 0.88;
}

.status-success {
  background: var(--success-bg);
  color: var(--success);
}

.status-failure {
  background: var(--danger-bg);
  color: var(--danger);
}

.status-pending {
  background: var(--warn-bg);
  color: var(--warn);
}

.log-terminal {
  background: #0a0a0c;
  color: #e4e4e7;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
  padding: 12px 14px;
  overflow-x: auto;
  margin: 0;
}

.log-line {
  display: flex;
  gap: 10px;
  white-space: pre-wrap;
  word-break: break-word;
}

.log-time {
  color: #63636b;
  user-select: none;
  flex-shrink: 0;
}

.log-stderr {
  color: #f87171;
}

.log-system {
  color: #60a5fa;
}

.footer {
  max-width: 1360px;
  width: 100%;
  margin: 20px auto 24px;
  padding: 12px 20px 0;
  border-top: 1px solid var(--border);
  color: var(--fg-muted);
  font-size: 11.5px;
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
`;

export const renderMarkdown = <Msg>(h: Html.H<Msg>, source: string): View.Content<Msg> => {
  const doc = MarkdownParser.parseMarkdown(source);
  return Markdown.view(h, doc).class("prose");
};

export const pageShell = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly breadcrumbs?: ReadonlyArray<Breadcrumb> | undefined;
    readonly repo?: RepoNavContext | undefined;
    readonly currentUser?: string | null | undefined;
    readonly zooActive?: boolean | undefined;
    readonly content: View.Content<Msg>;
  },
): View.Content<Msg> => {
  const crumbs = options.breadcrumbs ?? [];
  const repo = options.repo;
  const currentUser = options.currentUser ?? null;

  const workspaceTabs: Array<WorkspaceTabItem> = [
    { label: "Explore", href: "/", badge: "E", active: !repo && !options.zooActive },
    { label: "New Repo", href: "/new", badge: "+" },
  ];
  if (repo) {
    workspaceTabs.push({
      label: `${repo.owner}/${repo.repo}`,
      href: `/${repo.owner}/${repo.repo}`,
      badge: repo.repo[0] ?? "R",
      active: true,
      status: "success",
    });
  }

  return h.div.class("page").children(
    WorkspaceBar(h, {
      brand: "effect-forge",
      brandHref: "/",
      tabs: workspaceTabs,
      showZooLink: true,
      zooActive: options.zooActive ?? false,
      right: [
        h.a.class("branch-pill").attr("href", "/api/v1/version").children("API"),
        currentUser
          ? h.span.class("nav-user mono").children(`@${currentUser}`)
          : h.a.class("branch-pill").attr("href", "/login").children("Sign In"),
        currentUser
          ? h.form
              .class("inline-form")
              .attr("method", "post")
              .attr("action", "/logout")
              .children(h.button.class("nav-btn").attr("type", "submit").children("Sign Out"))
          : undefined,
      ],
    }),
    repo
      ? h.section.class("repo-header").children(
          h.div.class("repo-header-inner").children(
            h.div
              .class("repo-title-row")
              .children(
                h.h1
                  .class("repo-title")
                  .children(
                    LetterBadge(h, repo.owner[0] ?? "R"),
                    h.a.attr("href", "/").children(repo.owner),
                    h.span.class("muted").children("/"),
                    h.a.attr("href", `/${repo.owner}/${repo.repo}`).children(repo.repo),
                  ),
                h.span.class("badge").children(repo.isPrivate ? "Private" : "Public"),
                h.span.class("badge badge-accent mono").children(repo.defaultBranch),
              ),
            repo.description ? h.p.class("repo-desc").children(repo.description) : undefined,
            h.nav
              .class("repo-tabs")
              .attr("aria-label", "Repository")
              .children(
                h.a
                  .class(repo.activeTab === "code" ? "repo-tab active" : "repo-tab")
                  .attr("href", `/${repo.owner}/${repo.repo}`)
                  .children("Code"),
                h.a
                  .class(repo.activeTab === "commits" ? "repo-tab active" : "repo-tab")
                  .attr(
                    "href",
                    `/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(repo.defaultBranch)}`,
                  )
                  .children("Commits"),
                h.a
                  .class(repo.activeTab === "issues" ? "repo-tab active" : "repo-tab")
                  .attr("href", `/${repo.owner}/${repo.repo}/issues`)
                  .children("Issues"),
                h.a
                  .class(repo.activeTab === "pulls" ? "repo-tab active" : "repo-tab")
                  .attr("href", `/${repo.owner}/${repo.repo}/pulls`)
                  .children("Pull Requests"),
                h.a
                  .class(repo.activeTab === "actions" ? "repo-tab active" : "repo-tab")
                  .attr("href", `/${repo.owner}/${repo.repo}/actions`)
                  .children("Actions"),
              ),
          ),
        )
      : undefined,
    h.main.class("container").children(
      crumbs.length > 0
        ? h.nav
            .class("breadcrumbs")
            .attr("aria-label", "Breadcrumb")
            .children(
              ...crumbs.flatMap((crumb, idx) => {
                const node = crumb.href
                  ? h.a.attr("href", crumb.href).children(crumb.label)
                  : h.span.children(crumb.label);
                return idx === 0
                  ? [node]
                  : [
                      h.span.class("breadcrumb-sep").attr("aria-hidden", "true").children("/"),
                      node,
                    ];
              }),
            )
        : undefined,
      options.content,
    ),
    h.footer
      .class("footer")
      .children(
        h.span.children("effect-forge · Git forge built with Effect v4.2"),
        h.span.children("SSR powered by effect/ui + StyleX"),
      ),
  );
};

export const renderDocument = (rendered: HtmlServer.Rendered<unknown>): string => {
  const htmlAttrs = rendered.htmlAttributes ? ` ${rendered.htmlAttributes}` : "";
  const bodyAttrs = rendered.bodyAttributes ? ` ${rendered.bodyAttributes}` : "";
  return `<!doctype html>
<html${htmlAttrs}>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    ${rendered.head}
    <style>${STYLEX_CSS}\n${FORGE_STYLESHEET}</style>
  </head>
  <body${bodyAttrs}>${rendered.html}</body>
</html>`;
};

export const renderPage = <Name extends string, Props, Model, Msg, Events, V extends View.Elements>(
  component: Parameters<
    typeof HtmlServer.renderToHtml<Name, Props, Model, Msg, Events, never, V, never>
  >[0],
  props: Props,
): Effect.Effect<string> =>
  HtmlServer.renderToHtml(component, Effect.succeed(props)).pipe(Effect.map(renderDocument));

export const ErrorPagePropsSchema = Schema.Struct({
  status: Schema.Number,
  title: Schema.String,
  message: Schema.String,
});
export type ErrorPageProps = typeof ErrorPagePropsSchema.Type;

export const ErrorPageComponent = Html.component({
  name: "ErrorPage",
  props: ErrorPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`${$.props.status} ${$.props.title} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) =>
    pageShell(h, {
      breadcrumbs: [{ label: "Home", href: "/" }, { label: `Error ${h.props.status}` }],
      content: PanelCard(h, {
        title: `${h.props.status} · ${h.props.title}`,
        body: [
          h.p.children(h.props.message),
          h.a.class("btn").attr("href", "/").children("Back to Explore"),
        ],
      }),
    }),
});
