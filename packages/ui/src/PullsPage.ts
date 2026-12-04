import {
  CommentSchema,
  PullRequestReviewSchema,
  PullRequestSchema,
  RepositorySchema,
} from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { CommitStatusViewSchema, DiffFileViewSchema, renderCommitStatuses } from "./CommitsPage.js";
import { countDiffStats, renderMultiFileDiff } from "./DiffRenderer.js";
import { pageShell, renderMarkdown } from "./Layout.js";
import {
  type CheckRowItem,
  ChecksCard,
  FileTree,
  type FileTreeItem,
  PanelCard,
  type RuneStatus,
  SplitPane,
} from "./primitives.js";

const prStateBadgeClass = (state: "open" | "closed" | "merged"): string => {
  switch (state) {
    case "open":
      return "badge badge-open";
    case "merged":
      return "badge badge-merged";
    case "closed":
      return "badge badge-closed";
  }
};

const toRuneStatus = (state: "pending" | "success" | "failure" | "error"): RuneStatus => {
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

const shortRef = (ref: string): string =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;

export const PullsListPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  stateFilter: Schema.NullOr(Schema.Literals(["open", "closed", "merged"])),
  pulls: Schema.Array(PullRequestSchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PullsListPageProps = typeof PullsListPagePropsSchema.Type;

export const PullsListPageComponent = Html.component({
  name: "PullsListPage",
  props: PullsListPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Pull Requests · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, stateFilter, pulls, currentUser } = h.props;
    const baseHref = `/${repo.owner}/${repo.name}/pulls`;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "pulls",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Pull Requests" },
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
              .class(stateFilter === "merged" ? "branch-pill active" : "branch-pill")
              .attr("href", `${baseHref}?state=merged`)
              .children("Merged"),
            h.a
              .class(stateFilter === "closed" ? "branch-pill active" : "branch-pill")
              .attr("href", `${baseHref}?state=closed`)
              .children("Closed"),
          ),
          h.span.class("muted").children(`${pulls.length} pull requests`),
        ),
        PanelCard(h, {
          title: "Pull Requests",
          noPadding: true,
          body:
            pulls.length === 0
              ? h.div.class("empty-state").children("No pull requests match this filter.")
              : h.ul
                  .class("list")
                  .children(
                    ...pulls.map((pr) =>
                      h.li
                        .class("list-item")
                        .children(
                          h.div.children(
                            h.div.children(
                              h.span.class(prStateBadgeClass(pr.state)).children(pr.state),
                              " ",
                              h.a
                                .attr("href", `${baseHref}/${pr.number}`)
                                .children(`#${pr.number} ${pr.title}`),
                              " ",
                              h.span
                                .class("badge mono")
                                .children(`${shortRef(pr.headRef)} -> ${shortRef(pr.baseRef)}`),
                            ),
                            h.div
                              .class("muted")
                              .children(`Opened by @${pr.authorUsername} · ${pr.createdAt}`),
                          ),
                        ),
                    ),
                  ),
        }),
      ),
    });
  },
});

export const PullDetailPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  pull: PullRequestSchema,
  comments: Schema.Array(CommentSchema),
  diffFiles: Schema.Array(DiffFileViewSchema),
  reviews: Schema.optional(Schema.Array(PullRequestReviewSchema)),
  commitStatuses: Schema.optional(Schema.Array(CommitStatusViewSchema)),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PullDetailPageProps = typeof PullDetailPagePropsSchema.Type;

