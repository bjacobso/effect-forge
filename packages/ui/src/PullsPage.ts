import {
  CommentSchema,
  PullRequestReviewSchema,
  PullRequestSchema,
  RepositorySchema,
} from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { CommitStatusViewSchema, DiffFileViewSchema } from "./CommitsPage.js";
import { countDiffStats, renderMultiFileDiff } from "./DiffRenderer.js";
import { CommentCard, formatTimestamp, pageShell, pluralize, shortRef } from "./Layout.js";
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
  PageHeader,
  PanelCard,
  PillGroup,
  type RuneStatus,
  SectionTitle,
  selectClass,
  SplitPane,
  textareaClass,
  x,
} from "./primitives.js";

const prStateTone = (state: "open" | "closed" | "merged"): BadgeTone =>
  state === "open" ? "success" : state === "merged" ? "violet" : "danger";

const PrStateBadge = <Msg>(h: Html.H<Msg>, state: "open" | "closed" | "merged") =>
  Badge(h, { label: state, tone: prStateTone(state) });

const reviewTone = (state: string): BadgeTone =>
  state === "approved" ? "success" : state === "changes_requested" ? "danger" : "default";

const BranchFlow = <Msg>(h: Html.H<Msg>, headRef: string, baseRef: string) =>
  Badge(h, { label: `${shortRef(headRef)} → ${shortRef(baseRef)}`, mono: true });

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

