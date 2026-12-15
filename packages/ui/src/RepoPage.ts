import { RepositorySchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { highlightCodeLine, isHighlightable } from "./DiffRenderer.js";
import { type Breadcrumb, pageShell, renderMarkdown } from "./Layout.js";
import {
  Button,
  EmptyState,
  FileTree,
  type FileTreeItem,
  PanelCard,
  PillGroup,
  SplitPane,
  x,
} from "./primitives.js";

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
  isFormaRepo: Schema.optional(Schema.Boolean),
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
  return PillGroup(
    h,
    "Branch",
    list.map((branch) => ({
      label: branch,
      href: `/${owner}/${repo}/${target}/${encodeURIComponent(branch)}${query}`,
      active: branch === currentRef,
      mono: true,
    })),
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
    const { repo, ref, subpath, branches, entries, readme, isFormaRepo, currentUser } = h.props;
    const sortedEntries = [...entries].sort((a, b) => {
      if (a.kind === "tree" && b.kind !== "tree") return -1;
      if (a.kind !== "tree" && b.kind === "tree") return 1;
      return a.name.localeCompare(b.name);
    });

    const parentPath = subpath.split("/").filter(Boolean).slice(0, -1).join("/");

    const sidebarItems: Array<FileTreeItem> = sortedEntries.map((entry) => {
      const entryPath = subpath ? `${subpath}/${entry.name}` : entry.name;
      return {
        path: entryPath,
        name: entry.name,
        kind: entry.kind === "tree" ? "dir" : "file",
        href:
          entry.kind === "tree"
            ? `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}?path=${encodeURIComponent(entryPath)}`
            : `/${repo.owner}/${repo.name}/blob/${encodeURIComponent(ref)}?path=${encodeURIComponent(entryPath)}`,
      };
    });

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        isFormaRepo: Boolean(isFormaRepo),
        activeTab: "code",
      },
      breadcrumbs: buildPathBreadcrumbs(repo.owner, repo.name, ref, subpath),
      content: h.div.children(
        h.div.class(x("pageToolbar")).children(
          renderBranchSelector(h, repo.owner, repo.name, ref, branches, "tree", subpath),
          h.div.class(x("inlineRow")).children(
            isFormaRepo
              ? Button(h, {
                  label: "Forma IDE",
                  href: `/${repo.owner}/${repo.name}/forma/ide?ref=${encodeURIComponent(ref)}`,
                  variant: "primary",
                })
              : undefined,
            isFormaRepo
              ? Button(h, {
                  label: "Forma Preview",
                  href: `/${repo.owner}/${repo.name}/forma/preview?ref=${encodeURIComponent(ref)}`,
                })
              : undefined,
            Button(h, {
              label: "Start Agent",
              href: `/${repo.owner}/${repo.name}/agents`,
              variant: isFormaRepo ? "secondary" : "primary",
            }),
            Button(h, {
              label: "Commit History",
              href: `/${repo.owner}/${repo.name}/commits/${encodeURIComponent(ref)}`,
            }),
          ),
        ),
        SplitPane(h, {
          sidebar: [
            FileTree(h, {
              title: subpath ? `${ref}:${subpath}` : `Files (${ref})`,
              items: sidebarItems,
              showFilter: true,
              filterPlaceholder: "Filter files...",
            }),
          ],
          main: [
            PanelCard(h, {
              title: subpath ? `${ref}:${subpath}` : ref,
              headerRight: h.span.class(x("muted")).children(`${sortedEntries.length} items`),
              noPadding: true,
              body:
                sortedEntries.length === 0 && !subpath
                  ? EmptyState(h, "This repository is empty.")
                  : h.table.class(x("table")).children(
                      h.thead.children(
                        h.tr.children(
                          h.th.class(x("th")).children("Name"),
                          h.th.class(x("th", "colMeta", "cellMobileHidden")).children("Mode"),
                          h.th.class(x("th", "colMeta")).children("OID"),
                        ),
                      ),
                      h.tbody.children(
                        subpath
                          ? h.tr
                              .class(x("tr"))
                              .children(
                                h.td
                                  .class(x("td"))
                                  .children(
                                    h.a
                                      .attr(
                                        "href",
                                        parentPath
                                          ? `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}?path=${encodeURIComponent(parentPath)}`
                                          : `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}`,
                                      )
                                      .children(".."),
                                  ),
                                h.td.class(x("td", "colMeta", "cellMobileHidden")).children(""),
                                h.td.class(x("td", "colMeta")).children(""),
                              )
                          : undefined,
                        ...sortedEntries.map((entry) => {
                          const entryPath = subpath ? `${subpath}/${entry.name}` : entry.name;
                          const href =
                            entry.kind === "tree"
                              ? `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}?path=${encodeURIComponent(entryPath)}`
                              : `/${repo.owner}/${repo.name}/blob/${encodeURIComponent(ref)}?path=${encodeURIComponent(entryPath)}`;
                          return h.tr
                            .class(x("tr"))
                            .children(
                              h.td
                                .class(x("td"))
                                .children(
                                  h.a
                                    .attr("href", href)
                                    .children(
                                      entry.kind === "tree" ? `${entry.name}/` : entry.name,
                                    ),
                                ),
                              h.td
                                .class(x("td", "colMeta", "mono", "muted", "cellMobileHidden"))
                                .children(entry.mode),
                              h.td
                                .class(x("td", "colMeta", "mono", "muted"))
                                .children(entry.oid.slice(0, 7)),
                            );
                        }),
                      ),
                    ),
            }),
            readme !== null
              ? PanelCard(h, {
                  title: "README.md",
                  body: renderMarkdown(h, readme),
                })
              : undefined,
          ],
        }),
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
  isFormaRepo: Schema.optional(Schema.Boolean),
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
    const {
      repo,
      ref,
      filePath,
      branches,
      content,
      isBinary,
      byteLength,
      isFormaRepo,
      currentUser,
    } = h.props;
    const lines = content.length === 0 ? [] : content.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    const parentDir = filePath.split("/").slice(0, -1).join("/");
    const highlight = isHighlightable(filePath);
    const fileName = filePath.split("/").pop() ?? filePath;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        isFormaRepo: Boolean(isFormaRepo),
        activeTab: "code",
      },
      breadcrumbs: buildPathBreadcrumbs(repo.owner, repo.name, ref, filePath),
      content: h.div.children(
        h.div.class(x("pageToolbar")).children(
          renderBranchSelector(h, repo.owner, repo.name, ref, branches, "blob", filePath),
          h.div.class(x("inlineRow")).children(
            isFormaRepo && (filePath.endsWith(".lisp") || filePath === "forma.json")
              ? Button(h, {
                  label: "Open in Forma IDE",
                  href: `/${repo.owner}/${repo.name}/forma/ide?ref=${encodeURIComponent(ref)}&file=${encodeURIComponent(filePath)}`,
                  variant: "primary",
                })
              : undefined,
            !isBinary
              ? Button(h, {
                  label: "Edit File",
                  href: `/${repo.owner}/${repo.name}/edit/${encodeURIComponent(ref)}?path=${encodeURIComponent(filePath)}`,
                })
              : undefined,
            Button(h, {
              label: "Raw",
              href: `/api/v1/repos/${repo.owner}/${repo.name}/blob/${encodeURIComponent(ref)}?path=${encodeURIComponent(filePath)}`,
            }),
          ),
        ),
        SplitPane(h, {
          sidebar: [
            FileTree(h, {
              title: parentDir || ref,
              items: [
                ...(parentDir
                  ? [
                      {
                        path: parentDir,
                        name: "..",
                        kind: "dir" as const,
                        href: `/${repo.owner}/${repo.name}/tree/${encodeURIComponent(ref)}?path=${encodeURIComponent(parentDir)}`,
                      },
                    ]
                  : []),
                {
                  path: filePath,
                  name: fileName,
                  kind: "file" as const,
                  active: true,
                  href: `/${repo.owner}/${repo.name}/blob/${encodeURIComponent(ref)}?path=${encodeURIComponent(filePath)}`,
                },
              ],
              showFilter: false,
            }),
          ],
          main: [
            PanelCard(h, {
              title: filePath,
              headerRight: h.span
                .class(x("muted", "mono"))
                .children(
                  isBinary ? `Binary · ${byteLength} B` : `${lines.length} lines · ${byteLength} B`,
                ),
              noPadding: true,
              body: isBinary
                ? h.div
                    .class(x("emptyState"))
                    .children(`Binary file (${byteLength} bytes) cannot be displayed inline.`)
                : h.div.class(x("codeScroll")).children(
                    h.table.class(x("codeTable")).children(
                      h.tbody.children(
                        ...lines.map((line, index) => {
                          const lineNumber = index + 1;
                          const anchor = `L${lineNumber}`;
                          return h.tr
                            .attr("id", anchor)
                            .children(
                              h.td
                                .class(x("codeLn"))
                                .children(
                                  h.a
                                    .class(x("codeLnLink"))
                                    .attr("href", `#${anchor}`)
                                    .children(`${lineNumber}`),
                                ),
                              h.td
                                .class(x("codeLine"))
                                .children(line ? highlightCodeLine(h, line, highlight) : " "),
                            );
                        }),
                      ),
                    ),
                  ),
            }),
          ],
        }),
      ),
    });
  },
});
