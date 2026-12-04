import { CommentSchema, IssueSchema, RepositorySchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { CommentCard, formatTimestamp, pageShell, pluralize } from "./Layout.js";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  PageHeader,
  PanelCard,
  PillGroup,
  SectionTitle,
  textareaClass,
  x,
} from "./primitives.js";

const IssueStateBadge = <Msg>(h: Html.H<Msg>, state: "open" | "closed") =>
  Badge(h, { label: state, tone: state === "open" ? "success" : "danger" });

export const IssuesListPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  stateFilter: Schema.NullOr(Schema.Literals(["open", "closed"])),
  issues: Schema.Array(IssueSchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type IssuesListPageProps = typeof IssuesListPagePropsSchema.Type;

export const IssuesListPageComponent = Html.component({
  name: "IssuesListPage",
  props: IssuesListPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Issues · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, stateFilter, issues, currentUser } = h.props;
    const baseHref = `/${repo.owner}/${repo.name}/issues`;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "issues",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Issues" },
      ],
      content: h.div.class(x("stack")).children(
        h.div.class(x("pageToolbar")).children(
          PillGroup(h, undefined, [
            { label: "All", href: baseHref, active: stateFilter === null },
            { label: "Open", href: `${baseHref}?state=open`, active: stateFilter === "open" },
            {
              label: "Closed",
              href: `${baseHref}?state=closed`,
              active: stateFilter === "closed",
            },
          ]),
          h.div
            .class(x("inlineRow"))
            .children(
              h.span.class(x("muted")).children(pluralize(issues.length, "issue")),
              Button(h, { label: "New Issue", href: `${baseHref}/new`, variant: "primary" }),
            ),
        ),
        PanelCard(h, {
          title: "Issues",
          noPadding: true,
          body:
            issues.length === 0
              ? EmptyState(h, "No issues match this filter.")
              : h.ul.class(x("list")).children(
                  ...issues.map((issue) =>
                    h.li.class(x("listItem")).children(
                      h.div.class(x("listItemMain")).children(
                        h.div.class(x("inlineRow")).children(
                          IssueStateBadge(h, issue.state),
                          h.a
                            .class(x("quietLink"))
                            .attr("href", `${baseHref}/${issue.number}`)
                            .children(
                              h.span.class(x("faint")).children(`#${issue.number} `),
                              issue.title,
                            ),
                          ...issue.labels.map((label) => Badge(h, { label, tone: "accent" })),
                        ),
                        h.div
                          .class(x("listItemMeta"))
                          .children(
                            `Opened by @${issue.authorUsername} · ${formatTimestamp(issue.createdAt)}`,
                          ),
                      ),
                    ),
                  ),
                ),
        }),
      ),
    });
  },
});

export const IssueDetailPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  issue: IssueSchema,
  comments: Schema.Array(CommentSchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type IssueDetailPageProps = typeof IssueDetailPagePropsSchema.Type;

export const IssueDetailPageComponent = Html.component({
  name: "IssueDetailPage",
  props: IssueDetailPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(
      `#${$.props.issue.number} ${$.props.issue.title} · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`,
    ),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, issue, comments, currentUser } = h.props;
    const issueHref = `/${repo.owner}/${repo.name}/issues/${issue.number}`;
    const nextState = issue.state === "open" ? "closed" : "open";

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "issues",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Issues", href: `/${repo.owner}/${repo.name}/issues` },
        { label: `#${issue.number}` },
      ],
      content: h.div.children(
        PageHeader(h, {
          number: `#${issue.number}`,
          title: issue.title,
          meta: [
            IssueStateBadge(h, issue.state),
            h.span
              .class(x("muted"))
              .children(
                `Opened by @${issue.authorUsername} on ${formatTimestamp(issue.createdAt)}`,
              ),
            ...issue.labels.map((label) => Badge(h, { label, tone: "accent" })),
          ],
          actions: [
            h.form
              .class(x("inlineForm"))
              .attr("method", "post")
              .attr("action", `${issueHref}/state`)
              .children(
                h.input.attr("type", "hidden").attr("name", "state").value(nextState),
                Button(h, {
                  label: issue.state === "open" ? "Close Issue" : "Reopen Issue",
                  type: "submit",
                  variant: issue.state === "open" ? "danger" : "primary",
                }),
              ),
          ],
        }),
        h.div.class(x("stack")).children(
          CommentCard(h, {
            author: issue.authorUsername,
            createdAt: issue.createdAt,
            body: issue.body,
          }),
        ),
        SectionTitle(h, "Comments", comments.length),
        h.div.class(x("stack")).children(
          ...(comments.length === 0
            ? [PanelCard(h, { noPadding: true, body: EmptyState(h, "No comments yet.") })]
            : comments.map((comment) =>
                CommentCard(h, {
                  author: comment.authorUsername,
                  createdAt: comment.createdAt,
                  body: comment.body,
                }),
              )),
          PanelCard(h, {
            title: "Add Comment",
            body: h.form
              .attr("method", "post")
              .attr("action", `${issueHref}/comments`)
              .children(
                Field(h, {
                  label: "Comment",
                  htmlFor: "comment-body",
                  hint: "Markdown supported.",
                  control: h.textarea
                    .class(textareaClass())
                    .attr("id", "comment-body")
                    .attr("name", "body")
                    .attr("rows", "4")
                    .attr("required", "required")
                    .attr("placeholder", "Leave a comment..."),
                }),
                h.div
                  .class(x("formActions"))
                  .children(
                    Button(h, { label: "Post Comment", type: "submit", variant: "primary" }),
                  ),
              ),
          }),
        ),
      ),
    });
  },
});
