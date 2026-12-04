import { RepositorySchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { type Breadcrumb, pageShell, renderMarkdown } from "./Layout.js";

export const TreeEntrySchema = Schema.Struct({
  mode: Schema.String,
  name: Schema.String,
  oid: Schema.String,
  kind: Schema.Literals(["blob", "tree", "commit", "symlink"]),
});
export type TreeEntryView = typeof TreeEntrySchema.Type;

export const RepoPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  ref: Schema.String,
  subpath: Schema.String,
  branches: Schema.Array(Schema.String),
  entries: Schema.Array(TreeEntrySchema),
  readme: Schema.NullOr(Schema.String),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type RepoPageProps = typeof RepoPagePropsSchema.Type;

const buildPathBreadcrumbs = (
  owner: string,
  repo: string,
  ref: string,
  subpath: string,
): Array<Breadcrumb> => {
  const crumbs: Array<Breadcrumb> = [
    { label: "Explore", href: "/" },
    { label: `${owner}/${repo}`, href: `/${owner}/${repo}` },
  ];
  const segments = subpath.split("/").filter((s) => s.length > 0);
  if (segments.length > 0) {
    crumbs.push({
      label: ref,
      href: `/${owner}/${repo}/tree/${encodeURIComponent(ref)}`,
    });
    let acc = "";
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      acc = acc ? `${acc}/${seg}` : seg;
      const isLast = i === segments.length - 1;
      crumbs.push({
        label: seg,
        href: isLast
          ? undefined
          : `/${owner}/${repo}/tree/${encodeURIComponent(ref)}?path=${encodeURIComponent(acc)}`,
      });
    }
  }
  return crumbs;
};

const renderBranchSelector = <Msg>(
  h: Html.H<Msg>,
  owner: string,
  repo: string,
  currentRef: string,
  branches: ReadonlyArray<string>,
  target: "tree" | "blob",
  path: string,
): View.Content<Msg> => {
  const list = branches.includes(currentRef) ? branches : [currentRef, ...branches];
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  return h.div.class("branch-selector").children(
    h.span.class("muted").children("Branch:"),
    ...list.map((branch) =>
      h.a
        .class(branch === currentRef ? "branch-pill active" : "branch-pill")
        .attr("href", `/${owner}/${repo}/${target}/${encodeURIComponent(branch)}${query}`)
        .children(branch),
    ),
  );
};

export const RepoPageComponent = Html.component({
  name: "RepoPage",
  props: RepoPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(
      `${$.props.repo.owner}/${$.props.repo.name}${$.props.subpath ? `/${$.props.subpath}` : ""} · effect-forge`,
    ),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, ref, subpath, branches, entries, readme, currentUser } = h.props;
    const sortedEntries = [...entries].sort((a, b) => {
      if (a.kind === "tree" && b.kind !== "tree") return -1;
      if (a.kind !== "tree" && b.kind === "tree") return 1;
      return a.name.localeCompare(b.name);
    });

    const parentPath = subpath.split("/").filter(Boolean).slice(0, -1).join("/");

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "code",
      },
      breadcrumbs: buildPathBreadcrumbs(repo.owner, repo.name, ref, subpath),
      content: h.div.children(
        h.div.class("toolbar").children(
          renderBranchSelector(h, repo.owner, repo.name, ref, branches, "tree", subpath),
          h.a
            .class("btn")
            .attr("href", `/${repo.owner}/${repo.name}/commits/${encodeURIComponent(ref)}`)
            .children("Commit History"),
        ),
        h.section.class("card").children(
          h.div
            .class("card-header")
            .children(
              h.span.class("mono").children(subpath ? `${ref}:${subpath}` : ref),
              h.span.class("muted").children(`${sortedEntries.length} items`),
            ),
          sortedEntries.length === 0 && !subpath
            ? h.div.class("empty-state").children("This repository is empty.")
            : h.table.class("table").children(
                h.thead.children(
                  h.tr.children(
                    h.th.children("Name"),
                    h.th.children("Type"),
                    h.th.children("Mode"),
                    h.th.children("OID"),
                  ),
                ),
                h.tbody.children(
                  subpath
                    ? h.tr.children(
                        h.td.children(
                          h.a
                            .attr(
                              "href",
                              parentPath
                                ? `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}?path=${encodeURIComponent(parentPath)}`
                                : `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}`,
                            )
                            .children(".."),
                        ),
                        h.td.class("muted").children("parent"),
                        h.td.class("mono muted").children(""),
                        h.td.class("mono muted").children(""),
                      )
                    : undefined,
                  ...sortedEntries.map((entry) => {
                    const entryPath = subpath ? `${subpath}/${entry.name}` : entry.name;
                    const href =
                      entry.kind === "tree"
                        ? `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}?path=${encodeURIComponent(entryPath)}`
                        : `/${repo.owner}/${repo.name}/blob/${encodeURIComponent(ref)}?path=${encodeURIComponent(entryPath)}`;
                    return h.tr.children(
                      h.td.children(
                        h.a
                          .attr("href", href)
                          .children(entry.kind === "tree" ? `${entry.name}/` : entry.name),
                      ),
                      h.td.children(
                        h.span
                          .class(entry.kind === "tree" ? "badge badge-accent" : "badge")
                          .children(entry.kind === "tree" ? "dir" : "file"),
                      ),
                      h.td.class("mono muted").children(entry.mode),
                      h.td.class("mono muted").children(entry.oid.slice(0, 7)),
                    );
                  }),
                ),
              ),
        ),
        readme !== null
          ? h.section
              .class("card")
              .children(
                h.div.class("card-header").children("README.md"),
                h.div.class("card-body").children(renderMarkdown(h, readme)),
              )
          : undefined,
      ),
    });
  },
});

