import {
  AuditLogEntrySchema,
  DeploymentSchema,
  EnvironmentSchema,
  RepositorySchema,
  SecretMetadataSchema,
} from "@effect-forge/core";
import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { formatTimestamp, pageShell } from "./Layout.js";
import {
  Badge,
  type BadgeTone,
  Button,
  type CheckRowItem,
  ChecksCard,
  EmptyState,
  Field,
  FormError,
  inputClass,
  PanelCard,
  SplitPane,
  x,
} from "./primitives.js";

const deploymentTone = (
  status: "pending_approval" | "running" | "success" | "failure" | "rolled_back",
): BadgeTone => {
  switch (status) {
    case "success":
      return "success";
    case "failure":
      return "danger";
    case "running":
      return "accent";
    case "pending_approval":
      return "warning";
    case "rolled_back":
      return "default";
  }
};

const actorTone = (actorType: "human" | "agent" | "system"): BadgeTone => {
  switch (actorType) {
    case "agent":
      return "accent";
    case "system":
      return "warning";
    case "human":
      return "default";
  }
};

export const DeploymentsPagePropsSchema = Schema.Struct({
  repo: RepositorySchema,
  environments: Schema.Array(EnvironmentSchema),
  deployments: Schema.Array(DeploymentSchema),
  secrets: Schema.Array(SecretMetadataSchema),
  auditLogs: Schema.Array(AuditLogEntrySchema),
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DeploymentsPageProps = typeof DeploymentsPagePropsSchema.Type;

export const DeploymentsPageComponent = Html.component({
  name: "DeploymentsPage",
  props: DeploymentsPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Deployments · ${$.props.repo.owner}/${$.props.repo.name} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const { repo, environments, deployments, secrets, auditLogs, currentUser, error } = h.props;
    const baseHref = `/${repo.owner}/${repo.name}`;

    const envRows: Array<CheckRowItem> = environments.map((env) => ({
      title: env.name,
      subtitle: env.requireApproval
        ? `Approval gate${env.reviewers.length > 0 ? ` (${env.reviewers.join(", ")})` : ""}`
        : "Auto-deploy enabled",
      status: env.requireApproval ? "pending" : "success",
      meta: env.requireApproval ? "gated" : "open",
    }));

    return pageShell(h, {
      currentUser: currentUser ?? null,
      repo: {
        owner: repo.owner,
        repo: repo.name,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        description: repo.description,
        activeTab: "deployments",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${repo.owner}/${repo.name}`, href: baseHref },
        { label: "Deployments" },
      ],
      content: h.div.class(x("stack")).children(
        FormError(h, error),
        SplitPane(h, {
          sidebar: [
            ChecksCard(h, {
              title: "Environments",
              summary: `${environments.length} configured`,
              checks:
                envRows.length > 0
                  ? envRows
                  : [
                      {
                        title: "No environments yet",
                        subtitle: "Create sandbox, staging, or production below",
                        status: "muted",
                      },
                    ],
            }),
            PanelCard(h, {
              title: "Configure Environment",
              body: h.form
                .attr("method", "post")
                .attr("action", `${baseHref}/environments`)
                .children(
                  Field(h, {
                    htmlFor: "env-name",
                    label: "Environment Name",
                    control: h.input
                      .class(inputClass(true))
                      .attr("id", "env-name")
                      .attr("name", "name")
                      .attr("type", "text")
                      .attr("required", "required")
                      .attr("placeholder", "production"),
                  }),
                  h.div
                    .class(x("formGroup"))
                    .children(
                      h.label
                        .class(x("inlineRow"))
                        .children(
                          h.input
                            .attr("type", "checkbox")
                            .attr("name", "requireApproval")
                            .attr("value", "on"),
                          " Require approval gate",
                        ),
                    ),
                  h.div
                    .class(x("formActions"))
                    .children(
                      Button(h, { label: "Save Environment", variant: "primary", type: "submit" }),
                    ),
                ),
            }),
            PanelCard(h, {
              title: "Encrypted Secrets",
              headerRight: Badge(h, { label: `${secrets.length}`, mono: true }),
              noPadding: true,
              body: [
                secrets.length === 0
                  ? EmptyState(h, "No encrypted secrets configured.")
                  : h.ul.class(x("list")).children(
                      ...secrets.map((sec) =>
                        h.li.class(x("listItem")).children(
                          h.div.class(x("listItemMain")).children(
                            h.div.class(x("inlineRow")).children(
                              h.strong.class(x("mono")).children(sec.name),
                              sec.environment
                                ? Badge(h, {
                                    label: sec.environment,
                                    tone: "accent",
                                    mono: true,
                                  })
                                : Badge(h, { label: "repo", mono: true }),
                            ),
                            h.div
                              .class(x("listItemMeta", "mono"))
                              .children("AES-256-GCM · value hidden"),
                          ),
                          h.form
                            .class(x("inlineForm"))
                            .attr("method", "post")
                            .attr(
                              "action",
                              `${baseHref}/secrets/${encodeURIComponent(sec.name)}/delete`,
                            )
                            .children(
                              sec.environment
                                ? h.input
                                    .attr("type", "hidden")
                                    .attr("name", "environment")
                                    .value(sec.environment)
                                : undefined,
                              Button(h, {
                                label: "Delete",
                                variant: "danger",
                                size: "sm",
                                type: "submit",
                              }),
                            ),
                        ),
                      ),
                    ),
                h.div.class(x("panelBody")).children(
                  h.form
                    .attr("method", "post")
                    .attr("action", `${baseHref}/secrets`)
                    .children(
                      Field(h, {
                        htmlFor: "secret-name",
                        label: "Secret Name",
                        control: h.input
                          .class(inputClass(true))
                          .attr("id", "secret-name")
                          .attr("name", "name")
                          .attr("type", "text")
                          .attr("required", "required")
                          .attr("placeholder", "SF_API_TOKEN"),
                      }),
                      Field(h, {
                        htmlFor: "secret-value",
                        label: "Secret Value",
                        control: h.input
                          .class(inputClass(true))
                          .attr("id", "secret-value")
                          .attr("name", "value")
                          .attr("type", "password")
                          .attr("required", "required")
                          .attr("placeholder", "••••••••"),
                      }),
                      Field(h, {
                        htmlFor: "secret-env",
                        label: "Environment (optional)",
                        control: h.input
                          .class(inputClass(true))
                          .attr("id", "secret-env")
                          .attr("name", "environment")
                          .attr("type", "text")
                          .attr("placeholder", "production"),
                      }),
                      h.div
                        .class(x("formActions"))
                        .children(
                          Button(h, { label: "Add Secret", variant: "primary", type: "submit" }),
                        ),
                    ),
                ),
              ],
            }),
          ],
          main: [
            PanelCard(h, {
              title: "Deployments",
              headerRight: Badge(h, { label: `${deployments.length}`, mono: true }),
              noPadding: true,
              body:
                deployments.length === 0
                  ? EmptyState(h, "No deployments recorded yet.")
                  : h.ul.class(x("list")).children(
                      ...deployments.map((dep) =>
                        h.li.class(x("listItem")).children(
                          h.div.class(x("listItemMain")).children(
                            h.div.class(x("inlineRow")).children(
                              Badge(h, {
                                label: dep.status,
                                tone: deploymentTone(dep.status),
                                mono: true,
                              }),
                              Badge(h, { label: dep.environment, tone: "accent", mono: true }),
                              Badge(h, { label: dep.ref, mono: true }),
                              Badge(h, { label: dep.commitOid.slice(0, 7), mono: true }),
                            ),
                            dep.summary ? h.div.children(dep.summary) : undefined,
                            h.div
                              .class(x("listItemMeta"))
                              .children(
                                `Requested by @${dep.requestedBy}${dep.approvedBy ? ` · Approved by @${dep.approvedBy}` : ""} · ${formatTimestamp(dep.createdAt)}`,
                              ),
                          ),
                          h.div.class(x("inlineRow")).children(
                            dep.status === "pending_approval"
                              ? h.form
                                  .class(x("inlineForm"))
                                  .attr("method", "post")
                                  .attr(
                                    "action",
                                    `${baseHref}/deployments/${encodeURIComponent(dep.id)}/approve`,
                                  )
                                  .children(
                                    Button(h, {
                                      label: "Approve",
                                      variant: "primary",
                                      size: "sm",
                                      type: "submit",
                                    }),
                                  )
                              : undefined,
                            dep.status === "success" || dep.status === "failure"
                              ? h.form
                                  .class(x("inlineForm"))
                                  .attr("method", "post")
                                  .attr(
                                    "action",
                                    `${baseHref}/deployments/${encodeURIComponent(dep.id)}/rollback`,
                                  )
                                  .children(
                                    Button(h, {
                                      label: "Rollback",
                                      variant: "danger",
                                      size: "sm",
                                      type: "submit",
                                    }),
                                  )
                              : undefined,
                          ),
                        ),
                      ),
                    ),
            }),
            PanelCard(h, {
              title: "Immutable Audit Log",
              headerRight: Badge(h, { label: `${auditLogs.length}`, mono: true }),
              noPadding: true,
              body:
                auditLogs.length === 0
                  ? EmptyState(h, "No audit events recorded yet.")
                  : h.table.class(x("table")).children(
                      h.thead.children(
                        h.tr.children(
                          h.th.class(x("th")).children("Timestamp"),
                          h.th.class(x("th")).children("Actor"),
                          h.th.class(x("th")).children("Action"),
                          h.th.class(x("th")).children("Target"),
                        ),
                      ),
                      h.tbody.children(
                        ...auditLogs.map((entry) =>
                          h.tr.class(x("tr")).children(
                            h.td
                              .class(x("td", "mono", "muted"))
                              .children(formatTimestamp(entry.createdAt)),
                            h.td.class(x("td")).children(
                              h.span.class(x("inlineRow")).children(
                                h.strong.children(`@${entry.actor}`),
                                Badge(h, {
                                  label: entry.actorType,
                                  tone: actorTone(entry.actorType),
                                  mono: true,
                                }),
                              ),
                            ),
                            h.td.class(x("td", "mono")).children(entry.action),
                            h.td.class(x("td", "mono", "muted")).children(entry.target),
                          ),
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
