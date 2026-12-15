import type { ForgeError, ForgeServiceShape, ProvisionRepoResult } from "@effect-forge/core";
import type { GitIdentity } from "@effect-forge/git";
import type { Effect } from "effect";

export type FormaTemplateId = "forma-starter" | "forma-forms";

export interface RepoTemplate {
  readonly id: FormaTemplateId;
  readonly name: string;
  readonly description: string;
  readonly language: "forma";
  readonly files: Readonly<Record<string, string>>;
}

export interface ProvisionFormaTemplateOptions {
  readonly owner: string;
  readonly name: string;
  readonly templateId: FormaTemplateId;
  readonly description?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly isPrivate?: boolean | undefined;
  readonly author?: GitIdentity | undefined;
  readonly commitMessage?: string | undefined;
  readonly extraFiles?: Readonly<Record<string, string | Uint8Array>> | undefined;
}

const FORMA_WORKFLOW_YML = `name: Forma Check
on:
  push:
    branches: [main]
  pull_request:
jobs:
  check:
    runs-on: effect-isolate
    steps:
      - name: Check & Evaluate Forma
        uses: forma/check
`;

const FORMA_STARTER_MAIN_LISP = `;; Forma Starter — typed functional programming with algebraic data types

(type Priority (Tagged Low Medium High Critical))

(define priority-weight (fn [p]
  (match p
    Low 1
    Medium 2
    High 3
    Critical 5)))

(define priority-label (fn [p]
  (match p
    Low "low"
    Medium "medium"
    High "high"
    Critical "critical")))

(define make-task (fn [id title priority]
  {:id id
   :title title
   :priority (priority-label priority)
   :weight (priority-weight priority)}))

(define tasks [
  (make-task "T-1" "Set up Forma project manifest" Medium)
  (make-task "T-2" "Verify CI workflow with forma/check" High)
  (make-task "T-3" "Model domain contracts and effects" Critical)
])

(define total-weight (fn [items]
  (reduce (fn [acc item] (+ acc (get item :weight))) 0 items)))

{:project "forma-starter"
 :task-count (count tasks)
 :total-weight (total-weight tasks)
 :tasks tasks}
`;

const FORMA_STARTER_AGENTS_MD = `# AGENTS.md — Forma Starter Repository

This repository uses [Forma](https://github.com/benjacobson/forma-lang) (\`.lisp\` source files with \`forma.json\` manifest).

## Conventions
- Entry point is declared in \`forma.json\` (\`src/main.lisp\`).
- Keep all top-level definitions well-typed; Forma infers Hindley-Milner types and Effect contracts.
- Records in a vector (\`[...]\`) must share a uniform record shape.
- CI runs \`uses: forma/check\` in \`.forge/workflows/forma.yml\` on every push and pull request.
`;

const FORMA_FORMS_LISP = `;; Forma Forms — typed interactive forms, validation rules, and Effect contracts

(error FormValidationError {:field String :reason String})

(service FormSubmissionAudit
  (: record (-> String (Effect Unit [FormValidationError]))))

(: submit-form (-> String (Effect String [FormValidationError] [FormSubmissionAudit.record])))
(define submit-form [form-id]
  (do! [_ (FormSubmissionAudit.record form-id)]
    (str "submitted:" form-id)))

(define field (fn [name label kind required placeholder options pattern min-len help-text]
  {:name name
   :label label
   :type kind
   :required required
   :placeholder placeholder
   :options options
   :pattern pattern
   :min-length min-len
   :help-text help-text}))

(define onboarding-form
  {:id "employee-onboarding"
   :title "Employee Onboarding"
   :description "Collect profile, workspace, and security acknowledgement details for new team members."
   :submit-label "Complete Onboarding"
   :fields [
     (field "full_name" "Full Legal Name" "text" true "Ada Lovelace" [] "" 2 "As shown on government ID.")
     (field "work_email" "Work Email" "email" true "ada@acme.dev" [] "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$" 5 "Must be a valid company email address.")
     (field "department" "Department" "select" true "" ["Engineering" "Design" "Product" "Operations"] "" 0 "Primary reporting organization.")
     (field "start_date" "Start Date" "date" true "" [] "" 0 "First day of onboarding.")
     (field "security_ack" "I agree to the Acme Security & Acceptable Use Policy" "checkbox" true "" [] "" 0 "Required before provisioning workspace access.")
   ]})

(define equipment-form
  {:id "equipment-request"
   :title "Workstation & Equipment Request"
   :description "Select hardware configuration and shipping notes for day-one delivery."
   :submit-label "Submit Request"
   :fields [
     (field "laptop_model" "Laptop Model" "select" true "" ["MacBook Pro 16 (M4 Max)" "MacBook Pro 14 (M4 Pro)" "Linux Workstation"] "" 0 "Standard engineering hardware tiers.")
     (field "monitor_count" "External Monitors" "number" true "1" [] "" 0 "Up to 2 external 4K displays.")
     (field "shipping_notes" "Shipping Instructions" "textarea" false "Gate code or delivery window" [] "" 0 "Optional courier instructions.")
   ]})

[onboarding-form equipment-form]
`;