export const PullDetailPageComponent = Html.component({
  name: "PullDetailPage",
  props: PullDetailPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(
      `PR #${$.props.pull.number} ${$.props.pull.title} · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`,
    ),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, pull, comments, diffFiles, currentUser } = h.props;
    const reviews = h.props.reviews ?? [];
    const commitStatuses = h.props.commitStatuses ?? [];
    const pullHref = `/${repo.owner}/${repo.name}/pulls/${pull.number}`;
    const mergeAction = `${pullHref}/merge`;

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
        href: `#pr-diff-${idx}`,
      };
    });

    const checkRows: Array<CheckRowItem> = commitStatuses.map((st) => ({
      title: st.context,
      subtitle: st.description || st.state,
      status: toRuneStatus(st.state),
      meta: st.state,
      ...(st.targetUrl ? { href: st.targetUrl } : {}),
    }));

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "pulls",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Pull Requests", href: `/${repo.owner}/${repo.name}/pulls` },
        { label: `#${pull.number}` },
      ],
      content: h.div.children(
        h.div
          .class("toolbar")
          .children(
            h.div.children(
              h.h2.children(`#${pull.number} ${pull.title}`),
              h.div
                .class("branch-selector")
                .children(
                  h.span.class(prStateBadgeClass(pull.state)).children(pull.state),
                  h.span
                    .class("badge mono")
                    .children(`${shortRef(pull.headRef)} -> ${shortRef(pull.baseRef)}`),
                  h.span
                    .class("muted")
                    .children(`Opened by @${pull.authorUsername} on ${pull.createdAt}`),
                  commitStatuses.length > 0 ? renderCommitStatuses(h, commitStatuses) : undefined,
                ),
            ),
          ),
        SplitPane(h, {
          sidebar: [
            ChecksCard(h, {
              title: "Checks",
              summary:
                commitStatuses.length === 0
                  ? "No checks"
                  : `${commitStatuses.filter((s) => s.state === "success").length}/${commitStatuses.length} passed`,
              checks:
                checkRows.length > 0
                  ? checkRows
                  : [
                      {
                        title: "No CI checks yet",
                        subtitle: "Push a workflow in .forge/workflows/",
                        status: "muted",
                      },
                    ],
            }),
            FileTree(h, {
              title: "Git changes",
              additions: totalAdditions,
              deletions: totalDeletions,
              items: treeItems,
              showFilter: true,
              filterPlaceholder: "Filter changed files...",
            }),
          ],
          main: [
            h.article
              .class("comment-card")
              .children(
                h.div
                  .class("comment-header")
                  .children(
                    h.strong.children(`@${pull.authorUsername}`),
                    h.span.class("muted").children(pull.createdAt),
                  ),
                h.div
                  .class("comment-body")
                  .children(
                    pull.body.trim().length > 0
                      ? renderMarkdown(h, pull.body)
                      : h.p.class("muted").children("No description provided."),
                  ),
              ),
            pull.state === "open"
              ? PanelCard(h, {
                  title: "Merge Pull Request",
                  body: h.form
                    .attr("method", "post")
                    .attr("action", mergeAction)
                    .children(
                      h.p
                        .class("muted")
                        .children(
                          `Merge ${shortRef(pull.headRef)} into ${shortRef(pull.baseRef)}.`,
                        ),
                      h.button
                        .class("btn btn-primary")
                        .attr("type", "submit")
                        .children("Merge Pull Request"),
                    ),
                })
              : pull.mergeCommitOid
                ? PanelCard(h, {
                    body: h.div.children(
                      h.span.class("badge badge-merged").children("Merged"),
                      " ",
                      h.span
                        .class("mono muted")
                        .children(`Merge commit: ${pull.mergeCommitOid.slice(0, 12)}`),
                    ),
                  })
                : undefined,
            diffFiles.length > 0
              ? h.section.children(
                  h.h3.children(`Files Changed (${diffFiles.length})`),
                  renderMultiFileDiff(
                    h,
                    diffFiles.map((f, idx) => ({
                      path: f.path,
                      status: f.status,
                      unifiedDiff: f.unifiedDiff,
                      id: `pr-diff-${idx}`,
                    })),
                    { defaultMode: "split" },
                  ),
                )
              : undefined,
            h.section.children(
              h.h3.children(`Reviews (${reviews.length})`),
              reviews.length === 0
                ? PanelCard(h, {
                    noPadding: true,
                    body: h.div.class("empty-state").children("No reviews yet."),
                  })
                : h.div.children(
                    ...reviews.map((review) =>
                      h.article
                        .class("comment-card")
                        .children(
                          h.div
                            .class("comment-header")
                            .children(
                              h.span.children(
                                h.strong.children(`@${review.authorUsername}`),
                                " ",
                                h.span
                                  .class(
                                    review.state === "approved"
                                      ? "badge badge-open"
                                      : review.state === "changes_requested"
                                        ? "badge badge-closed"
                                        : "badge",
                                  )
                                  .children(review.state),
                              ),
                              h.span.class("muted").children(review.createdAt),
                            ),
                          review.body.trim().length > 0
                            ? h.div.class("comment-body").children(renderMarkdown(h, review.body))
                            : undefined,
                        ),
                    ),
                  ),
              PanelCard(h, {
                title: "Submit Review",
                body: h.form
                  .attr("method", "post")
                  .attr("action", `${pullHref}/reviews`)
                  .children(
                    h.div
                      .class("form-group")
                      .children(
                        h.label
                          .class("form-label")
                          .attr("for", "review-state")
                          .children("Decision"),
                        h.select
                          .class("form-select")
                          .attr("id", "review-state")
                          .attr("name", "state")
                          .children(
                            h.option.attr("value", "approved").children("Approve"),
                            h.option.attr("value", "commented").children("Comment"),
                            h.option.attr("value", "changes_requested").children("Request Changes"),
                          ),
                      ),
                    h.div
                      .class("form-group")
                      .children(
                        h.label
                          .class("form-label")
                          .attr("for", "review-body")
                          .children("Review Comment"),
                        h.textarea
                          .class("form-textarea")
                          .attr("id", "review-body")
                          .attr("name", "body")
                          .attr("rows", "3")
                          .attr("placeholder", "Leave a review comment..."),
                      ),
                    h.div
                      .class("form-actions")
                      .children(
                        h.button
                          .class("btn btn-primary")
                          .attr("type", "submit")
                          .children("Submit Review"),
                      ),
                  ),
              }),
            ),
            h.section.children(
              h.h3.children(`Comments (${comments.length})`),
              comments.length === 0
                ? PanelCard(h, {
                    noPadding: true,
                    body: h.div.class("empty-state").children("No comments yet."),
                  })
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
          ],
        }),
      ),
    });
  },
});
