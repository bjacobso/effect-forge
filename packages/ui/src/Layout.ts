import { Effect, Schema } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead, HtmlServer, Markdown, MarkdownParser } from "effect/ui/html";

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
  color-scheme: light dark;
  --bg: #ffffff;
  --bg-subtle: #f6f8fa;
  --bg-elevated: #ffffff;
  --bg-hover: #f3f4f6;
  --fg: #1f2328;
  --fg-muted: #59636e;
  --border: #d1d9e0;
  --accent: #0969da;
  --accent-hover: #0550ae;
  --accent-subtle: #ddf4ff;
  --nav-bg: #24292f;
  --nav-fg: #f0f6fc;
  --nav-muted: #9198a1;
  --success: #1a7f37;
  --success-bg: #dafbe1;
  --danger: #cf222e;
  --danger-bg: #ffebe9;
  --purple: #8250df;
  --purple-bg: #fbefff;
  --warn: #9a6700;
  --warn-bg: #fff8c5;
  --diff-add-bg: #e6ffec;
  --diff-add-num: #ccffd8;
  --diff-del-bg: #ffebe9;
  --diff-del-num: #ffd7d5;
  --diff-hunk-bg: #ddf4ff;
  --diff-hunk-fg: #0969da;
  --code-bg: #f6f8fa;
  --radius: 6px;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --bg-subtle: #161b22;
    --bg-elevated: #161b22;
    --bg-hover: #21262d;
    --fg: #e6edf3;
    --fg-muted: #8b949e;
    --border: #30363d;
    --accent: #58a6ff;
    --accent-hover: #79c0ff;
    --accent-subtle: rgba(56, 139, 253, 0.15);
    --nav-bg: #010409;
    --nav-fg: #f0f6fc;
    --nav-muted: #8b949e;
    --success: #3fb950;
    --success-bg: rgba(46, 160, 67, 0.18);
    --danger: #f85149;
    --danger-bg: rgba(248, 81, 73, 0.18);
    --purple: #a371f7;
    --purple-bg: rgba(163, 113, 247, 0.18);
    --warn: #d29922;
    --warn-bg: rgba(187, 128, 9, 0.18);
    --diff-add-bg: rgba(46, 160, 67, 0.15);
    --diff-add-num: rgba(46, 160, 67, 0.25);
    --diff-del-bg: rgba(248, 81, 73, 0.15);
    --diff-del-num: rgba(248, 81, 73, 0.25);
    --diff-hunk-bg: rgba(56, 139, 253, 0.12);
    --diff-hunk-fg: #79c0ff;
    --code-bg: #161b22;
  }
}

*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  color: var(--fg);
  background: var(--bg);
}

a {
  color: var(--accent);
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
  color: var(--accent-hover);
}

.topbar {
  background: var(--nav-bg);
  color: var(--nav-fg);
  border-bottom: 1px solid var(--border);
  padding: 0 20px;
}

.topbar-inner {
  max-width: 1200px;
  margin: 0 auto;
  height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 16px;
  color: var(--nav-fg);
  letter-spacing: -0.01em;
}

.brand:hover {
  color: var(--nav-fg);
  text-decoration: none;
  opacity: 0.9;
}

.brand-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 6px;
  background: var(--accent);
  color: #ffffff;
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 700;
}

.nav-links {
  display: flex;
  align-items: center;
  gap: 16px;
  font-size: 13px;
}

.nav-links a {
  color: var(--nav-muted);
}

.nav-links a:hover {
  color: var(--nav-fg);
  text-decoration: none;
}

.repo-header {
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--border);
  padding: 16px 20px 0;
}

.repo-header-inner {
  max-width: 1200px;
  margin: 0 auto;
}

.repo-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
}

.repo-title {
  font-size: 18px;
  font-weight: 600;
  margin: 0;
}

.repo-desc {
  margin: 0 0 12px;
  color: var(--fg-muted);
  font-size: 13px;
}

.repo-tabs {
  display: flex;
  gap: 4px;
  margin-top: 8px;
}

.repo-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  color: var(--fg-muted);
  font-weight: 500;
  border-bottom: 2px solid transparent;
}

.repo-tab:hover {
  color: var(--fg);
  text-decoration: none;
  border-bottom-color: var(--border);
}

.repo-tab.active {
  color: var(--fg);
  font-weight: 600;
  border-bottom-color: var(--accent);
}

.container {
  max-width: 1200px;
  margin: 0 auto;
  padding: 20px;
}

.breadcrumbs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 13px;
  color: var(--fg-muted);
  margin-bottom: 16px;
}

.breadcrumb-sep {
  color: var(--fg-muted);
  opacity: 0.6;
}

.card {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
  margin-bottom: 16px;
}

.card-header {
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--border);
  padding: 10px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  font-weight: 600;
}

.card-body {
  padding: 16px;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 16px;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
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
  gap: 12px;
  margin-bottom: 14px;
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
  padding: 4px 10px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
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
  padding: 6px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--fg);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.btn:hover {
  background: var(--bg-hover);
  text-decoration: none;
}

.btn-primary {
  background: var(--success);
  color: #ffffff;
  border-color: transparent;
}

.btn-primary:hover {
  opacity: 0.92;
  color: #ffffff;
}

.table {
  width: 100%;
  border-collapse: collapse;
}

