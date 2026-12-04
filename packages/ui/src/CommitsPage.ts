import { RepositorySchema } from "@effect-forge/core";
import { Schema, TextDiff } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { pageShell } from "./Layout.js";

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

const commitStatusClass = (state: CommitStatusView["state"]): string => {
  switch (state) {
    case "success":
      return "status-pill status-success";
    case "failure":
    case "error":
      return "status-pill status-failure";
    case "pending":
      return "status-pill status-pending";
  }
};

export const renderCommitStatuses = <Msg>(
  h: Html.H<Msg>,
  statuses: ReadonlyArray<CommitStatusView>,
): View.Content<Msg> | undefined => {
  if (statuses.length === 0) return undefined;
  return h.span.class("status-list").children(
    ...statuses.map((st) => {
      const label = `${st.context}: ${st.state}`;
      const cls = commitStatusClass(st.state);
      return st.targetUrl
        ? h.a
            .class(cls)
            .attr("href", st.targetUrl)
            .attr("title", st.description || label)
            .children(label)
        : h.span
            .class(cls)
            .attr("title", st.description || label)
            .children(label);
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

const formatTimestamp = (unixSeconds: number): string => {
  const date = new Date(unixSeconds * 1000);
  return Number.isNaN(date.getTime())
    ? String(unixSeconds)
    : date.toISOString().slice(0, 19).replace("T", " ") + " UTC";
};

const statusBadgeClass = (status: DiffFileView["status"]): string => {
  switch (status) {
    case "added":
      return "badge badge-open";
    case "deleted":
      return "badge badge-closed";
    case "modified":
      return "badge badge-accent";
  }
};

export const renderUnifiedDiffView = <Msg>(
  h: Html.H<Msg>,
  files: ReadonlyArray<DiffFileView>,
): View.Content<Msg> => {
  if (files.length === 0) {
    return h.div
      .class("card")
      .children(h.div.class("empty-state").children("No file differences to display."));
  }

  return h.div.class("diff-list").children(
    ...files.map((file) => {
      const rawLines = file.unifiedDiff.replace(/\r\n/g, "\n").split("\n");
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
        rawLines.pop();
      }
      const visibleLines = rawLines.filter(
        (line) => !line.startsWith("--- ") && !line.startsWith("+++ "),
      );

      return h.section.class("card").children(
        h.div
          .class("card-header")
          .children(
            h.span.class("mono").children(file.path),
            h.span.class(statusBadgeClass(file.status)).children(file.status),
          ),
        visibleLines.length === 0
          ? h.div.class("empty-state").children("Binary or empty diff.")
          : h.table.class("diff-table").children(
              h.tbody.children(
                ...visibleLines.map((line) => {
                  if (line.startsWith("@@")) {
                    return h.tr
                      .class("diff-line-hunk")
                      .children(h.td.class("diff-gutter").children("@@"), h.td.children(line));
                  }
                  if (line.startsWith("+")) {
                    return h.tr
                      .class("diff-line-add")
                      .children(
                        h.td.class("diff-gutter").children("+"),
                        h.td.children(line.slice(1) || " "),
                      );
                  }
                  if (line.startsWith("-")) {
                    return h.tr
                      .class("diff-line-del")
                      .children(
                        h.td.class("diff-gutter").children("-"),
                        h.td.children(line.slice(1) || " "),
                      );
                  }
                  return h.tr.children(
                    h.td.class("diff-gutter").children(" "),
                    h.td.children(line.startsWith(" ") ? line.slice(1) || " " : line || " "),
                  );
                }),
              ),
            ),
      );
    }),
  );
};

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
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: `Commits (${ref})` },
      ],
      content: h.div.children(
        h.div.class("toolbar").children(
          h.div.class("branch-selector").children(
            h.span.class("muted").children("Branch:"),
            ...branchList.map((branch) =>
              h.a
                .class(branch === ref ? "branch-pill active" : "branch-pill")
                .attr("href", `/${repo.owner}/${repo.name}/commits/${encodeURIComponent(branch)}`)
                .children(branch),
            ),
          ),
          h.span.class("muted").children(`${commits.length} commits`),
        ),
        selectedDiffOid !== null
          ? h.div.children(
              h.div.class("toolbar").children(
                h.strong.children(`Diff for commit ${selectedDiffOid.slice(0, 7)}`),
                h.a
                  .class("btn")
                  .attr("href", `/${repo.owner}/${repo.name}/commits/${encodeURIComponent(ref)}`)
                  .children("Close Diff"),
              ),
              renderUnifiedDiffView(h, diffFiles),
            )
          : undefined,
        h.section.class("card").children(
          h.div.class("card-header").children("Commit History"),
          commits.length === 0
            ? h.div.class("empty-state").children("No commits on this ref yet.")
            : h.ul.class("list").children(
                ...commits.map((commit) => {
                  const [subject = "(no message)", ...rest] = commit.message.trim().split("\n");
                  const body = rest.join("\n").trim();
                  const statuses = commit.statuses ?? [];
                  return h.li.class("list-item").children(
                    h.div.children(
                      h.div.children(
                        h.strong.children(subject),
                        statuses.length > 0 ? " " : undefined,
                        renderCommitStatuses(h, statuses),
                      ),
                      body ? h.pre.class("muted mono").children(body) : undefined,
                      h.div
                        .class("muted")
                        .children(
                          `${commit.authorName} <${commit.authorEmail}> · ${formatTimestamp(commit.authorTimestamp)}`,
                        ),
                    ),
                    h.div.class("branch-selector").children(
                      h.a
                        .class("branch-pill")
                        .attr(
                          "href",
                          `/${repo.owner}/${repo.name}/commits/${encodeURIComponent(ref)}?diff=${encodeURIComponent(commit.oid)}`,
                        )
                        .children(`Diff ${commit.oid.slice(0, 7)}`),
                      h.a
                        .class("branch-pill")
                        .attr(
                          "href",
                          `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(commit.oid)}`,
                        )
                        .children("Tree"),
                    ),
                  );
                }),
              ),
        ),
      ),
    });
  },
});
