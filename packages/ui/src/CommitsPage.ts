import { RepositorySchema } from "@effect-forge/core";
import { Schema, TextDiff } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { renderMultiFileDiff } from "./DiffRenderer.js";
import { formatTimestamp as formatIso, pageShell, pluralize } from "./Layout.js";
import {
  Badge,
  type BadgeTone,
  Button,
  EmptyState,
  PanelCard,
  PillGroup,
  type RuneStatus,
  x,
} from "./primitives.js";

export const CommitStatusViewSchema = Schema.Struct({
  context: Schema.String,
  state: Schema.Literals(["pending", "success", "failure", "error"]),
  description: Schema.String,
  targetUrl: Schema.NullOr(Schema.String),
});
export type CommitStatusView = typeof CommitStatusViewSchema.Type;

export const CommitViewSchema = Schema.Struct({
  oid: Schema.String,
  tree: Schema.String,
  parents: Schema.Array(Schema.String),
  authorName: Schema.String,
  authorEmail: Schema.String,
  authorTimestamp: Schema.Number,
  message: Schema.String,
  statuses: Schema.optional(Schema.Array(CommitStatusViewSchema)),
});
export type CommitView = typeof CommitViewSchema.Type;

const commitStatusTone = (state: CommitStatusView["state"]): BadgeTone => {
  switch (state) {
    case "success":
      return "success";
    case "failure":
    case "error":
      return "danger";
    case "pending":
      return "warning";
  }
};

const commitStatusDot = (state: CommitStatusView["state"]): RuneStatus =>
  state === "success" ? "success" : state === "pending" ? "pending" : "failure";

export const renderCommitStatuses = <Msg>(
  h: Html.H<Msg>,
  statuses: ReadonlyArray<CommitStatusView>,
): View.Content<Msg> | undefined => {
  if (statuses.length === 0) return undefined;
  return h.span.class(x("inlineRow")).children(
    ...statuses.map((st) => {
      const label = `${st.context}: ${st.state}`;
      return Badge(h, {
        label,
        tone: commitStatusTone(st.state),
        dot: commitStatusDot(st.state),
        href: st.targetUrl ?? undefined,
        title: st.description || label,
      });
    }),
  );
};

export const DiffFileViewSchema = Schema.Struct({
  path: Schema.String,
  status: Schema.Literals(["added", "modified", "deleted"]),
  unifiedDiff: Schema.String,
});
export type DiffFileView = typeof DiffFileViewSchema.Type;

export const CommitsPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  ref: Schema.String,
  branches: Schema.Array(Schema.String),
  commits: Schema.Array(CommitViewSchema),
  selectedDiffOid: Schema.NullOr(Schema.String),
  diffFiles: Schema.Array(DiffFileViewSchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CommitsPageProps = typeof CommitsPagePropsSchema.Type;

export const computeUnifiedDiff = (path: string, before: string, after: string): string =>
  TextDiff.unified(TextDiff.lines(before, after), {
    fromFile: `a/${path}`,
    toFile: `b/${path}`,
  });

const formatTimestamp = (unixSeconds: number): string => formatIso(unixSeconds * 1000);

export const renderUnifiedDiffView = <Msg>(
  h: Html.H<Msg>,
  files: ReadonlyArray<DiffFileView>,
): View.Content<Msg> =>
  files.length === 0
    ? PanelCard(h, { noPadding: true, body: EmptyState(h, "No file differences to display.") })
    : renderMultiFileDiff(
        h,
        files.map((file, idx) => ({
          path: file.path,
          status: file.status,
          unifiedDiff: file.unifiedDiff,
          id: `commit-diff-${idx}`,
        })),
      );

export const CommitsPageComponent = Html.component({
  name: "CommitsPage",
  props: CommitsPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(
      `Commits (${$.props.ref}) · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`,
    ),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, ref, branches, commits, selectedDiffOid, diffFiles, currentUser } = h.props;
    const branchList = branches.includes(ref) ? branches : [ref, ...branches];
    const base = `/${repo.owner}/${repo.name}`;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "commits",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: base },
        { label: `Commits (${ref})` },
      ],
      content: h.div.class(x("stack")).children(
        h.div.class(x("pageToolbar")).children(
          PillGroup(
            h,
            "Branch",
            branchList.map((branch) => ({
              label: branch,
              href: `${base}/commits/${encodeURIComponent(branch)}`,
              active: branch === ref,
              mono: true,
            })),
          ),
          h.span.class(x("muted")).children(pluralize(commits.length, "commit")),
        ),
        selectedDiffOid !== null
          ? h.div.class(x("stack")).children(
              h.div.class(x("spread")).children(
                h.strong.children(`Diff for commit ${selectedDiffOid.slice(0, 7)}`),
                Button(h, {
                  label: "Close Diff",
                  href: `${base}/commits/${encodeURIComponent(ref)}`,
                  size: "sm",
                }),
              ),
              renderUnifiedDiffView(h, diffFiles),
            )
          : undefined,
        PanelCard(h, {
          title: "Commit History",
          noPadding: true,
          body:
            commits.length === 0
              ? EmptyState(h, "No commits on this ref yet.")
              : h.ul.class(x("list")).children(
                  ...commits.map((commit) => {
                    const [subject = "(no message)", ...rest] = commit.message.trim().split("\n");
                    const body = rest.join("\n").trim();
                    const statuses = commit.statuses ?? [];
                    return h.li.class(x("listItem")).children(
                      h.div
                        .class(x("listItemMain"))
                        .children(
                          h.div
                            .class(x("inlineRow"))
                            .children(
                              h.span.class(x("strong")).children(subject),
                              renderCommitStatuses(h, statuses),
                            ),
                          body ? h.pre.class(x("muted", "mono")).children(body) : undefined,
                          h.div
                            .class(x("listItemMeta"))
                            .children(
                              `${commit.authorName} <${commit.authorEmail}> · ${formatTimestamp(commit.authorTimestamp)}`,
                            ),
                        ),
                      h.div.class(x("inlineRow")).children(
                        Button(h, {
                          label: `Diff ${commit.oid.slice(0, 7)}`,
                          href: `${base}/commits/${encodeURIComponent(ref)}?diff=${encodeURIComponent(commit.oid)}`,
                          size: "sm",
                        }),
                        Button(h, {
                          label: "Tree",
                          href: `${base}/tree/${encodeURIComponent(commit.oid)}`,
                          size: "sm",
                          variant: "ghost",
                        }),
                      ),
                    );
                  }),
                ),
        }),
      ),
    });
  },
});