.table th,
.table td {
  padding: 8px 14px;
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
  font-size: 12px;
  color: var(--fg-muted);
  font-weight: 600;
  background: var(--bg-subtle);
}

.list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.list-item {
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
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
  font-size: 12px;
  line-height: 1.55;
  background: var(--code-bg);
}

.code-table td {
  padding: 0 12px;
  vertical-align: top;
}

.code-ln {
  width: 1%;
  min-width: 48px;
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
}

.diff-line-add .diff-gutter {
  background: var(--diff-add-num);
  color: var(--success);
}

.diff-line-del {
  background: var(--diff-del-bg);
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
  border: 1px solid var(--border);
  border-radius: var(--radius);
  margin-bottom: 12px;
  overflow: hidden;
}

.comment-header {
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--border);
  padding: 8px 14px;
  font-size: 13px;
  display: flex;
  justify-content: space-between;
  gap: 8px;
}

.comment-body {
  padding: 14px;
}

.prose h1, .prose h2, .prose h3 {
  margin-top: 1em;
  margin-bottom: 0.5em;
  line-height: 1.25;
}

.prose h1:first-child, .prose h2:first-child {
  margin-top: 0;
}

.prose pre {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 12px;
}

.prose code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  background: var(--code-bg);
  padding: 2px 5px;
  border-radius: 4px;
}

.prose pre code {
  background: transparent;
  padding: 0;
}

.empty-state {
  padding: 32px 16px;
  text-align: center;
  color: var(--fg-muted);
}

.form-group {
  margin-bottom: 14px;
}

.form-label {
  display: block;
  font-weight: 600;
  margin-bottom: 4px;
  font-size: 13px;
}

.form-input,
.form-textarea,
.form-select {
  width: 100%;
  padding: 7px 10px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  font-family: inherit;
  font-size: 13px;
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
  padding: 10px 12px;
  border-radius: var(--radius);
  background: var(--danger-bg);
  color: var(--danger);
  margin-bottom: 14px;
  font-size: 13px;
}

.inline-form {
  display: inline-flex;
  align-items: center;
  margin: 0;
}

.nav-user {
  color: var(--nav-fg);
  font-weight: 600;
}

.nav-btn {
  background: transparent;
  border: 1px solid var(--nav-muted);
  color: var(--nav-fg);
  border-radius: var(--radius);
  padding: 3px 9px;
  font-size: 12px;
  cursor: pointer;
}

.nav-btn:hover {
  border-color: var(--nav-fg);
}

.btn-danger {
  background: var(--danger);
  color: #ffffff;
  border-color: transparent;
}

.btn-danger:hover {
  opacity: 0.92;
  color: #ffffff;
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
  font-size: 12px;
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
  background: #0d1117;
  color: #e6edf3;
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
  color: #8b949e;
  user-select: none;
  flex-shrink: 0;
}

.log-stderr {
  color: #f85149;
}

.log-system {
  color: #79c0ff;
}

.footer {
  max-width: 1200px;
  margin: 24px auto 32px;
  padding: 16px 20px 0;
  border-top: 1px solid var(--border);
  color: var(--fg-muted);
  font-size: 12px;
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
    readonly content: View.Content<Msg>;
  },
): View.Content<Msg> => {
  const crumbs = options.breadcrumbs ?? [];
  const repo = options.repo;
  const currentUser = options.currentUser ?? null;

  return h.div.class("page").children(
    h.header.class("topbar").children(
      h.div.class("topbar-inner").children(
        h.a
          .class("brand")
          .attr("href", "/")
          .children(h.span.class("brand-mark").children("ef"), h.span.children("effect-forge")),
        h.nav
          .class("nav-links")
          .attr("aria-label", "Primary")
          .children(
            h.a.attr("href", "/").children("Explore"),
            h.a.attr("href", "/new").children("New Repo"),
            h.a.attr("href", "/api/v1/version").children("API"),
            currentUser
              ? h.span.class("nav-user mono").children(`@${currentUser}`)
              : h.a.attr("href", "/login").children("Sign In"),
            currentUser
              ? h.form
                  .class("inline-form")
                  .attr("method", "post")
                  .attr("action", "/logout")
                  .children(h.button.class("nav-btn").attr("type", "submit").children("Sign Out"))
              : undefined,
          ),
      ),
    ),
    repo
      ? h.section.class("repo-header").children(
          h.div.class("repo-header-inner").children(
            h.div
              .class("repo-title-row")
              .children(
                h.h1
                  .class("repo-title")
                  .children(
                    h.a.attr("href", "/").children(repo.owner),
                    h.span.class("muted").children(" / "),
                    h.a.attr("href", `/${repo.owner}/${repo.repo}`).children(repo.repo),
                  ),
                h.span.class("badge").children(repo.isPrivate ? "Private" : "Public"),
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
        h.span.children("SSR powered by effect/ui"),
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
    <style>${FORGE_STYLESHEET}</style>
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
      content: h.div
        .class("card")
        .children(
          h.div.class("card-header").children(`${h.props.status} · ${h.props.title}`),
          h.div
            .class("card-body")
            .children(
              h.p.children(h.props.message),
              h.a.class("btn").attr("href", "/").children("Back to Explore"),
            ),
        ),
    }),
});