const FORMA_FORMS_AGENTS_MD = `# AGENTS.md — Forma Forms Repository

This repository defines typed interactive forms and Effect submission contracts in Forma (\`src/forms.lisp\`).

## Conventions
- Entry point is declared in \`forma.json\` (\`src/forms.lisp\`).
- Form definitions evaluate to a list of typed form maps with \`:id\`, \`:title\`, \`:description\`, \`:submit-label\`, and \`:fields\`.
- Each field uses the uniform \`field\` helper so Forma's typechecker guarantees consistent field schemas across every form.
- Effectful submission contracts use \`(error ...)\`, \`(service ...)\`, and \`(: ... (Effect ...))\` declarations.
- CI validates types, effects, and form evaluation via \`uses: forma/check\` in \`.forge/workflows/forma.yml\`.
`;

export const FORMA_TEMPLATES: Readonly<Record<FormaTemplateId, RepoTemplate>> = {
  "forma-starter": {
    id: "forma-starter",
    name: "Forma Starter",
    description: "Typed Forma project with ADTs, pattern matching, and forma/check CI.",
    language: "forma",
    files: {
      "forma.json":
        JSON.stringify(
          {
            name: "forma-starter",
            version: "0.1.0",
            exports: { ".": "./src/main.lisp" },
          },
          null,
          2,
        ) + "\n",
      "src/main.lisp": FORMA_STARTER_MAIN_LISP,
      "AGENTS.md": FORMA_STARTER_AGENTS_MD,
      ".forge/workflows/forma.yml": FORMA_WORKFLOW_YML,
    },
  },
  "forma-forms": {
    id: "forma-forms",
    name: "Forma Forms",
    description:
      "Typed interactive forms, validation rules, and Effect contracts with live UI preview.",
    language: "forma",
    files: {
      "forma.json":
        JSON.stringify(
          {
            name: "forma-forms",
            version: "0.1.0",
            exports: { ".": "./src/forms.lisp" },
          },
          null,
          2,
        ) + "\n",
      "src/forms.lisp": FORMA_FORMS_LISP,
      "AGENTS.md": FORMA_FORMS_AGENTS_MD,
      ".forge/workflows/forma.yml": FORMA_WORKFLOW_YML,
    },
  },
};

export const FORMA_TEMPLATE_LIST: ReadonlyArray<RepoTemplate> = [
  FORMA_TEMPLATES["forma-starter"],
  FORMA_TEMPLATES["forma-forms"],
];

export const getFormaTemplate = (id: string): RepoTemplate | undefined =>
  id === "forma-starter" || id === "forma-forms" ? FORMA_TEMPLATES[id] : undefined;

/**
 * Returns true if the repository file list or map contains a `forma.json` manifest
 * or any `.lisp` source file.
 */
export const isFormaRepo = (
  files: Readonly<Record<string, unknown>> | ReadonlyArray<string>,
): boolean => {
  const paths = Array.isArray(files) ? files : Object.keys(files);
  for (const rawPath of paths) {
    const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (normalized === "forma.json" || normalized.toLowerCase().endsWith(".lisp")) {
      return true;
    }
  }
  return false;
};

/**
 * Provisions a new repository on the given `ForgeService` pre-populated with a built-in
 * Forma template (`forma-starter` or `forma-forms`).
 */
export const provisionFormaTemplate = (
  forge: ForgeServiceShape,
  options: ProvisionFormaTemplateOptions,
): Effect.Effect<ProvisionRepoResult, ForgeError> => {
  const template = FORMA_TEMPLATES[options.templateId];
  const files: Record<string, string | Uint8Array> = { ...template.files };

  if (typeof files["forma.json"] === "string") {
    try {
      const manifest = JSON.parse(files["forma.json"]) as Record<string, unknown>;
      manifest.name = options.name;
      files["forma.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
    } catch {
      // Keep template manifest as-is if parsing fails
    }
  }

  if (options.extraFiles) {
    for (const [path, content] of Object.entries(options.extraFiles)) {
      files[path] = content;
    }
  }

  return forge.provisionRepo({
    owner: options.owner,
    name: options.name,
    description: options.description ?? template.description,
    defaultBranch: options.defaultBranch ?? "main",
    ...(options.isPrivate !== undefined ? { isPrivate: options.isPrivate } : {}),
    files,
    ...(options.author !== undefined ? { author: options.author } : {}),
    commitMessage: options.commitMessage ?? `Initialize ${template.name} repository`,
  });
};
