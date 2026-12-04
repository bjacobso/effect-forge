import { RepositorySchema, UserSchema } from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { pageShell } from "./Layout.js";

export const LoginPagePropsSchema = Schema.Struct({
  users: Schema.Array(UserSchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type LoginPageProps = typeof LoginPagePropsSchema.Type;

export const LoginPageComponent = Html.component({
  name: "LoginPage",
  props: LoginPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [Head.title("Sign In · effect-forge"), HtmlHead.lang("en")],
  view: (h) => {
    const { users, currentUser, error } = h.props;

    return pageShell(h, {
      currentUser: currentUser ?? null,
      breadcrumbs: [{ label: "Explore", href: "/" }, { label: "Sign In" }],
      content: h.section.class("card").children(
        h.div.class("card-header").children("Sign In to effect-forge"),
        h.div.class("card-body").children(
          error ? h.div.class("form-error").children(error) : undefined,
          h.form
            .attr("method", "post")
            .attr("action", "/login")
            .children(
              h.div.class("form-group").children(
                h.label.class("form-label").attr("for", "username").children("Username"),
                h.input
                  .class("form-input")
                  .attr("id", "username")
                  .attr("name", "username")
                  .attr("type", "text")
                  .attr("required", "required")
                  .attr("placeholder", users[0]?.username ?? "alice"),
              ),
              h.div
                .class("form-actions")
                .children(
                  h.button.class("btn btn-primary").attr("type", "submit").children("Sign In"),
                ),
            ),
          users.length > 0
            ? h.p
                .class("muted")
                .children(`Registered users: ${users.map((u) => `@${u.username}`).join(", ")}`)
            : undefined,
        ),
      ),
    });
  },
});

export const NewRepoPagePropsSchema = Schema.Struct({
  users: Schema.Array(UserSchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type NewRepoPageProps = typeof NewRepoPagePropsSchema.Type;

export const NewRepoPageComponent = Html.component({
  name: "NewRepoPage",
  props: NewRepoPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [Head.title("New Repository · effect-forge"), HtmlHead.lang("en")],
  view: (h) => {
    const { users, currentUser, error } = h.props;
    const defaultOwner = currentUser ?? users[0]?.username ?? "";

    return pageShell(h, {
      currentUser: currentUser ?? null,
      breadcrumbs: [{ label: "Explore", href: "/" }, { label: "New Repository" }],
      content: h.section.class("card").children(
        h.div.class("card-header").children("Create a New Repository"),
        h.div.class("card-body").children(
          error ? h.div.class("form-error").children(error) : undefined,
          h.form
            .attr("method", "post")
            .attr("action", "/new")
            .children(
              h.div
                .class("form-group")
                .children(
                  h.label.class("form-label").attr("for", "owner").children("Owner"),
                  h.input
                    .class("form-input")
                    .attr("id", "owner")
                    .attr("name", "owner")
                    .attr("type", "text")
                    .attr("required", "required")
                    .value(defaultOwner),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label.class("form-label").attr("for", "name").children("Repository Name"),
                  h.input
                    .class("form-input")
                    .attr("id", "name")
                    .attr("name", "name")
                    .attr("type", "text")
                    .attr("required", "required")
                    .attr("placeholder", "my-effect-repo"),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label.class("form-label").attr("for", "description").children("Description"),
                  h.input
                    .class("form-input")
                    .attr("id", "description")
                    .attr("name", "description")
                    .attr("type", "text")
                    .attr("placeholder", "Optional repository description"),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label
                    .class("form-label")
                    .attr("for", "defaultBranch")
                    .children("Default Branch"),
                  h.input
                    .class("form-input")
                    .attr("id", "defaultBranch")
                    .attr("name", "defaultBranch")
                    .attr("type", "text")
                    .value("main"),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label.children(
                    h.input
                      .attr("type", "checkbox")
                      .attr("name", "autoInit")
                      .attr("value", "on")
                      .checked(true),
                    " Initialize repository with README.md",
                  ),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label.children(
                    h.input.attr("type", "checkbox").attr("name", "isPrivate").attr("value", "on"),
                    " Private repository",
                  ),
                ),
              h.div
                .class("form-actions")
                .children(
                  h.button
                    .class("btn btn-primary")
                    .attr("type", "submit")
                    .children("Create Repository"),
                  h.a.class("btn").attr("href", "/").children("Cancel"),
                ),
            ),
        ),
      ),
    });
  },
});

export const NewIssuePagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type NewIssuePageProps = typeof NewIssuePagePropsSchema.Type;

export const NewIssuePageComponent = Html.component({
  name: "NewIssuePage",
  props: NewIssuePagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`New Issue · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, currentUser, error } = h.props;
    const issuesHref = `/${repo.owner}/${repo.name}/issues`;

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
        { label: "Issues", href: issuesHref },
        { label: "New Issue" },
      ],
      content: h.section.class("card").children(
        h.div.class("card-header").children("Open New Issue"),
        h.div.class("card-body").children(
          error ? h.div.class("form-error").children(error) : undefined,
          h.form
            .attr("method", "post")
            .attr("action", `${issuesHref}/new`)
            .children(
              h.div
                .class("form-group")
                .children(
                  h.label.class("form-label").attr("for", "title").children("Title"),
                  h.input
                    .class("form-input")
                    .attr("id", "title")
                    .attr("name", "title")
                    .attr("type", "text")
                    .attr("required", "required")
                    .attr("placeholder", "Issue title"),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label
                    .class("form-label")
                    .attr("for", "body")
                    .children("Description (Markdown)"),
                  h.textarea
                    .class("form-textarea")
                    .attr("id", "body")
                    .attr("name", "body")
                    .attr("rows", "6")
                    .attr("placeholder", "Describe the issue..."),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label
                    .class("form-label")
                    .attr("for", "labels")
                    .children("Labels (comma-separated)"),
                  h.input
                    .class("form-input")
                    .attr("id", "labels")
                    .attr("name", "labels")
                    .attr("type", "text")
                    .attr("placeholder", "bug, docs"),
                ),
              !currentUser
                ? h.div
                    .class("form-group")
                    .children(
                      h.label.class("form-label").attr("for", "authorUsername").children("Author"),
                      h.input
                        .class("form-input")
                        .attr("id", "authorUsername")
                        .attr("name", "authorUsername")
                        .attr("type", "text")
                        .value(repo.owner),
                    )
                : undefined,
              h.div
                .class("form-actions")
                .children(
                  h.button.class("btn btn-primary").attr("type", "submit").children("Submit Issue"),
                  h.a.class("btn").attr("href", issuesHref).children("Cancel"),
                ),
            ),
        ),
      ),
    });
  },
});

export const EditFilePagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  ref: Schema.String,
  filePath: Schema.String,
  content: Schema.String,
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type EditFilePageProps = typeof EditFilePagePropsSchema.Type;

export const EditFilePageComponent = Html.component({
  name: "EditFilePage",
  props: EditFilePagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(
      `Edit ${$.props.filePath} · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`,
    ),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, ref, filePath, content, currentUser, error } = h.props;
    const encodedRef = encodeURIComponent(ref);
    const cancelHref = filePath
      ? `/${repo.owner}/${repo.name}/blob/${encodedRef}?path=${encodeURIComponent(filePath)}`
      : `/${repo.owner}/${repo.name}/tree/${encodedRef}`;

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
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: `/${repo.owner}/${repo.name}` },
        { label: `Edit ${filePath || "file"}` },
      ],
      content: h.section.class("card").children(
        h.div
          .class("card-header")
          .children(h.span.class("mono").children(`Editing ${filePath} on ${ref}`)),
        h.div.class("card-body").children(
          error ? h.div.class("form-error").children(error) : undefined,
          h.form
            .attr("method", "post")
            .attr("action", `/${repo.owner}/${repo.name}/edit/${encodedRef}`)
            .children(
              h.div
                .class("form-group")
                .children(
                  h.label.class("form-label").attr("for", "path").children("File Path"),
                  h.input
                    .class("form-input mono")
                    .attr("id", "path")
                    .attr("name", "path")
                    .attr("type", "text")
                    .attr("required", "required")
                    .value(filePath),
                ),
              h.div
                .class("form-group")
                .children(
                  h.label.class("form-label").attr("for", "content").children("Content"),
                  h.textarea
                    .class("form-textarea mono")
                    .attr("id", "content")
                    .attr("name", "content")
                    .attr("rows", "16")
                    .value(content),
                ),
              h.div.class("form-group").children(
                h.label.class("form-label").attr("for", "message").children("Commit Message"),
                h.input
                  .class("form-input")
                  .attr("id", "message")
                  .attr("name", "message")
                  .attr("type", "text")
                  .attr("required", "required")
                  .value(`Update ${filePath || "file"}`),
              ),
              h.div
                .class("form-actions")
                .children(
                  h.button
                    .class("btn btn-primary")
                    .attr("type", "submit")
                    .children("Commit Changes"),
                  h.a.class("btn").attr("href", cancelHref).children("Cancel"),
                ),
            ),
        ),
      ),
    });
  },
});
