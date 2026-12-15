import { type ForgeError, ForgeService, type ForgeServiceShape } from "@effect-forge/core";
import {
  Badge,
  Button,
  EmptyState,
  ErrorPageComponent,
  pageShell,
  PanelCard,
  PillGroup,
  readSessionUsername,
  renderPage,
  resolveSessionSecret,
  runeTokens,
  shortRef,
  STYLEX_CSS,
  THEME_BOOT_SCRIPT,
  THEME_TOGGLE_SCRIPT,
  x,
} from "@effect-forge/ui";
import { Clock, Effect, Schema } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead, HtmlServer } from "effect/ui/html";
import {
  checkFormaSource,
  diffFormaProjects,
  evaluateFormaProject,
  type FormaContract,
  type FormaDiagnostic,
  type FormaEvalResult,
  type FormaFormDefinition,
  type FormaFormField,
  type FormaSemanticDiff,
} from "./Engine.js";

const textDecoder = new TextDecoder("utf-8", { fatal: false });

const queryParam = (req: HttpServerRequest.HttpServerRequest, key: string): string | undefined => {
  const url = new URL(req.url, "http://localhost");
  return url.searchParams.get(key) ?? undefined;
};

const readFormBody = (
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Record<string, string>> =>
  req.text.pipe(
    Effect.map((raw) => {
      const result: Record<string, string> = {};
      const params = new URLSearchParams(raw);
      for (const [k, v] of params.entries()) {
        result[k] = v;
      }
      return result;
    }),
    Effect.catch(() => Effect.succeed({} as Record<string, string>)),
  );

const htmlResponse = (html: string, status = 200): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(html, { status, contentType: "text/html; charset=utf-8" });

const redirectResponse = (location: string): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 303,
    headers: { location },
  });

const isBinaryBytes = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const isFormaEditableFile = (filePath: string): boolean => {
  const lower = filePath.toLowerCase();
  return lower === "forma.json" || lower.endsWith(".lisp");
};

const collectRepoTextFiles = (
  forge: ForgeServiceShape,
  owner: string,
  repo: string,
  ref: string,
  prefix = "",
): Effect.Effect<Record<string, string>, ForgeError> =>
  Effect.gen(function* () {
    const entries = yield* forge.listTree(owner, repo, ref, prefix || undefined);
    const files: Record<string, string> = {};
    for (const entry of entries) {
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "tree") {
        const sub = yield* collectRepoTextFiles(forge, owner, repo, ref, fullPath);
        Object.assign(files, sub);
      } else if (entry.kind === "blob") {
        const data = yield* forge.readFile(owner, repo, ref, fullPath);
        if (!isBinaryBytes(data)) {
          files[fullPath] = textDecoder.decode(data);
        }
      }
    }
    return files;
  });

const safeCollectRepoTextFiles = (
  forge: ForgeServiceShape,
  owner: string,
  repo: string,
  ref: string,
): Effect.Effect<Record<string, string>> =>
  collectRepoTextFiles(forge, owner, repo, ref).pipe(
    Effect.catch(() => Effect.succeed({} as Record<string, string>)),
  );

const errorStatus = (err: ForgeError): { readonly status: number; readonly title: string } => {
  switch (err._tag) {
    case "ForgeNotFoundError":
    case "GitObjectNotFoundError":
    case "GitRefNotFoundError":
      return { status: 404, title: "Not Found" };
    case "ForgeConflictError":
    case "GitRefConflictError":
      return { status: 409, title: "Conflict" };
    case "ForgeUnauthorizedError":
      return { status: 401, title: "Unauthorized" };
    case "ForgeForbiddenError":
      return { status: 403, title: "Forbidden" };
    case "ForgeValidationError":
    case "GitProtocolError":
      return { status: 400, title: "Bad Request" };
    default:
      return { status: 500, title: "Internal Server Error" };
  }
};

