import { RepositorySchema, UserSchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { pageShell } from "./Layout.js";
import { Badge, EmptyState, LetterBadge, PanelCard, x } from "./primitives.js";

export const HomePagePropsSchema = Schema.Struct({
  users: Schema.Array(UserSchema),
  repositories: Schema.Array(RepositorySchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type HomePageProps = typeof HomePagePropsSchema.Type;

export const HomePageComponent = Html.component({
  name: "HomePage",
  props: HomePagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title("Explore · effect-forge"),
    HtmlHead.lang("en"),
    HtmlHead.meta({
      name: "description",
      content: "effect-forge Git hosting and collaboration platform",
    }),
  ],
  view: (h) => {
    const { users, repositories, currentUser } = h.props;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      breadcrumbs: [{ label: "Explore" }],
      content: h.div.class(x("gridMainSide")).children(
        PanelCard(h, {
          title: "Repositories",
          headerRight: Badge(h, { label: `${repositories.length}` }),
          noPadding: true,
          body:
            repositories.length === 0
              ? EmptyState(h, "No repositories yet.")
              : h.ul.class(x("list")).children(
                  ...repositories.map((repo) => {
                    const base = `/${repo.owner}/${repo.name}`;
                    return h.li.class(x("listItem")).children(
                      h.div
                        .class(x("listItemMain"))
                        .children(
                          h.div
                            .class(x("inlineRow"))
                            .children(
                              LetterBadge(h, repo.name[0] ?? "R"),
                              h.a
                                .class(x("quietLink"))
                                .attr("href", base)
                                .children(`${repo.owner} / ${repo.name}`),
                              Badge(h, { label: repo.isPrivate ? "Private" : "Public" }),
                              Badge(h, { label: repo.defaultBranch, tone: "accent", mono: true }),
                            ),
                          repo.description
                            ? h.div.class(x("listItemMeta")).children(repo.description)
                            : undefined,
                        ),
                      h.div.class(x("rowLinks")).children(
                        h.a
                          .class(x("rowLink"))
                          .attr("href", `${base}/commits/${encodeURIComponent(repo.defaultBranch)}`)
                          .children("Commits"),
                        h.a.class(x("rowLink")).attr("href", `${base}/issues`).children("Issues"),
                        h.a.class(x("rowLink")).attr("href", `${base}/pulls`).children("PRs"),
                        h.a.class(x("rowLink")).attr("href", `${base}/actions`).children("Actions"),
                      ),
                    );
                  }),
                ),
        }),
        PanelCard(h, {
          title: "Users",
          headerRight: Badge(h, { label: `${users.length}` }),
          noPadding: true,
          body:
            users.length === 0
              ? EmptyState(h, "No users registered yet.")
              : h.ul
                  .class(x("list"))
                  .children(
                    ...users.map((user) =>
                      h.li
                        .class(x("listItem"))
                        .children(
                          h.div
                            .class(x("listItemMain"))
                            .children(
                              h.div
                                .class(x("inlineRow"))
                                .children(
                                  LetterBadge(h, user.username[0] ?? "U"),
                                  h.strong.children(user.displayName || user.username),
                                  h.span.class(x("muted", "mono")).children(`@${user.username}`),
                                  user.isAdmin
                                    ? Badge(h, { label: "Admin", tone: "warning" })
                                    : undefined,
                                ),
                              h.div.class(x("listItemMeta", "mono")).children(user.email),
                            ),
                        ),
                    ),
                  ),
        }),
      ),
    });
  },
});