export const PullsListPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  stateFilter: Schema.NullOr(Schema.Literals(["open", "closed", "merged"])),
  pulls: Schema.Array(PullRequestSchema),
  isFormaRepo: Schema.optional(Schema.Boolean),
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
    const { repo, stateFilter, pulls, isFormaRepo, currentUser } = h.props;
    const baseHref = `/${repo.owner}/${repo.name}/pulls`;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        isFormaRepo: Boolean(isFormaRepo),
        activeTab: "pulls",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Pull Requests" },
      ],
      content: h.div.class(x("stack")).children(
        h.div.class(x("pageToolbar")).children(
          PillGroup(h, undefined, [
            { label: "All", href: baseHref, active: stateFilter === null },
            { label: "Open", href: `${baseHref}?state=open`, active: stateFilter === "open" },
            {
              label: "Merged",
              href: `${baseHref}?state=merged`,
              active: stateFilter === "merged",
            },
            {
              label: "Closed",
              href: `${baseHref}?state=closed`,
              active: stateFilter === "closed",
            },
          ]),
          h.span.class(x("muted")).children(pluralize(pulls.length, "pull request")),
        ),
        PanelCard(h, {
          title: "Pull Requests",
          noPadding: true,
          body:
            pulls.length === 0
              ? EmptyState(h, "No pull requests match this filter.")
              : h.ul.class(x("list")).children(
                  ...pulls.map((pr) =>
                    h.li.class(x("listItem")).children(
                      h.div.class(x("listItemMain")).children(
                        h.div.class(x("inlineRow")).children(
                          PrStateBadge(h, pr.state),
                          h.a
                            .class(x("quietLink"))
                            .attr("href", `${baseHref}/${pr.number}`)
                            .children(
                              h.span.class(x("faint")).children(`#${pr.number} `),
                              pr.title,
                            ),
                          BranchFlow(h, pr.headRef, pr.baseRef),
                        ),
                        h.div
                          .class(x("listItemMeta"))
                          .children(
                            `Opened by @${pr.authorUsername} · ${formatTimestamp(pr.createdAt)}`,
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

export const PullDetailPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  pull: PullRequestSchema,
  comments: Schema.Array(CommentSchema),
  diffFiles: Schema.Array(DiffFileViewSchema),
  reviews: Schema.optional(Schema.Array(PullRequestReviewSchema)),
  commitStatuses: Schema.optional(Schema.Array(CommitStatusViewSchema)),
  isFormaRepo: Schema.optional(Schema.Boolean),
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
    const { repo, pull, comments, diffFiles, isFormaRepo, currentUser } = h.props;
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
        isFormaRepo: Boolean(isFormaRepo),
        activeTab: "pulls",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: "Pull Requests", href: `/${repo.owner}/${repo.name}/pulls` },
        { label: `#${pull.number}` },
      ],
      content: h.div.children(
        PageHeader(h, {
          number: `#${pull.number}`,
          title: pull.title,
          meta: [
            PrStateBadge(h, pull.state),
            BranchFlow(h, pull.headRef, pull.baseRef),
            h.span
              .class(x("muted"))
              .children(`Opened by @${pull.authorUsername} on ${formatTimestamp(pull.createdAt)}`),
          ],
        }),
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
              title: "Changed files",
              additions: totalAdditions,
              deletions: totalDeletions,
              items: treeItems,
              showFilter: diffFiles.length > 6,
              filterPlaceholder: "Filter changed files...",
            }),
          ],
          main: [
            CommentCard(h, {
              author: pull.authorUsername,
              createdAt: pull.createdAt,
              body: pull.body,
            }),
            pull.state === "open"
              ? PanelCard(h, {
                  body: h.form
                    .class(x("callout"))
                    .attr("method", "post")
                    .attr("action", mergeAction)
                    .children(
                      h.div.children(
                        h.div.class(x("calloutTitle")).children("Ready to merge"),
                        h.div
                          .class(x("muted"))
                          .children(
                            `Merge ${shortRef(pull.headRef)} into ${shortRef(pull.baseRef)}.`,
                          ),
                      ),
                      Button(h, {
                        label: "Merge Pull Request",
                        type: "submit",
                        variant: "primary",
                      }),
                    ),
                })
              : pull.mergeCommitOid
                ? PanelCard(h, {
                    body: h.div
                      .class(x("inlineRow"))
                      .children(
                        Badge(h, { label: "Merged", tone: "violet" }),
                        h.span
                          .class(x("muted", "mono"))
                          .children(`Merge commit ${pull.mergeCommitOid.slice(0, 12)}`),
                      ),
                  })
                : undefined,
            diffFiles.length > 0
              ? h.section.children(
                  SectionTitle(h, "Files changed", diffFiles.length),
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
            isFormaRepo
              ? PanelCard(h, {
                  title: "Forma Preview & Semantic Diff",
                  headerRight: h.div.class(x("inlineRow")).children(
                    Button(h, {
                      label: "Open in Forma IDE",
                      href: `/${repo.owner}/${repo.name}/forma/ide?ref=${encodeURIComponent(shortRef(pull.headRef))}`,
                      size: "sm",
                    }),
                    Button(h, {
                      label: "Full Preview",
                      href: `/${repo.owner}/${repo.name}/forma/preview?ref=${encodeURIComponent(shortRef(pull.headRef))}&base=${encodeURIComponent(shortRef(pull.baseRef))}`,
                      size: "sm",
                      variant: "primary",
                    }),
                  ),
                  noPadding: true,
                  body: h.iframe
                    .attr(
                      "src",
                      `/${repo.owner}/${repo.name}/forma/preview?ref=${encodeURIComponent(shortRef(pull.headRef))}&base=${encodeURIComponent(shortRef(pull.baseRef))}&embed=1`,
                    )
                    .attr("title", `Forma Preview for PR #${pull.number}`)
                    .attr("style", "width:100%;min-height:420px;border:0;display:block;"),
                })
              : undefined,
            h.section.children(
              SectionTitle(h, "Reviews", reviews.length),
              h.div.class(x("stack")).children(
                ...(reviews.length === 0
                  ? [PanelCard(h, { noPadding: true, body: EmptyState(h, "No reviews yet.") })]
                  : reviews.map((review) =>
                      CommentCard(h, {
                        author: review.authorUsername,
                        createdAt: review.createdAt,
                        body: review.body,
                        emptyText: "No comment.",
                        badge: Badge(h, {
                          label: review.state.replace("_", " "),
                          tone: reviewTone(review.state),
                        }),
                      }),
                    )),
              ),
            ),
            h.section.children(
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
              ),
            ),
            PanelCard(h, {
              title: "Submit Review",
              body: h.form
                .attr("method", "post")
                .attr("action", `${pullHref}/reviews`)
                .children(
                  Field(h, {
                    label: "Decision",
                    htmlFor: "review-state",
                    control: h.select
                      .class(selectClass())
                      .attr("id", "review-state")
                      .attr("name", "state")
                      .children(
                        h.option.attr("value", "approved").children("Approve"),
                        h.option.attr("value", "commented").children("Comment"),
                        h.option.attr("value", "changes_requested").children("Request Changes"),
                      ),
                  }),
                  Field(h, {
                    label: "Review comment",
                    htmlFor: "review-body",
                    hint: "Markdown supported.",
                    control: h.textarea
                      .class(textareaClass())
                      .attr("id", "review-body")
                      .attr("name", "body")
                      .attr("rows", "3")
                      .attr("placeholder", "Leave a review comment..."),
                  }),
                  h.div
                    .class(x("formActions"))
                    .children(
                      Button(h, { label: "Submit Review", type: "submit", variant: "primary" }),
                    ),
                ),
            }),
          ],
        }),
      ),
    });
  },
});
