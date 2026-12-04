import { RepositorySchema, UserSchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { pageShell } from "./Layout.js";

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
      content: h.div
        .class("grid-2")
        .children(
          h.section
            .class("card")
            .children(
              h.div
                .class("card-header")
                .children(
                  h.span.children("Repositories"),
                  h.span.class("badge").children(`${repositories.length}`),
                ),
              repositories.length === 0
                ? h.div.class("empty-state").children("No repositories yet.")
                : h.ul
                    .class("list")
                    .children(
                      ...repositories.map((repo) =>
                        h.li
                          .class("list-item")
                          .children(
                            h.div.children(
                              h.div.children(
                                h.a
                                  .attr("href", `/${repo.owner}/${repo.name}`)
                                  .children(`${repo.owner} / ${repo.name}`),
                                " ",
                                h.span
                                  .class("badge")
                                  .children(repo.isPrivate ? "Private" : "Public"),
                                " ",
                                h.span
                                  .class("badge badge-accent mono")
                                  .children(repo.defaultBranch),
                              ),
                              repo.description
                                ? h.div.class("muted").children(repo.description)
                                : undefined,
                            ),
                            h.div
                              .class("nav-links")
                              .children(
                                h.a
                                  .attr(
                                    "href",
                                    `/${repo.owner}/${repo.name}/commits/${encodeURIComponent(repo.defaultBranch)}`,
                                  )
                                  .children("Commits"),
                                h.a
                                  .attr("href", `/${repo.owner}/${repo.name}/issues`)
                                  .children("Issues"),
                                h.a
                                  .attr("href", `/${repo.owner}/${repo.name}/pulls`)
                                  .children("PRs"),
                              ),
                          ),
                      ),
                    ),
            ),
          h.section
            .class("card")
            .children(
              h.div
                .class("card-header")
                .children(
                  h.span.children("Users"),
                  h.span.class("badge").children(`${users.length}`),
                ),
              users.length === 0
                ? h.div.class("empty-state").children("No users registered yet.")
                : h.ul
                    .class("list")
                    .children(
                      ...users.map((user) =>
                        h.li
                          .class("list-item")
                          .children(
                            h.div.children(
                              h.div.children(
                                h.strong.children(user.displayName || user.username),
                                " ",
                                h.span.class("muted mono").children(`@${user.username}`),
                                user.isAdmin ? " " : undefined,
                                user.isAdmin
                                  ? h.span.class("badge badge-warn").children("Admin")
                                  : undefined,
                              ),
                              h.div.class("muted").children(user.email),
                            ),
                          ),
                      ),
                    ),
            ),
        ),
    });
  },
});
