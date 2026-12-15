import { Effect, Schema } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead, HtmlServer, Markdown, MarkdownParser } from "effect/ui/html";
import {
  Badge,
  Button,
  joinClasses,
  LetterBadge,
  PanelCard,
  STYLEX_CSS,
  THEME_BOOT_SCRIPT,
  THEME_TOGGLE_SCRIPT,
  WorkspaceBar,
  type WorkspaceTabItem,
  x,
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
  readonly isFormaRepo?: boolean | undefined;
  readonly activeTab:
    | "code"
    | "commits"
    | "issues"
    | "pulls"
    | "actions"
    | "deployments"
    | "agents"
    | "forma-ide"
    | "forma-preview";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);

/**
 * Deterministic (SSR-safe, UTC) human timestamp: "Dec 4, 2026 · 22:16 UTC".
 * Accepts ISO strings or epoch milliseconds; returns the input unchanged if unparseable.
 */
export const formatTimestamp = (input: string | number): string => {
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return String(input);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()} · ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
};

/** Strip `refs/heads/` so branch refs read as branch names. */
export const shortRef = (ref: string): string =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;

export const pluralize = (count: number, singular: string, plural = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : plural}`;

export const renderMarkdown = <Msg>(h: Html.H<Msg>, source: string): View.Content<Msg> => {
  const doc = MarkdownParser.parseMarkdown(source);
  // `prose` is the hook for the global Markdown descendant rules (see build-stylex.ts).
  return Markdown.view(h, doc).class(joinClasses("prose", x("prose")));
};

export interface CommentCardProps<Msg = never> {
  readonly author: string;
  readonly createdAt: string;
  readonly body: string;
  readonly badge?: View.Content<Msg> | undefined;
  readonly emptyText?: string | undefined;
}

/** Author header + Markdown body — shared by issue/PR descriptions, comments and reviews. */
export const CommentCard = <Msg>(h: Html.H<Msg>, props: CommentCardProps<Msg>): View.Content<Msg> =>
  PanelCard(h, {
    header: [h.span.class(x("strong")).children(`@${props.author}`), props.badge],
    headerRight: h.span
      .class(x("muted"))
      .attr("title", props.createdAt)
      .children(formatTimestamp(props.createdAt)),
    body:
      props.body.trim().length > 0
        ? renderMarkdown(h, props.body)
        : h.p.class(x("muted")).children(props.emptyText ?? "No description provided."),
  });

type RepoTab = RepoNavContext["activeTab"];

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
    { label: "Explore", href: "/", active: !repo && !options.zooActive },
    { label: "New Repo", href: "/new", badge: "+" },
  ];
  if (repo) {
    workspaceTabs.push({
      label: `${repo.owner}/${repo.repo}`,
      href: `/${repo.owner}/${repo.repo}`,
      active: true,
      status: "success",
      hideOnMobile: true,
    });
  }

  const repoTab = (tab: RepoTab, label: string, href: string) =>
    h.a
      .class(x("repoTab", repo?.activeTab === tab && "repoTabActive"))
      .attr("href", href)
      .children(label);

  return h.div.class(x("page")).children(
    WorkspaceBar(h, {
      brand: "effect-forge",
      brandHref: "/",
      tabs: workspaceTabs,
      showZooLink: true,
      zooActive: options.zooActive ?? false,
      right: [
        h.a.class(x("navLink", "mobileHidden")).attr("href", "/api/v1/version").children("API"),
        currentUser
          ? h.span.class(x("navUser")).children(`@${currentUser}`)
          : h.a.class(x("navLink")).attr("href", "/login").children("Sign In"),
        currentUser
          ? h.form
              .class(x("inlineForm"))
              .attr("method", "post")
              .attr("action", "/logout")
              .children(h.button.class(x("navLink")).attr("type", "submit").children("Sign Out"))
          : undefined,
      ],
    }),
    repo
      ? h.section.class(x("repoHeader")).children(
          h.div.class(x("repoHeaderInner")).children(
            h.div
              .class(x("repoTitleRow"))
              .children(
                h.h1
                  .class(x("repoTitle"))
                  .children(
                    LetterBadge(h, repo.owner[0] ?? "R"),
                    h.a.attr("href", "/").children(repo.owner),
                    h.span.class(x("faint")).children("/"),
                    h.a.attr("href", `/${repo.owner}/${repo.repo}`).children(repo.repo),
                  ),
                Badge(h, { label: repo.isPrivate ? "Private" : "Public" }),
                Badge(h, { label: repo.defaultBranch, tone: "accent", mono: true }),
              ),
            repo.description ? h.p.class(x("repoDesc")).children(repo.description) : undefined,
            h.nav
              .class(x("repoTabs"))
              .attr("aria-label", "Repository")
              .children(
                repoTab("code", "Code", `/${repo.owner}/${repo.repo}`),
                repoTab(
                  "commits",
                  "Commits",
                  `/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(repo.defaultBranch)}`,
                ),
                repoTab("issues", "Issues", `/${repo.owner}/${repo.repo}/issues`),
                repoTab("pulls", "Pull Requests", `/${repo.owner}/${repo.repo}/pulls`),
                repoTab("actions", "Actions", `/${repo.owner}/${repo.repo}/actions`),
                repoTab("deployments", "Deployments", `/${repo.owner}/${repo.repo}/deployments`),
                repoTab("agents", "Agents", `/${repo.owner}/${repo.repo}/agents`),
                repo.isFormaRepo ||
                  repo.activeTab === "forma-ide" ||
                  repo.activeTab === "forma-preview"
                  ? repoTab("forma-ide", "Forma IDE", `/${repo.owner}/${repo.repo}/forma/ide`)
                  : undefined,
                repo.isFormaRepo ||
                  repo.activeTab === "forma-ide" ||
                  repo.activeTab === "forma-preview"
                  ? repoTab(
                      "forma-preview",
                      "Forma Preview",
                      `/${repo.owner}/${repo.repo}/forma/preview`,
                    )
                  : undefined,
              ),
          ),
        )
      : undefined,
    h.main.class(x("container")).children(
      crumbs.length > 0
        ? h.nav
            .class(x("breadcrumbs"))
            .attr("aria-label", "Breadcrumb")
            .children(
              ...crumbs.flatMap((crumb, idx) => {
                const node = crumb.href
                  ? h.a.attr("href", crumb.href).children(crumb.label)
                  : h.span.attr("aria-current", "page").children(crumb.label);
                return idx === 0
                  ? [node]
                  : [
                      h.span.class(x("breadcrumbSep")).attr("aria-hidden", "true").children("/"),
                      node,
                    ];
              }),
            )
        : undefined,
      options.content,
    ),
    h.footer
      .class(x("footer"))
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
    <script>${THEME_BOOT_SCRIPT}</script>
    ${rendered.head}
    <style>${STYLEX_CSS}</style>
  </head>
  <body${bodyAttrs}>${rendered.html}<script>${THEME_TOGGLE_SCRIPT}</script></body>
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
          h.p.class(x("muted")).children(h.props.message),
          Button(h, { label: "Back to Explore", href: "/" }),
        ],
      }),
    }),
});