export const BlobPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  ref: Schema.String,
  filePath: Schema.String,
  branches: Schema.Array(Schema.String),
  content: Schema.String,
  isBinary: Schema.Boolean,
  byteLength: Schema.Number,
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type BlobPageProps = typeof BlobPagePropsSchema.Type;

export const BlobPageComponent = Html.component({
  name: "BlobPage",
  props: BlobPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`${$.props.filePath} · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, ref, filePath, branches, content, isBinary, byteLength, currentUser } = h.props;
    const lines = content.length === 0 ? [] : content.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "code",
      },
      breadcrumbs: buildPathBreadcrumbs(repo.owner, repo.name, ref, filePath),
      content: h.div.children(
        h.div.class("toolbar").children(
          renderBranchSelector(h, repo.owner, repo.name, ref, branches, "blob", filePath),
          h.div.class("branch-selector").children(
            !isBinary
              ? h.a
                  .class("btn")
                  .attr(
                    "href",
                    `/${repo.owner}/${repo.name}/edit/${encodeURIComponent(ref)}?path=${encodeURIComponent(filePath)}`,
                  )
                  .children("Edit File")
              : undefined,
            h.a
              .class("btn")
              .attr(
                "href",
                `/api/v1/repos/${repo.owner}/${repo.name}/blob/${encodeURIComponent(ref)}?path=${encodeURIComponent(filePath)}`,
              )
              .children("Raw"),
          ),
        ),
        h.section.class("card").children(
          h.div
            .class("card-header")
            .children(
              h.span.class("mono").children(filePath),
              h.span
                .class("muted mono")
                .children(
                  isBinary ? `Binary · ${byteLength} B` : `${lines.length} lines · ${byteLength} B`,
                ),
            ),
          isBinary
            ? h.div
                .class("empty-state")
                .children(`Binary file (${byteLength} bytes) cannot be displayed inline.`)
            : h.table.class("code-table").children(
                h.tbody.children(
                  ...lines.map((line, index) => {
                    const lineNumber = index + 1;
                    const anchor = `L${lineNumber}`;
                    return h.tr
                      .attr("id", anchor)
                      .children(
                        h.td
                          .class("code-ln")
                          .children(h.a.attr("href", `#${anchor}`).children(`${lineNumber}`)),
                        h.td.class("code-line").children(line || " "),
                      );
                  }),
                ),
              ),
        ),
      ),
    });
  },
});