const handleFormaUi = <R>(
  eff: Effect.Effect<HttpServerResponse.HttpServerResponse, ForgeError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  Effect.catch(eff, (err) => {
    const { status, title } = errorStatus(err);
    const message = "message" in err && typeof err.message === "string" ? err.message : err._tag;
    return renderPage(ErrorPageComponent, {
      status,
      title,
      message,
    }).pipe(Effect.map((html) => htmlResponse(html, status)));
  });

const safeJsonForScript = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

const FORMA_UI_CSS = `
.ef-forma-ide {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 14px;
  align-items: start;
}
@media (max-width: 980px) {
  .ef-forma-ide {
    grid-template-columns: minmax(0, 1fr);
  }
}
.ef-forma-filebar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 12px;
  border-bottom: 1px solid ${runeTokens.border};
  background: ${runeTokens.card};
}
.ef-forma-file-btn {
  appearance: none;
  border: 1px solid ${runeTokens.border};
  background: ${runeTokens.panel};
  color: ${runeTokens.textMuted};
  font-family: ${runeTokens.fontMono};
  font-size: ${runeTokens.textSm};
  padding: 4px 10px;
  border-radius: ${runeTokens.radiusSm};
  cursor: pointer;
}
.ef-forma-file-btn:hover {
  color: ${runeTokens.text};
  background: ${runeTokens.hover};
}
.ef-forma-file-btn[data-active="true"] {
  background: ${runeTokens.accentSubtle};
  color: ${runeTokens.accent};
  border-color: ${runeTokens.accent};
  font-weight: 600;
}
.ef-forma-editor {
  width: 100%;
  min-height: 460px;
  resize: vertical;
  border: 0;
  outline: none;
  padding: 14px 16px;
  background: ${runeTokens.codeBg};
  color: ${runeTokens.text};
  font-family: ${runeTokens.fontMono};
  font-size: ${runeTokens.textMono};
  line-height: 1.6;
  tab-size: 2;
  box-sizing: border-box;
  display: block;
}
.ef-forma-editor-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 12px;
  border-top: 1px solid ${runeTokens.border};
  background: ${runeTokens.card};
}
.ef-forma-commit-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  border-top: 1px solid ${runeTokens.border};
  background: ${runeTokens.panel};
}
.ef-forma-commit-input {
  flex: 1 1 180px;
  min-width: 140px;
  padding: 6px 10px;
  border-radius: ${runeTokens.radiusSm};
  border: 1px solid ${runeTokens.borderStrong};
  background: ${runeTokens.codeBg};
  color: ${runeTokens.text};
  font-size: ${runeTokens.textSm};
}
.ef-forma-commit-branch {
  width: 140px;
  padding: 6px 10px;
  border-radius: ${runeTokens.radiusSm};
  border: 1px solid ${runeTokens.borderStrong};
  background: ${runeTokens.codeBg};
  color: ${runeTokens.text};
  font-family: ${runeTokens.fontMono};
  font-size: ${runeTokens.textSm};
}
.ef-forma-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 12px;
  border-bottom: 1px solid ${runeTokens.border};
  background: ${runeTokens.card};
}
.ef-forma-tab {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: ${runeTokens.radiusSm};
  border: 1px solid transparent;
  background: transparent;
  color: ${runeTokens.textMuted};
  font-size: ${runeTokens.textSm};
  font-weight: 500;
  cursor: pointer;
}
.ef-forma-tab:hover {
  color: ${runeTokens.text};
  background: ${runeTokens.hover};
}
.ef-forma-tab[data-active="true"] {
  background: ${runeTokens.elevated};
  color: ${runeTokens.text};
  border-color: ${runeTokens.borderStrong};
}
.ef-forma-tabpanel[hidden] {
  display: none;
}
.ef-forma-tabpanel {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 460px;
}
.ef-forma-pre {
  margin: 0;
  padding: 12px 14px;
  border-radius: ${runeTokens.radiusSm};
  border: 1px solid ${runeTokens.border};
  background: ${runeTokens.codeBg};
  color: ${runeTokens.text};
  font-family: ${runeTokens.fontMono};
  font-size: ${runeTokens.textSm};
  line-height: 1.55;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.ef-forma-diag {
  border: 1px solid ${runeTokens.border};
  border-left: 3px solid ${runeTokens.rose};
  border-radius: ${runeTokens.radiusSm};
  background: ${runeTokens.roseSubtle};
  padding: 8px 12px;
  font-size: ${runeTokens.textSm};
  cursor: pointer;
}
.ef-forma-diag[data-severity="warning"] {
  border-left-color: ${runeTokens.amber};
  background: ${runeTokens.amberSubtle};
}
.ef-forma-diag[data-severity="info"] {
  border-left-color: ${runeTokens.accent};
  background: ${runeTokens.accentSubtle};
}
.ef-forma-diag-loc {
  font-family: ${runeTokens.fontMono};
  font-size: ${runeTokens.textXs};
  color: ${runeTokens.textMuted};
  margin-bottom: 3px;
}
.ef-forma-form-card {
  border: 1px solid ${runeTokens.border};
  border-radius: ${runeTokens.radiusMd};
  background: ${runeTokens.panel};
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ef-forma-form-title {
  margin: 0;
  font-size: ${runeTokens.textMd};
  font-weight: 600;
  color: ${runeTokens.text};
}
.ef-forma-form-desc {
  margin: 2px 0 0;
  font-size: ${runeTokens.textSm};
  color: ${runeTokens.textMuted};
}
.ef-forma-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ef-forma-field-label {
  font-size: ${runeTokens.textSm};
  font-weight: 500;
  color: ${runeTokens.text};
}
.ef-forma-field-req {
  color: ${runeTokens.rose};
  margin-left: 3px;
}
.ef-forma-field-input,
.ef-forma-field-select,
.ef-forma-field-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: ${runeTokens.radiusSm};
  border: 1px solid ${runeTokens.borderStrong};
  background: ${runeTokens.codeBg};
  color: ${runeTokens.text};
  font-size: ${runeTokens.textBase};
  font-family: ${runeTokens.fontSans};
}
.ef-forma-field-help {
  font-size: ${runeTokens.textXs};
  color: ${runeTokens.textMuted};
}
.ef-forma-field-error {
  font-size: ${runeTokens.textXs};
  color: ${runeTokens.rose};
  font-weight: 500;
}
.ef-forma-form-result {
  margin-top: 4px;
  padding: 10px 12px;
  border-radius: ${runeTokens.radiusSm};
  border: 1px solid ${runeTokens.emerald};
  background: ${runeTokens.emeraldSubtle};
  font-family: ${runeTokens.fontMono};
  font-size: ${runeTokens.textXs};
  color: ${runeTokens.text};
  white-space: pre-wrap;
}
.ef-forma-diff-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-radius: ${runeTokens.radiusSm};
  border: 1px solid ${runeTokens.border};
  font-size: ${runeTokens.textSm};
}
.ef-forma-diff-item[data-change="added"] {
  background: ${runeTokens.diffAddBg};
  border-left: 3px solid ${runeTokens.diffAddBar};
}
.ef-forma-diff-item[data-change="removed"] {
  background: ${runeTokens.diffDelBg};
  border-left: 3px solid ${runeTokens.diffDelBar};
}
.ef-forma-diff-item[data-change="modified"] {
  background: ${runeTokens.amberSubtle};
  border-left: 3px solid ${runeTokens.amber};
}
.ef-forma-embed-body {
  margin: 0;
  padding: 14px;
  background: ${runeTokens.canvas};
  color: ${runeTokens.text};
  font-family: ${runeTokens.fontSans};
}
`;

const contractKindTone = (kind: FormaContract["kind"]) => {
  switch (kind) {
    case "effect":
      return "violet" as const;
    case "service":
      return "accent" as const;
    case "error":
      return "danger" as const;
    case "type":
      return "warning" as const;
    default:
      return "default" as const;
  }
};

const renderDiagnosticList = <Msg>(
  h: Html.H<Msg>,
  diagnostics: ReadonlyArray<FormaDiagnostic>,
): View.Content<Msg> => {
  if (diagnostics.length === 0) {
    return h.div
      .class(x("muted"))
      .children("No diagnostics — typecheck and evaluation succeeded cleanly.");
  }
  return h.div.class(x("stack")).children(
    ...diagnostics.map((d) =>
      h.div
        .class("ef-forma-diag")
        .attr("data-severity", d.severity)
        .attr("data-diag-file", d.file)
        .attr("data-diag-line", String(d.line))
        .attr("data-diag-col", String(d.col))
        .children(
          h.div
            .class("ef-forma-diag-loc")
            .children(
              `${d.file}:${d.line}:${d.col} · ${d.severity.toUpperCase()} [${d.code}]${d.phase ? ` (${d.phase})` : ""}`,
            ),
          h.div.children(d.message),
        ),
    ),
  );
};

const renderContractsTable = <Msg>(
  h: Html.H<Msg>,
  contracts: ReadonlyArray<FormaContract>,
): View.Content<Msg> => {
  if (contracts.length === 0) {
    return EmptyState(h, "No top-level contracts or inferred types found.");
  }
  return h.table
    .class(x("table"))
    .children(
      h.thead.children(
        h.tr.children(
          h.th.class(x("th")).children("Name"),
          h.th.class(x("th")).children("Kind"),
          h.th.class(x("th")).children("Type / Signature"),
          h.th.class(x("th")).children("Effects & Errors"),
        ),
      ),
      h.tbody.children(
        ...contracts.map((c) =>
          h.tr
            .class(x("tr"))
            .children(
              h.td.class(x("td", "mono")).children(c.name),
              h.td
                .class(x("td"))
                .children(Badge(h, { label: c.kind, tone: contractKindTone(c.kind), mono: true })),
              h.td.class(x("td", "mono")).children(c.type),
              h.td
                .class(x("td"))
                .children(
                  h.div
                    .class(x("inlineRow"))
                    .children(
                      ...(c.effects ?? []).map((ef) =>
                        Badge(h, { label: `eff:${ef}`, tone: "violet", mono: true }),
                      ),
                      ...(c.errors ?? []).map((er) =>
                        Badge(h, { label: `err:${er}`, tone: "danger", mono: true }),
                      ),
                      (c.effects?.length ?? 0) === 0 && (c.errors?.length ?? 0) === 0
                        ? h.span.class(x("muted")).children("pure")
                        : undefined,
                    ),
                ),
            ),
        ),
      ),
    );
};

const renderFormFieldControl = <Msg>(
  h: Html.H<Msg>,
  formId: string,
  field: FormaFormField,
): View.Content<Msg> => {
  const inputId = `forma-field-${formId}-${field.name}`;
  const kind = field.type.toLowerCase();

  if (kind === "checkbox" || kind === "boolean") {
    return h.label.class(x("formCheckbox")).children(
      h.input
        .attr("id", inputId)
        .attr("name", field.name)
        .attr("type", "checkbox")
        .attr("data-required", field.required ? "true" : "false")
        .checked(field.defaultValue === true),
      h.span.children(field.label),
      field.required ? h.span.class("ef-forma-field-req").children("*") : undefined,
    );
  }

  if (kind === "select" || (field.options && field.options.length > 0)) {
    return h.select
      .class("ef-forma-field-select")
      .attr("id", inputId)
      .attr("name", field.name)
      .attr("data-required", field.required ? "true" : "false")
      .children(
        h.option.attr("value", "").children(field.placeholder || `Select ${field.label}...`),
        ...(field.options ?? []).map((opt) =>
          h.option
            .attr("value", opt)
            .attr("selected", field.defaultValue === opt ? "selected" : undefined)
            .children(opt),
        ),
      );
  }

  if (kind === "textarea") {
    return h.textarea
      .class("ef-forma-field-textarea")
      .attr("id", inputId)
      .attr("name", field.name)
      .attr("rows", "3")
      .attr("placeholder", field.placeholder ?? "")
      .attr("data-required", field.required ? "true" : "false")
      .attr(
        "data-min-length",
        field.validation?.minLength !== undefined ? String(field.validation.minLength) : undefined,
      )
      .attr(
        "data-max-length",
        field.validation?.maxLength !== undefined ? String(field.validation.maxLength) : undefined,
      )
      .value(field.defaultValue !== undefined ? String(field.defaultValue) : "");
  }

  const htmlType =
    kind === "email" || kind === "number" || kind === "date" || kind === "url" || kind === "tel"
      ? kind
      : "text";

  return h.input
    .class("ef-forma-field-input")
    .attr("id", inputId)
    .attr("name", field.name)
    .attr("type", htmlType)
    .attr("placeholder", field.placeholder ?? "")
    .attr("data-required", field.required ? "true" : "false")
    .attr(
      "data-pattern",
      field.validation?.pattern !== undefined ? field.validation.pattern : undefined,
    )
    .attr(
      "data-min-length",
      field.validation?.minLength !== undefined ? String(field.validation.minLength) : undefined,
    )
    .attr(
      "data-max-length",
      field.validation?.maxLength !== undefined ? String(field.validation.maxLength) : undefined,
    )
    .attr(
      "data-min",
      field.validation?.min !== undefined ? String(field.validation.min) : undefined,
    )
    .attr(
      "data-max",
      field.validation?.max !== undefined ? String(field.validation.max) : undefined,
    )
    .value(field.defaultValue !== undefined ? String(field.defaultValue) : "");
};

const renderInteractiveForms = <Msg>(
  h: Html.H<Msg>,
  forms: ReadonlyArray<FormaFormDefinition>,
): View.Content<Msg> => {
  if (forms.length === 0) {
    return EmptyState(
      h,
      "No interactive forms elaborated from this Forma program. Return a form map or list of form maps with :title and :fields to preview them here.",
    );
  }
  return h.div.class(x("stack")).children(
    ...forms.map((formDef) =>
      h.form
        .class("ef-forma-form-card")
        .attr("data-forma-preview-form", formDef.id)
        .attr("novalidate", "novalidate")
        .children(
          h.div.children(
            h.div.class(x("inlineRow")).children(
              h.h3.class("ef-forma-form-title").children(formDef.title),
              Badge(h, { label: formDef.id, mono: true }),
              Badge(h, {
                label: `${formDef.fields.length} field${formDef.fields.length === 1 ? "" : "s"}`,
                tone: "accent",
                mono: true,
              }),
            ),
            formDef.description
              ? h.p.class("ef-forma-form-desc").children(formDef.description)
              : undefined,
          ),
          ...formDef.fields.map((field) => {
            const isCheckbox =
              field.type.toLowerCase() === "checkbox" || field.type.toLowerCase() === "boolean";
            return h.div.class("ef-forma-field").children(
              !isCheckbox
                ? h.label
                    .class("ef-forma-field-label")
                    .attr("for", `forma-field-${formDef.id}-${field.name}`)
                    .children(
                      field.label,
                      field.required ? h.span.class("ef-forma-field-req").children("*") : undefined,
                    )
                : undefined,
              renderFormFieldControl(h, formDef.id, field),
              field.helpText
                ? h.div.class("ef-forma-field-help").children(field.helpText)
                : undefined,
              h.div
                .class("ef-forma-field-error")
                .attr("data-field-error", field.name)
                .attr("hidden", "hidden")
                .children(""),
            );
          }),
          h.div.class(x("inlineRow")).children(
            Button(h, {
              label: formDef.submitLabel || "Submit Preview",
              type: "submit",
              variant: "primary",
              size: "sm",
            }),
            h.button.class(x("button", "buttonSm")).attr("type", "reset").children("Reset"),
          ),
          h.div
            .class("ef-forma-form-result")
            .attr("data-forma-form-result", formDef.id)
            .attr("hidden", "hidden")
            .children(""),
        ),
    ),
  );
};

const renderSemanticDiffSection = <Msg>(
  h: Html.H<Msg>,
  diff: FormaSemanticDiff,
  baseRef: string,
  headRef: string,
): View.Content<Msg> => {
  const hasChanges =
    diff.addedContracts.length > 0 ||
    diff.removedContracts.length > 0 ||
    diff.changedContracts.length > 0 ||
    diff.addedForms.length > 0 ||
    diff.removedForms.length > 0 ||
    diff.fieldChanges.length > 0;

  return PanelCard(h, {
    title: `Semantic Diff (${shortRef(baseRef)} → ${shortRef(headRef)})`,
    headerRight: Badge(h, {
      label: diff.summary,
      tone: hasChanges ? "accent" : "default",
      mono: true,
    }),
    body: !hasChanges
      ? h.div.class(x("muted")).children("No semantic contract or form schema changes detected.")
      : h.div.class(x("stack")).children(
          ...diff.addedContracts.map((c) =>
            h.div
              .class("ef-forma-diff-item")
              .attr("data-change", "added")
              .children(
                h.span.class(x("mono")).children(`+ ${c.kind} ${c.name}`),
                h.span.class(x("mono", "muted")).children(c.type),
              ),
          ),
          ...diff.removedContracts.map((c) =>
            h.div
              .class("ef-forma-diff-item")
              .attr("data-change", "removed")
              .children(
                h.span.class(x("mono")).children(`- ${c.kind} ${c.name}`),
                h.span.class(x("mono", "muted")).children(c.type),
              ),
          ),
          ...diff.changedContracts.map((ch) =>
            h.div
              .class("ef-forma-diff-item")
              .attr("data-change", "modified")
              .children(
                h.span.class(x("mono")).children(`~ ${ch.kind} ${ch.name}`),
                h.span
                  .class(x("mono", "muted"))
                  .children(`${ch.before ?? "?"} → ${ch.after ?? "?"}`),
              ),
          ),
          ...diff.addedForms.map((f) =>
            h.div
              .class("ef-forma-diff-item")
              .attr("data-change", "added")
              .children(
                h.span.class(x("strong")).children(`+ Form: ${f.title}`),
                Badge(h, { label: `${f.fields.length} fields`, tone: "success", mono: true }),
              ),
          ),
          ...diff.removedForms.map((f) =>
            h.div
              .class("ef-forma-diff-item")
              .attr("data-change", "removed")
              .children(
                h.span.class(x("strong")).children(`- Form: ${f.title}`),
                Badge(h, { label: `${f.fields.length} fields`, tone: "danger", mono: true }),
              ),
          ),
          ...diff.fieldChanges.map((fc) =>
            h.div
              .class("ef-forma-diff-item")
              .attr("data-change", fc.change)
              .children(
                h.span
                  .class(x("mono"))
                  .children(
                    `${fc.change === "added" ? "+" : fc.change === "removed" ? "-" : "~"} ${fc.formTitle} · ${fc.fieldName}`,
                  ),
                h.span
                  .class(x("mono", "muted"))
                  .children(
                    fc.change === "added"
                      ? `${fc.after?.type ?? "text"}${fc.after?.required ? " (required)" : ""}`
                      : fc.change === "removed"
                        ? `${fc.before?.type ?? "text"}`
                        : `${fc.before?.type ?? "?"} → ${fc.after?.type ?? "?"}`,
                  ),
              ),
          ),
        ),
  });
};

const FORM_PREVIEW_CLIENT_SCRIPT = `
(function(){
  function validateForm(form) {
    var values = {};
    var valid = true;
    var controls = form.querySelectorAll("input, select, textarea");
    for (var i = 0; i < controls.length; i++) {
      var el = controls[i];
      var name = el.getAttribute("name");
      if (!name) continue;
      var errEl = form.querySelector('[data-field-error="' + name.replace(/"/g, '\\"') + '"]');
      var errMsg = "";
      var isCheckbox = el.type === "checkbox";
      var val = isCheckbox ? !!el.checked : String(el.value || "");
      var trimmed = isCheckbox ? "" : val.trim();
      var required = el.getAttribute("data-required") === "true";
      if (required && ((isCheckbox && !val) || (!isCheckbox && trimmed.length === 0))) {
        errMsg = "This field is required.";
      }
      if (!errMsg && !isCheckbox && trimmed.length > 0) {
        var minLen = el.getAttribute("data-min-length");
        if (minLen && Number(minLen) > 0 && trimmed.length < Number(minLen)) {
          errMsg = "Must be at least " + minLen + " characters.";
        }
        var maxLen = el.getAttribute("data-max-length");
        if (!errMsg && maxLen && Number(maxLen) > 0 && trimmed.length > Number(maxLen)) {
          errMsg = "Must be at most " + maxLen + " characters.";
        }
        var pattern = el.getAttribute("data-pattern");
        if (!errMsg && pattern) {
          try {
            if (!new RegExp(pattern).test(trimmed)) {
              errMsg = "Value does not match required format.";
            }
          } catch (_) {}
        }
        if (!errMsg && el.type === "email" && !/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(trimmed)) {
          errMsg = "Enter a valid email address.";
        }
        if (!errMsg && el.type === "number") {
          var num = Number(trimmed);
          var min = el.getAttribute("data-min");
          var max = el.getAttribute("data-max");
          if (Number.isNaN(num)) errMsg = "Enter a valid number.";
          else if (min !== null && min !== "" && num < Number(min)) errMsg = "Must be >= " + min + ".";
          else if (max !== null && max !== "" && num > Number(max)) errMsg = "Must be <= " + max + ".";
        }
      }
      if (errEl) {
        if (errMsg) {
          errEl.textContent = errMsg;
          errEl.removeAttribute("hidden");
        } else {
          errEl.textContent = "";
          errEl.setAttribute("hidden", "hidden");
        }
      }
      if (errMsg) valid = false;
      values[name] = el.type === "number" && trimmed !== "" ? Number(trimmed) : val;
    }
    var resultEl = form.querySelector("[data-forma-form-result]");
    if (resultEl) {
      if (valid) {
        resultEl.textContent = "Valid submission preview:\\n" + JSON.stringify(values, null, 2);
        resultEl.removeAttribute("hidden");
      } else {
        resultEl.setAttribute("hidden", "hidden");
      }
    }
    return valid;
  }

  function bindPreviewForms(root) {
    var forms = (root || document).querySelectorAll("form[data-forma-preview-form]");
    for (var i = 0; i < forms.length; i++) {
      (function(form) {
        if (form.dataset.formaBound === "1") return;
        form.dataset.formaBound = "1";
        form.addEventListener("submit", function(ev) {
          ev.preventDefault();
          validateForm(form);
        });
        form.addEventListener("reset", function() {
          var errs = form.querySelectorAll("[data-field-error]");
          for (var j = 0; j < errs.length; j++) {
            errs[j].textContent = "";
            errs[j].setAttribute("hidden", "hidden");
          }
          var res = form.querySelector("[data-forma-form-result]");
          if (res) res.setAttribute("hidden", "hidden");
        });
      })(forms[i]);
    }
  }

  window.__bindFormaPreviewForms = bindPreviewForms;
  bindPreviewForms(document);
})();
`;

const makeIdeClientScript = (config: {
  readonly evalUrl: string;
  readonly ref: string;
  readonly activeFile: string;
  readonly files: Readonly<Record<string, string>>;
}): string => `
(function(){
  var state = {
    evalUrl: ${safeJsonForScript(config.evalUrl)},
    ref: ${safeJsonForScript(config.ref)},
    activeFile: ${safeJsonForScript(config.activeFile)},
    files: ${safeJsonForScript(config.files)}
  };

  var editor = document.getElementById("forma-editor");
  var runBtn = document.getElementById("forma-run-btn");
  var statusEl = document.getElementById("forma-status-badge");
  var cursorEl = document.getElementById("forma-cursor-pos");
  var commitFileInput = document.getElementById("forma-commit-file");
  var commitContentInput = document.getElementById("forma-commit-content");
  var commitMsgInput = document.getElementById("forma-commit-message");
  var commitForm = document.getElementById("forma-commit-form");

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function updateCursor() {
    if (!editor || !cursorEl) return;
    var pos = editor.selectionStart || 0;
    var before = editor.value.slice(0, pos);
    var lines = before.split("\\n");
    cursorEl.textContent = state.activeFile + " · Ln " + lines.length + ", Col " + (lines[lines.length - 1].length + 1);
  }

  function switchFile(filePath) {
    if (editor) {
      state.files[state.activeFile] = editor.value;
    }
    state.activeFile = filePath;
    if (editor) {
      editor.value = state.files[filePath] || "";
    }
    if (commitFileInput) commitFileInput.value = filePath;
    if (commitMsgInput) commitMsgInput.value = "Update " + filePath;
    var buttons = document.querySelectorAll("[data-forma-file]");
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute("data-active", buttons[i].getAttribute("data-forma-file") === filePath ? "true" : "false");
    }
    updateCursor();
  }

  function switchTab(tabName) {
    var tabs = document.querySelectorAll("[data-forma-tab]");
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].setAttribute("data-active", tabs[i].getAttribute("data-forma-tab") === tabName ? "true" : "false");
    }
    var panels = document.querySelectorAll("[data-forma-panel]");
    for (var j = 0; j < panels.length; j++) {
      if (panels[j].getAttribute("data-forma-panel") === tabName) {
        panels[j].removeAttribute("hidden");
      } else {
        panels[j].setAttribute("hidden", "hidden");
      }
    }
  }

  function renderFormsHtml(forms) {
    if (!forms || forms.length === 0) {
      return '<div style="padding:16px;opacity:0.75;">No interactive forms elaborated from this Forma program.</div>';
    }
    return forms.map(function(f) {
      var fieldsHtml = (f.fields || []).map(function(field) {
        var id = "forma-field-" + escapeHtml(f.id) + "-" + escapeHtml(field.name);
        var kind = String(field.type || "text").toLowerCase();
        var reqMark = field.required ? '<span class="ef-forma-field-req">*</span>' : '';
        var control = "";
        if (kind === "checkbox" || kind === "boolean") {
          control = '<label style="display:flex;align-items:center;gap:8px;font-size:13px;"><input id="' + id + '" name="' + escapeHtml(field.name) + '" type="checkbox" data-required="' + (field.required ? "true" : "false") + '"' + (field.defaultValue === true ? " checked" : "") + '><span>' + escapeHtml(field.label) + '</span>' + reqMark + '</label>';
        } else if (kind === "select" || (field.options && field.options.length > 0)) {
          var opts = '<option value="">' + escapeHtml(field.placeholder || ("Select " + field.label + "...")) + '</option>' +
            (field.options || []).map(function(o) {
              return '<option value="' + escapeHtml(o) + '"' + (field.defaultValue === o ? " selected" : "") + '>' + escapeHtml(o) + '</option>';
            }).join("");
          control = '<select class="ef-forma-field-select" id="' + id + '" name="' + escapeHtml(field.name) + '" data-required="' + (field.required ? "true" : "false") + '">' + opts + '</select>';
        } else if (kind === "textarea") {
          control = '<textarea class="ef-forma-field-textarea" id="' + id + '" name="' + escapeHtml(field.name) + '" rows="3" placeholder="' + escapeHtml(field.placeholder || "") + '" data-required="' + (field.required ? "true" : "false") + '">' + escapeHtml(field.defaultValue != null ? field.defaultValue : "") + '</textarea>';
        } else {
          var t = (kind === "email" || kind === "number" || kind === "date" || kind === "url" || kind === "tel") ? kind : "text";
          var v = field.validation || {};
          control = '<input class="ef-forma-field-input" id="' + id + '" name="' + escapeHtml(field.name) + '" type="' + t + '" placeholder="' + escapeHtml(field.placeholder || "") + '" data-required="' + (field.required ? "true" : "false") + '"' +
            (v.pattern ? ' data-pattern="' + escapeHtml(v.pattern) + '"' : "") +
            (v.minLength != null ? ' data-min-length="' + escapeHtml(v.minLength) + '"' : "") +
            (v.maxLength != null ? ' data-max-length="' + escapeHtml(v.maxLength) + '"' : "") +
            (v.min != null ? ' data-min="' + escapeHtml(v.min) + '"' : "") +
            (v.max != null ? ' data-max="' + escapeHtml(v.max) + '"' : "") +
            ' value="' + escapeHtml(field.defaultValue != null ? field.defaultValue : "") + '">';
        }
        return '<div class="ef-forma-field">' +
          ((kind === "checkbox" || kind === "boolean") ? "" : '<label class="ef-forma-field-label" for="' + id + '">' + escapeHtml(field.label) + reqMark + '</label>') +
          control +
          (field.helpText ? '<div class="ef-forma-field-help">' + escapeHtml(field.helpText) + '</div>' : '') +
          '<div class="ef-forma-field-error" data-field-error="' + escapeHtml(field.name) + '" hidden></div>' +
        '</div>';
      }).join("");
      return '<form class="ef-forma-form-card" data-forma-preview-form="' + escapeHtml(f.id) + '" novalidate>' +
        '<div><h3 class="ef-forma-form-title">' + escapeHtml(f.title) + '</h3>' +
        (f.description ? '<p class="ef-forma-form-desc">' + escapeHtml(f.description) + '</p>' : '') +
        '</div>' + fieldsHtml +
        '<div style="display:flex;gap:8px;align-items:center;"><button type="submit" style="padding:6px 12px;border-radius:6px;cursor:pointer;font-weight:600;">' + escapeHtml(f.submitLabel || "Submit Preview") + '</button><button type="reset" style="padding:6px 12px;border-radius:6px;cursor:pointer;">Reset</button></div>' +
        '<div class="ef-forma-form-result" data-forma-form-result="' + escapeHtml(f.id) + '" hidden></div>' +
      '</form>';
    }).join("");
  }

  function renderEvalResult(res) {
    if (statusEl) {
      statusEl.textContent = res.ok
        ? "OK · " + (res.durationMs || 0) + "ms"
        : (res.diagnostics ? res.diagnostics.length : 1) + " diagnostic(s)";
    }
    var outPanel = document.getElementById("forma-panel-output");
    if (outPanel) {
      var diagsHtml = (res.diagnostics && res.diagnostics.length > 0)
        ? res.diagnostics.map(function(d) {
            return '<div class="ef-forma-diag" data-severity="' + escapeHtml(d.severity) + '" data-diag-file="' + escapeHtml(d.file) + '" data-diag-line="' + escapeHtml(d.line) + '"><div class="ef-forma-diag-loc">' + escapeHtml(d.file) + ':' + escapeHtml(d.line) + ':' + escapeHtml(d.col) + ' · ' + escapeHtml(String(d.severity || "error").toUpperCase()) + ' [' + escapeHtml(d.code) + ']</div><div>' + escapeHtml(d.message) + '</div></div>';
          }).join("")
        : '<div style="opacity:0.75;font-size:12.5px;">No diagnostics — typecheck and evaluation succeeded cleanly.</div>';
      var valueHtml = res.output !== undefined
        ? '<div><div style="font-size:12px;opacity:0.75;margin-bottom:4px;">Evaluated Output' + (res.inferredType ? ' · ' + escapeHtml(res.inferredType) : '') + '</div><pre class="ef-forma-pre">' + escapeHtml(res.output) + '</pre></div>'
        : '';
      outPanel.innerHTML = diagsHtml + valueHtml;
    }
    var contractsPanel = document.getElementById("forma-panel-contracts");
    if (contractsPanel) {
      var list = res.contracts || [];
      if (list.length === 0) {
        contractsPanel.innerHTML = '<div style="opacity:0.75;">No top-level contracts found.</div>';
      } else {
        contractsPanel.innerHTML = '<pre class="ef-forma-pre">' + escapeHtml(
          list.map(function(c) {
            var meta = [];
            if (c.effects && c.effects.length) meta.push("effects: " + c.effects.join(", "));
            if (c.errors && c.errors.length) meta.push("errors: " + c.errors.join(", "));
            return "[" + c.kind + "] " + c.name + " : " + c.type + (meta.length ? " (" + meta.join("; ") + ")" : "");
          }).join("\\n")
        ) + '</pre>';
      }
    }
    var expandedPanel = document.getElementById("forma-panel-expanded");
    if (expandedPanel) {
      var parts = [];
      if (res.elaborated) parts.push(res.elaborated);
      else if (res.expanded && res.expanded.length > 0) {
        res.expanded.forEach(function(ex) {
          parts.push(";; " + ex.file + " (" + ex.formCount + " forms)\\n" + (ex.forms || []).join("\\n"));
        });
      }
      expandedPanel.innerHTML = '<pre class="ef-forma-pre">' + escapeHtml(parts.join("\\n\\n") || "No expanded IR available.") + '</pre>';
    }
    var previewPanel = document.getElementById("forma-panel-preview");
    if (previewPanel) {
      previewPanel.innerHTML = renderFormsHtml(res.forms || []);
      if (typeof window.__bindFormaPreviewForms === "function") {
        window.__bindFormaPreviewForms(previewPanel);
      }
    }
  }

  function runEval() {
    if (editor) state.files[state.activeFile] = editor.value;
    if (statusEl) statusEl.textContent = "Checking...";
    fetch(state.evalUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ref: state.ref,
        file: state.activeFile,
        files: state.files
      })
    })
      .then(function(r) { return r.json(); })
      .then(function(data) { renderEvalResult(data); })
      .catch(function(err) {
        if (statusEl) statusEl.textContent = "Eval failed";
        var outPanel = document.getElementById("forma-panel-output");
        if (outPanel) {
          outPanel.innerHTML = '<div class="ef-forma-diag">' + escapeHtml(err && err.message ? err.message : String(err)) + '</div>';
        }
      });
  }

  var fileBtns = document.querySelectorAll("[data-forma-file]");
  for (var i = 0; i < fileBtns.length; i++) {
    fileBtns[i].addEventListener("click", function() {
      switchFile(this.getAttribute("data-forma-file"));
    });
  }

  var tabBtns = document.querySelectorAll("[data-forma-tab]");
  for (var j = 0; j < tabBtns.length; j++) {
    tabBtns[j].addEventListener("click", function() {
      switchTab(this.getAttribute("data-forma-tab"));
    });
  }

  if (runBtn) {
    runBtn.addEventListener("click", runEval);
  }

  if (editor) {
    editor.addEventListener("input", function() {
      state.files[state.activeFile] = editor.value;
      updateCursor();
    });
    editor.addEventListener("keyup", updateCursor);
    editor.addEventListener("click", updateCursor);
    editor.addEventListener("keydown", function(ev) {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        runEval();
      } else if (ev.key === "Tab") {
        ev.preventDefault();
        var start = editor.selectionStart;
        var end = editor.selectionEnd;
        editor.value = editor.value.slice(0, start) + "  " + editor.value.slice(end);
        editor.selectionStart = editor.selectionEnd = start + 2;
        state.files[state.activeFile] = editor.value;
      }
    });
    updateCursor();
  }

  if (commitForm) {
    commitForm.addEventListener("submit", function() {
      if (editor && commitContentInput) {
        commitContentInput.value = editor.value;
      }
      if (commitFileInput) {
        commitFileInput.value = state.activeFile;
      }
    });
  }
})();
`;

const FormaIdePagePropsSchema = Schema.Struct({
  owner: Schema.String,
  repoName: Schema.String,
  defaultBranch: Schema.String,
  isPrivate: Schema.Boolean,
  description: Schema.String,
  ref: Schema.String,
  branches: Schema.Array(Schema.String),
  editableFiles: Schema.Array(Schema.String),
  activeFile: Schema.String,
  activeContent: Schema.String,
  filesJson: Schema.String,
  evalResultJson: Schema.String,
  committed: Schema.Boolean,
  currentUser: Schema.NullOr(Schema.String),
});

const FormaIdePageComponent = Html.component({
  name: "FormaIdePage",
  props: FormaIdePagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Forma IDE · ${$.props.owner}/${$.props.repoName} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const {
      owner,
      repoName,
      defaultBranch,
      isPrivate,
      description,
      ref,
      branches,
      editableFiles,
      activeFile,
      activeContent,
      filesJson,
      evalResultJson,
      committed,
      currentUser,
    } = h.props;

    const evalResult = JSON.parse(evalResultJson) as FormaEvalResult;
    const filesMap = JSON.parse(filesJson) as Record<string, string>;
    const baseHref = `/${owner}/${repoName}`;
    const evalUrl = `${baseHref}/forma/eval`;
    const branchList = branches.includes(ref) ? branches : [ref, ...branches];

    return pageShell(h, {
      currentUser,
      repo: {
        owner,
        repo: repoName,
        defaultBranch,
        isPrivate,
        description,
        isFormaRepo: true,
        activeTab: "forma-ide",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${owner}/${repoName}`, href: baseHref },
        { label: "Forma IDE" },
      ],
      content: h.div.class(x("stack")).children(
        h.el("style", FORMA_UI_CSS),
        committed
          ? PanelCard(h, {
              body: h.div
                .class(x("inlineRow"))
                .children(
                  Badge(h, { label: "Committed", tone: "success" }),
                  h.span.children(`Saved ${activeFile} to branch ${ref}.`),
                ),
            })
          : undefined,
        h.div.class(x("pageToolbar")).children(
          PillGroup(
            h,
            "Branch",
            branchList.map((b) => ({
              label: b,
              href: `${baseHref}/forma/ide?ref=${encodeURIComponent(b)}&file=${encodeURIComponent(activeFile)}`,
              active: b === ref,
              mono: true,
            })),
          ),
          h.div.class(x("inlineRow")).children(
            Badge(h, {
              id: "forma-status-badge",
              label: evalResult.ok
                ? `OK · ${evalResult.durationMs}ms`
                : `${evalResult.diagnostics.length} diagnostic(s)`,
              tone: evalResult.ok ? "success" : "danger",
              mono: true,
            }),
            h.button
              .class(x("button", "buttonPrimary", "buttonSm"))
              .attr("id", "forma-run-btn")
              .attr("type", "button")
              .children("Run & Check"),
            Button(h, {
              label: "Forma Preview",
              href: `${baseHref}/forma/preview?ref=${encodeURIComponent(ref)}`,
              size: "sm",
            }),
          ),
        ),
        h.div.class("ef-forma-ide").children(
          // Left: File Switcher + Code Editor + Commit to Branch
          PanelCard(h, {
            title: "Forma Editor",
            headerRight: h.span
              .class(x("muted", "mono"))
              .attr("id", "forma-cursor-pos")
              .children(`${activeFile} · Ln 1, Col 1`),
            noPadding: true,
            body: h.div.children(
              h.div
                .class("ef-forma-filebar")
                .attr("role", "tablist")
                .children(
                  ...editableFiles.map((f) =>
                    h.button
                      .class("ef-forma-file-btn")
                      .attr("type", "button")
                      .attr("data-forma-file", f)
                      .attr("data-active", f === activeFile ? "true" : "false")
                      .children(f),
                  ),
                ),
              h.textarea
                .class("ef-forma-editor")
                .attr("id", "forma-editor")
                .attr("spellcheck", "false")
                .attr("aria-label", "Forma source code editor")
                .value(activeContent),
              h.form
                .class("ef-forma-commit-bar")
                .attr("id", "forma-commit-form")
                .attr("method", "post")
                .attr("action", `${baseHref}/forma/commit`)
                .children(
                  h.input
                    .attr("type", "hidden")
                    .attr("id", "forma-commit-file")
                    .attr("name", "file")
                    .value(activeFile),
                  h.input
                    .attr("type", "hidden")
                    .attr("id", "forma-commit-content")
                    .attr("name", "content")
                    .value(activeContent),
                  h.input
                    .class("ef-forma-commit-branch")
                    .attr("name", "branch")
                    .attr("type", "text")
                    .attr("aria-label", "Target branch")
                    .value(ref),
                  h.input
                    .class("ef-forma-commit-input")
                    .attr("id", "forma-commit-message")
                    .attr("name", "message")
                    .attr("type", "text")
                    .attr("placeholder", "Commit message...")
                    .value(`Update ${activeFile}`),
                  Button(h, {
                    label: "Commit to Branch",
                    type: "submit",
                    size: "sm",
                  }),
                ),
              h.div
                .class("ef-forma-editor-footer")
                .children(
                  h.span.class(x("muted")).children("Tip: Press Ctrl/⌘+Enter to Run & Check"),
                  h.span.class(x("muted", "mono")).children(`Entry: ${evalResult.entryFile}`),
                ),
            ),
          }),

          // Right: Tabbed Live Output / Contracts / IR / Live Preview
          PanelCard(h, {
            title: "Inspector & Live Preview",
            headerRight: h.span
              .class(x("muted", "mono"))
              .children(
                `${evalResult.contracts.length} contract${evalResult.contracts.length === 1 ? "" : "s"} · ${evalResult.forms.length} form${evalResult.forms.length === 1 ? "" : "s"}`,
              ),
            noPadding: true,
            body: h.div.children(
              h.div
                .class("ef-forma-tabs")
                .attr("role", "tablist")
                .children(
                  h.button
                    .class("ef-forma-tab")
                    .attr("type", "button")
                    .attr("data-forma-tab", "output")
                    .attr("data-active", "true")
                    .children("Output & Diagnostics"),
                  h.button
                    .class("ef-forma-tab")
                    .attr("type", "button")
                    .attr("data-forma-tab", "contracts")
                    .attr("data-active", "false")
                    .children("Types & Effects"),
                  h.button
                    .class("ef-forma-tab")
                    .attr("type", "button")
                    .attr("data-forma-tab", "expanded")
                    .attr("data-active", "false")
                    .children("IR / Expanded"),
                  h.button
                    .class("ef-forma-tab")
                    .attr("type", "button")
                    .attr("data-forma-tab", "preview")
                    .attr("data-active", "false")
                    .children(
                      "Live Preview",
                      evalResult.forms.length > 0
                        ? Badge(h, {
                            label: String(evalResult.forms.length),
                            tone: "accent",
                            mono: true,
                          })
                        : undefined,
                    ),
                ),
              h.div
                .class("ef-forma-tabpanel")
                .attr("id", "forma-panel-output")
                .attr("data-forma-panel", "output")
                .children(
                  renderDiagnosticList(h, evalResult.diagnostics),
                  evalResult.output !== undefined
                    ? h.div.children(
                        h.div
                          .class(x("muted"))
                          .children(
                            `Evaluated Output${evalResult.inferredType ? ` · ${evalResult.inferredType}` : ""}`,
                          ),
                        h.pre.class("ef-forma-pre").children(evalResult.output),
                      )
                    : undefined,
                ),
              h.div
                .class("ef-forma-tabpanel")
                .attr("id", "forma-panel-contracts")
                .attr("data-forma-panel", "contracts")
                .attr("hidden", "hidden")
                .children(renderContractsTable(h, evalResult.contracts)),
              h.div
                .class("ef-forma-tabpanel")
                .attr("id", "forma-panel-expanded")
                .attr("data-forma-panel", "expanded")
                .attr("hidden", "hidden")
                .children(
                  h.pre
                    .class("ef-forma-pre")
                    .children(
                      evalResult.elaborated ||
                        evalResult.expanded
                          .map(
                            (ex) => `;; ${ex.file} (${ex.formCount} forms)\n${ex.forms.join("\n")}`,
                          )
                          .join("\n\n") ||
                        "No expanded IR available.",
                    ),
                ),
              h.div
                .class("ef-forma-tabpanel")
                .attr("id", "forma-panel-preview")
                .attr("data-forma-panel", "preview")
                .attr("hidden", "hidden")
                .children(renderInteractiveForms(h, evalResult.forms)),
            ),
          }),
        ),
        h.el("script", FORM_PREVIEW_CLIENT_SCRIPT),
        h.el(
          "script",
          makeIdeClientScript({
            evalUrl,
            ref,
            activeFile,
            files: filesMap,
          }),
        ),
      ),
    });
  },
});

const FormaPreviewPagePropsSchema = Schema.Struct({
  owner: Schema.String,
  repoName: Schema.String,
  defaultBranch: Schema.String,
  isPrivate: Schema.Boolean,
  description: Schema.String,
  ref: Schema.String,
  baseRef: Schema.NullOr(Schema.String),
  branches: Schema.Array(Schema.String),
  evalResultJson: Schema.String,
  semanticDiffJson: Schema.NullOr(Schema.String),
  embed: Schema.Boolean,
  currentUser: Schema.NullOr(Schema.String),
});

const renderPreviewContent = <Msg>(
  h: Html.H<Msg>,
  props: typeof FormaPreviewPagePropsSchema.Type,
): View.Content<Msg> => {
  const evalResult = JSON.parse(props.evalResultJson) as FormaEvalResult;
  const semanticDiff = props.semanticDiffJson
    ? (JSON.parse(props.semanticDiffJson) as FormaSemanticDiff)
    : null;
  const baseHref = `/${props.owner}/${props.repoName}`;
  const branchList = props.branches.includes(props.ref)
    ? props.branches
    : [props.ref, ...props.branches];

  return h.div.class(x("stack")).children(
    h.el("style", FORMA_UI_CSS),
    !props.embed
      ? h.div.class(x("pageToolbar")).children(
          PillGroup(
            h,
            "Ref",
            branchList.map((b) => ({
              label: b,
              href: `${baseHref}/forma/preview?ref=${encodeURIComponent(b)}${props.baseRef ? `&base=${encodeURIComponent(props.baseRef)}` : ""}`,
              active: b === props.ref,
              mono: true,
            })),
          ),
          h.div.class(x("inlineRow")).children(
            Badge(h, {
              label: evalResult.ok
                ? `Forma OK · ${evalResult.durationMs}ms`
                : `${evalResult.diagnostics.length} diagnostic(s)`,
              tone: evalResult.ok ? "success" : "danger",
              mono: true,
            }),
            Button(h, {
              label: "Open in Forma IDE",
              href: `${baseHref}/forma/ide?ref=${encodeURIComponent(props.ref)}`,
              variant: "primary",
              size: "sm",
            }),
          ),
        )
      : undefined,
    semanticDiff && props.baseRef
      ? renderSemanticDiffSection(h, semanticDiff, props.baseRef, props.ref)
      : undefined,
    evalResult.diagnostics.length > 0
      ? PanelCard(h, {
          title: "Diagnostics",
          body: renderDiagnosticList(h, evalResult.diagnostics),
        })
      : undefined,
    PanelCard(h, {
      title: "Live Form Previews",
      headerRight: Badge(h, {
        label: `${evalResult.forms.length} form${evalResult.forms.length === 1 ? "" : "s"}`,
        tone: evalResult.forms.length > 0 ? "accent" : "default",
        mono: true,
      }),
      body: renderInteractiveForms(h, evalResult.forms),
    }),
    PanelCard(h, {
      title: "Contracts & Effects",
      headerRight: h.span
        .class(x("muted", "mono"))
        .children(
          `${evalResult.contracts.length} contract${evalResult.contracts.length === 1 ? "" : "s"}`,
        ),
      noPadding: true,
      body: renderContractsTable(h, evalResult.contracts),
    }),
    h.el("script", FORM_PREVIEW_CLIENT_SCRIPT),
  );
};

const FormaPreviewPageComponent = Html.component({
  name: "FormaPreviewPage",
  props: FormaPreviewPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Forma Preview · ${$.props.owner}/${$.props.repoName} · effect-forge`),
    HtmlHead.lang("en"),
  ],
  view: (h) => {
    const props = h.props;
    const baseHref = `/${props.owner}/${props.repoName}`;
    return pageShell(h, {
      currentUser: props.currentUser,
      repo: {
        owner: props.owner,
        repo: props.repoName,
        defaultBranch: props.defaultBranch,
        isPrivate: props.isPrivate,
        description: props.description,
        isFormaRepo: true,
        activeTab: "forma-preview",
      },
      breadcrumbs: [
        { label: "Explore", href: "/" },
        { label: `${props.owner}/${props.repoName}`, href: baseHref },
        { label: "Forma Preview" },
      ],
      content: renderPreviewContent(h, props),
    });
  },
});

const FormaEmbedPreviewPageComponent = Html.component({
  name: "FormaEmbedPreviewPage",
  props: FormaPreviewPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ($) => [
    Head.title(`Forma Preview · ${$.props.owner}/${$.props.repoName}`),
    HtmlHead.lang("en"),
  ],
  view: (h) => h.div.class("ef-forma-embed-body").children(renderPreviewContent(h, h.props)),
});

const renderEmbedDocument = (rendered: HtmlServer.Rendered<unknown>): string => {
  const htmlAttrs = rendered.htmlAttributes ? ` ${rendered.htmlAttributes}` : "";
  return `<!doctype html>
<html${htmlAttrs}>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <script>${THEME_BOOT_SCRIPT}</script>
    ${rendered.head}
    <style>${STYLEX_CSS}</style>
  </head>
  <body style="margin:0;">${rendered.html}<script>${THEME_TOGGLE_SCRIPT}</script></body>
</html>`;
};

export const makeFormaUiRoutes = () =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const forge = yield* ForgeService;
      const sessionSecret = yield* resolveSessionSecret;

      // GET /:owner/:repo/forma/ide
      yield* router.add("GET", "/:owner/:repo/forma/ide", (req) =>
        handleFormaUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);
            const ref = queryParam(req, "ref") ?? repo.defaultBranch;
            const requestedFile = queryParam(req, "file");
            const committed = queryParam(req, "committed") === "1";

            const rawBranches = yield* forge.listBranches(owner, repoName);
            const branches = rawBranches.map((b) => shortRef(b.name));
            const allFiles = yield* safeCollectRepoTextFiles(forge, owner, repoName, ref);

            const editableFiles = Object.keys(allFiles)
              .filter(isFormaEditableFile)
              .sort((a, b) => {
                if (a === "forma.json") return 1;
                if (b === "forma.json") return -1;
                return a.localeCompare(b);
              });

            const evalResult = yield* Effect.promise(() => evaluateFormaProject(allFiles));
            const activeFile =
              (requestedFile && requestedFile in allFiles ? requestedFile : undefined) ??
              (evalResult.entryFile in allFiles ? evalResult.entryFile : undefined) ??
              editableFiles[0] ??
              "src/main.lisp";

            const filesForClient: Record<string, string> = {};
            for (const f of editableFiles) {
              filesForClient[f] = allFiles[f] ?? "";
            }
            if (!(activeFile in filesForClient)) {
              filesForClient[activeFile] = allFiles[activeFile] ?? "";
            }

            const html = yield* renderPage(FormaIdePageComponent, {
              owner: repo.owner,
              repoName: repo.name,
              defaultBranch: repo.defaultBranch,
              isPrivate: repo.isPrivate,
              description: repo.description,
              ref,
              branches,
              editableFiles: editableFiles.length > 0 ? editableFiles : Object.keys(filesForClient),
              activeFile,
              activeContent: filesForClient[activeFile] ?? "",
              filesJson: JSON.stringify(filesForClient),
              evalResultJson: JSON.stringify(evalResult),
              committed,
              currentUser,
            });
            return htmlResponse(html);
          }),
        ),
      );

      // POST /:owner/:repo/forma/eval
      yield* router.add("POST", "/:owner/:repo/forma/eval", (req) =>
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const owner = params.owner ?? "";
          const repoName = params.repo ?? "";

          const rawBody = yield* req.text.pipe(Effect.catch(() => Effect.succeed("")));
          let body: {
            readonly files?: Record<string, string> | undefined;
            readonly file?: string | undefined;
            readonly source?: string | undefined;
            readonly ref?: string | undefined;
            readonly entryFile?: string | undefined;
          } = {};

          if (rawBody.trim().length > 0) {
            try {
              const parsed = JSON.parse(rawBody);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                body = parsed as typeof body;
              }
            } catch {
              return HttpServerResponse.jsonUnsafe(
                { error: "Invalid JSON request body." },
                { status: 400 },
              );
            }
          }

          const repoResult = yield* forge.getRepo(owner, repoName).pipe(Effect.result);
          if (repoResult._tag === "Failure") {
            return HttpServerResponse.jsonUnsafe(
              { error: `Repository "${owner}/${repoName}" not found.` },
              { status: 404 },
            );
          }

          const repo = repoResult.success;
          const ref = body.ref ?? repo.defaultBranch;
          const repoFiles = yield* safeCollectRepoTextFiles(forge, owner, repoName, ref);

          let result: FormaEvalResult;
          if (typeof body.source === "string" && !body.files) {
            const targetFile = body.file ?? body.entryFile;
            if (Object.keys(repoFiles).length === 0) {
              result = yield* Effect.promise(() =>
                checkFormaSource(body.source!, targetFile ? { file: targetFile } : undefined),
              );
            } else {
              const merged = { ...repoFiles };
              const fileKey =
                targetFile ??
                (yield* Effect.promise(() => evaluateFormaProject(repoFiles))).entryFile;
              merged[fileKey] = body.source;
              result = yield* Effect.promise(() =>
                evaluateFormaProject(merged, { entryFile: body.entryFile ?? fileKey }),
              );
            }
          } else {
            const merged: Record<string, string> = {
              ...repoFiles,
              ...body.files,
            };
            if (typeof body.source === "string" && body.file) {
              merged[body.file] = body.source;
            }
            result = yield* Effect.promise(() =>
              evaluateFormaProject(
                merged,
                body.entryFile ? { entryFile: body.entryFile } : undefined,
              ),
            );
          }

          return HttpServerResponse.jsonUnsafe(result, { status: 200 });
        }),
      );

      // POST /:owner/:repo/forma/commit
      yield* router.add("POST", "/:owner/:repo/forma/commit", (req) =>
        handleFormaUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);

            const form = yield* readFormBody(req);
            const file = (form.file ?? "").trim();
            const content = form.content ?? "";
            const branch = (form.branch ?? repo.defaultBranch).trim() || repo.defaultBranch;
            const message = (form.message ?? `Update ${file || "forma file"}`).trim();

            if (file.length > 0) {
              const authorName = currentUser ?? owner;
              const nowMs = yield* Clock.currentTimeMillis;
              yield* forge.commitFiles(owner, repoName, {
                branch,
                files: { [file]: content },
                author: {
                  name: authorName,
                  email: `${authorName}@effect-forge.local`,
                  timestamp: Math.floor(nowMs / 1000),
                  timezone: "+0000",
                },
                message: message.endsWith("\n") ? message : `${message}\n`,
              });
            }

            return redirectResponse(
              `/${owner}/${repoName}/forma/ide?ref=${encodeURIComponent(branch)}&file=${encodeURIComponent(file)}&committed=1`,
            );
          }),
        ),
      );

      // GET /:owner/:repo/forma/preview
      yield* router.add("GET", "/:owner/:repo/forma/preview", (req) =>
        handleFormaUi(
          Effect.gen(function* () {
            const params = yield* HttpRouter.params;
            const currentUser = yield* readSessionUsername(req, sessionSecret);
            const owner = params.owner ?? "";
            const repoName = params.repo ?? "";
            const repo = yield* forge.getRepo(owner, repoName);
            const ref = queryParam(req, "ref") ?? repo.defaultBranch;
            const baseRef = queryParam(req, "base") ?? null;
            const embed = queryParam(req, "embed") === "1";

            const rawBranches = yield* forge.listBranches(owner, repoName);
            const branches = rawBranches.map((b) => shortRef(b.name));

            const headFiles = yield* safeCollectRepoTextFiles(forge, owner, repoName, ref);
            const evalResult = yield* Effect.promise(() => evaluateFormaProject(headFiles));

            let semanticDiff: FormaSemanticDiff | null = null;
            if (baseRef) {
              const baseFiles = yield* safeCollectRepoTextFiles(forge, owner, repoName, baseRef);
              semanticDiff = yield* Effect.promise(() => diffFormaProjects(baseFiles, headFiles));
            }

            const props = {
              owner: repo.owner,
              repoName: repo.name,
              defaultBranch: repo.defaultBranch,
              isPrivate: repo.isPrivate,
              description: repo.description,
              ref,
              baseRef,
              branches,
              evalResultJson: JSON.stringify(evalResult),
              semanticDiffJson: semanticDiff ? JSON.stringify(semanticDiff) : null,
              embed,
              currentUser,
            };

            const html = embed
              ? yield* HtmlServer.renderToHtml(
                  FormaEmbedPreviewPageComponent,
                  Effect.succeed(props),
                ).pipe(Effect.map(renderEmbedDocument))
              : yield* renderPage(FormaPreviewPageComponent, props);

            return htmlResponse(html);
          }),
        ),
      );
    }),
  );

export const FormaUiRoutesLive = makeFormaUiRoutes();
