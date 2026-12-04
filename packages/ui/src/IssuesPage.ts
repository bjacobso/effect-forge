import { CommentSchema, IssueSchema, RepositorySchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { pageShell, renderMarkdown } from "./Layout.js";

export const IssuesListPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  stateFilter: Schema.NullOr(Schema.Literals(["open", "closed"])),
  issues: Schema.Array(IssueSchema),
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
    const { repo, stateFilter, issues } = h.props;
    const baseHref = `/${repo.owner}/${repo.name}/issues`;

    return pageShell(h, {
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
      content: h.div.children(
        h.div.class("toolbar").children(
          h.div.class("branch-selector").children(
            h.a
              .class(stateFilter === null ? "branch-pill active" : "branch-pill")
              .attr("href", baseHref)
              .children("All"),
            h.a
              .class(stateFilter === "open" ? "branch-pill active" : "branch-pill")
              .attr("href", `${baseHref}?state=open`)
              .children("Open"),
            h.a
              .class(stateFilter === "closed" ? "branch-pill active" : "branch-pill")
              .attr("href", `${baseHref}?state=closed`)
              .children("Closed"),
          ),
          h.span.class("muted").children(`${issues.length} issues`),
        ),
        h.section
          .class("card")
          .children(
            h.div.class("card-header").children("Issues"),
            issues.length === 0
              ? h.div.class("empty-state").children("No issues match this filter.")
              : h.ul
                  .class("list")
                  .children(
                    ...issues.map((issue) =>
                      h.li
                        .class("list-item")
                        .children(
                          h.div.children(
                            h.div.children(
                              h.span
                                .class(
                                  issue.state === "open"
                                    ? "badge badge-open"
                                    : "badge badge-closed",
                                )
                                .children(issue.state),
                              " ",
                              h.a
                                .attr("href", `${baseHref}/${issue.number}`)
                                .children(`#${issue.number} ${issue.title}`),
                              ...issue.labels.flatMap((label) => [
                                " ",
                                h.span.class("badge badge-accent").children(label),
                              ]),
                            ),
                            h.div
                              .class("muted")
                              .children(`Opened by @${issue.authorUsername} · ${issue.createdAt}`),
                          ),
                        ),
                    ),
                  ),
          ),
      ),
    });
  },
});

export const IssueDetailPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  issue: IssueSchema,
  comments: Schema.Array(CommentSchema),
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
    const { repo, issue, comments } = h.props;

    return pageShell(h, {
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
        h.div
          .class("toolbar")
          .children(
            h.div.children(
              h.h2.children(`#${issue.number} ${issue.title}`),
              h.div
                .class("branch-selector")
                .children(
                  h.span
                    .class(issue.state === "open" ? "badge badge-open" : "badge badge-closed")
                    .children(issue.state),
                  h.span
                    .class("muted")
                    .children(`Opened by @${issue.authorUsername} on ${issue.createdAt}`),
                  ...issue.labels.map((label) =>
                    h.span.class("badge badge-accent").children(label),
                  ),
                ),
            ),
          ),
        h.article
          .class("comment-card")
          .children(
            h.div
              .class("comment-header")
              .children(
                h.strong.children(`@${issue.authorUsername}`),
                h.span.class("muted").children(issue.createdAt),
              ),
            h.div
              .class("comment-body")
              .children(
                issue.body.trim().length > 0
                  ? renderMarkdown(h, issue.body)
                  : h.p.class("muted").children("No description provided."),
              ),
          ),
        h.section.children(
          h.h3.children(`Comments (${comments.length})`),
          comments.length === 0
            ? h.div.class("card").children(h.div.class("empty-state").children("No comments yet."))
            : h.div.children(
                ...comments.map((comment) =>
                  h.article
                    .class("comment-card")
                    .children(
                      h.div
                        .class("comment-header")
                        .children(
                          h.strong.children(`@${comment.authorUsername}`),
                          h.span.class("muted").children(comment.createdAt),
                        ),
                      h.div.class("comment-body").children(renderMarkdown(h, comment.body)),
                    ),
                ),
              ),
        ),
      ),
    });
  },
});
