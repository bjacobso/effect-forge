import { authorNames, diagnosticLocator } from "@forma-language/forma/diagnostic";
import {
  type AstNode,
  type Diagnostic,
  evaluate,
  expand,
  parse,
} from "@forma-language/forma/engine";
import {
  checkModuleGraph,
  resolveModuleGraph,
  sourceModuleResolver,
} from "@forma-language/forma/modules";
import { showScheme, showType } from "@forma-language/forma/type";

export interface FormaDiagnostic {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly endLine?: number | undefined;
  readonly endCol?: number | undefined;
  readonly severity: "error" | "warning" | "info";
  readonly code: string;
  readonly phase?: string | undefined;
  readonly message: string;
}

export interface FormaContract {
  readonly name: string;
  readonly kind: "binding" | "effect" | "service" | "error" | "type";
  readonly file: string;
  readonly type: string;
  readonly effects?: ReadonlyArray<string> | undefined;
  readonly errors?: ReadonlyArray<string> | undefined;
}

export interface FormaFormFieldValidation {
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
  readonly pattern?: string | undefined;
  readonly message?: string | undefined;
}

export interface FormaFormField {
  readonly name: string;
  readonly label: string;
  readonly type: string;
  readonly required: boolean;
  readonly placeholder?: string | undefined;
  readonly defaultValue?: string | number | boolean | undefined;
  readonly options?: ReadonlyArray<string> | undefined;
  readonly validation?: FormaFormFieldValidation | undefined;
  readonly helpText?: string | undefined;
}

export interface FormaFormDefinition {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly submitLabel?: string | undefined;
  readonly fields: ReadonlyArray<FormaFormField>;
}

export interface FormaExpandedSummary {
  readonly file: string;
  readonly formCount: number;
  readonly forms: ReadonlyArray<string>;
}

export interface FormaEvalResult {
  readonly ok: boolean;
  readonly entryFile: string;
  readonly files: ReadonlyArray<string>;
  readonly diagnostics: ReadonlyArray<FormaDiagnostic>;
  readonly inferredType?: string | undefined;
  readonly inferredTypes: ReadonlyArray<FormaContract>;
  readonly contracts: ReadonlyArray<FormaContract>;
  readonly expanded: ReadonlyArray<FormaExpandedSummary>;
  readonly elaborated?: string | undefined;
  readonly output?: string | undefined;
  readonly value?: unknown;
  readonly forms: ReadonlyArray<FormaFormDefinition>;
  readonly durationMs: number;
}

export interface EvaluateFormaOptions {
  readonly entryFile?: string | undefined;
  readonly stepLimit?: number | undefined;
}

export interface CheckFormaSourceOptions {
  readonly file?: string | undefined;
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly stepLimit?: number | undefined;
}

export interface FormaDefinitionChange {
  readonly name: string;
  readonly file: string;
  readonly kind: FormaContract["kind"];
  readonly before?: string | undefined;
  readonly after?: string | undefined;
}

export interface FormaFormFieldChange {
  readonly formId: string;
  readonly formTitle: string;
  readonly fieldName: string;
  readonly change: "added" | "removed" | "modified";
  readonly before?: FormaFormField | undefined;
  readonly after?: FormaFormField | undefined;
}

export interface FormaSemanticDiff {
  readonly baseOk: boolean;
  readonly headOk: boolean;
  readonly addedContracts: ReadonlyArray<FormaContract>;
  readonly removedContracts: ReadonlyArray<FormaContract>;
  readonly changedContracts: ReadonlyArray<FormaDefinitionChange>;
  readonly addedForms: ReadonlyArray<FormaFormDefinition>;
  readonly removedForms: ReadonlyArray<FormaFormDefinition>;
  readonly fieldChanges: ReadonlyArray<FormaFormFieldChange>;
  readonly summary: string;
}

const normalizePath = (raw: string): string => {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts: Array<string> = [];
  for (const part of cleaned.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
};

const isLispFile = (path: string): boolean => path.toLowerCase().endsWith(".lisp");

const resolveEntryFile = (
  files: Readonly<Record<string, string>>,
  explicitEntry?: string | undefined,
): string | undefined => {
  if (explicitEntry) {
    const normalized = normalizePath(explicitEntry);
    if (normalized in files) {
      return normalized;
    }
  }

  const manifestRaw = files["forma.json"];
  if (manifestRaw) {
    try {
      const parsed = JSON.parse(manifestRaw) as {
        readonly entry?: unknown;
        readonly main?: unknown;
        readonly exports?: unknown;
      };
      const candidates: Array<string> = [];
      if (typeof parsed.entry === "string") candidates.push(parsed.entry);
      if (typeof parsed.main === "string") candidates.push(parsed.main);
      if (parsed.exports && typeof parsed.exports === "object") {
        const dot = (parsed.exports as Record<string, unknown>)["."];
        if (typeof dot === "string") candidates.push(dot);
      }
      for (const candidate of candidates) {
        const normalized = normalizePath(candidate);
        if (normalized in files) {
          return normalized;
        }
      }
    } catch {
      // Invalid forma.json is reported as a diagnostic below
    }
  }

  if ("src/main.lisp" in files) return "src/main.lisp";
  if ("src/forms.lisp" in files) return "src/forms.lisp";

  const lispFiles = Object.keys(files).filter(isLispFile).sort();
  return lispFiles[0];
};

const formatAstNode = (node: AstNode): string => {
  switch (node.kind) {
    case "nil":
      return "nil";
    case "bool":
      return node.value ? "true" : "false";
    case "int":
    case "float":
      return String(node.value);
    case "string":
      return JSON.stringify(node.value);
    case "symbol":
      return authorNames(node.value);
    case "keyword":
      return node.value.startsWith(":") ? node.value : `:${node.value}`;
    case "list":
      return `(${node.items.map(formatAstNode).join(" ")})`;
    case "vector":
      return `[${node.items.map(formatAstNode).join(" ")}]`;
    case "set":
      return `#{${node.items.map(formatAstNode).join(" ")}}`;
    case "map":
      return `{${node.entries.map((e) => `${formatAstNode(e.key)} ${formatAstNode(e.value)}`).join(" ")}}`;
    case "error":
      return `<error: ${node.message}>`;
  }
};

const toFormaDiagnostic = (
  diag: Diagnostic,
  files: Readonly<Record<string, string>>,
  fallbackFile: string,
): FormaDiagnostic => {
  const locate = diagnosticLocator((sourceId) => files[normalizePath(sourceId)] ?? files[sourceId]);
  const located = locate(diag);
  const span = located.span;
  const file = span?.sourceId ? normalizePath(span.sourceId) : fallbackFile;
  return {
    file,
    line: span?.startLine ?? 1,
    col: span?.startColumn ?? 1,
    ...(span?.endLine !== undefined ? { endLine: span.endLine } : {}),
    ...(span?.endColumn !== undefined ? { endCol: span.endColumn } : {}),
    severity: located.severity,
    code: located.code,
    ...(located.phase !== undefined ? { phase: located.phase } : {}),
    message: authorNames(located.message),
  };
};

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val);

const kValueToJs = (val: unknown): unknown => {
  if (
    val === null ||
    val === undefined ||
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "boolean"
  ) {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(kValueToJs);
  }
  if (val instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of val.entries()) {
      const key = typeof k === "string" ? (k.startsWith(":") ? k.slice(1) : k) : String(k);
      out[key] = kValueToJs(v);
    }
    return out;
  }
  if (isRecord(val)) {
    const tag = val._tag;
    if (tag === "KFloat" && typeof val.value === "number") {
      return val.value;
    }
    if ((tag === "KKeyword" || tag === "KSymbol") && typeof val.name === "string") {
      return val.name.startsWith(":") ? val.name.slice(1) : val.name;
    }
    if (tag === "KFn") {
      return `<fn ${typeof val.name === "string" ? authorNames(val.name) : "anonymous"}>`;
    }
    if (tag === "KBuiltin") {
      return `<builtin ${typeof val.name === "string" ? val.name : ""}>`;
    }
    if (tag === "KMacro") {
      return `<macro ${typeof val.name === "string" ? val.name : ""}>`;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      const key = k.startsWith(":") ? k.slice(1) : k;
      out[key] = kValueToJs(v);
    }
    return out;
  }
  return String(val);
};

const parseFormField = (raw: unknown): FormaFormField | undefined => {
  if (!isRecord(raw)) return undefined;
  const name = typeof raw.name === "string" ? raw.name : undefined;
  const label = typeof raw.label === "string" ? raw.label : name;
  if (!name || !label) return undefined;

  const type =
    typeof raw.type === "string" ? raw.type : typeof raw.kind === "string" ? raw.kind : "text";
  const required = typeof raw.required === "boolean" ? raw.required : false;
  const placeholder =
    typeof raw.placeholder === "string" && raw.placeholder.length > 0 ? raw.placeholder : undefined;
  const helpText =
    typeof raw.helpText === "string" && raw.helpText.length > 0
      ? raw.helpText
      : typeof raw["help-text"] === "string" && raw["help-text"].length > 0
        ? raw["help-text"]
        : undefined;
  const defaultValue =
    typeof raw.defaultValue === "string" ||
    typeof raw.defaultValue === "number" ||
    typeof raw.defaultValue === "boolean"
      ? raw.defaultValue
      : typeof raw["default-value"] === "string" ||
          typeof raw["default-value"] === "number" ||
          typeof raw["default-value"] === "boolean"
        ? raw["default-value"]
        : undefined;

  const rawOptions = Array.isArray(raw.options)
    ? raw.options.filter((item): item is string => typeof item === "string")
    : undefined;
  const options = rawOptions && rawOptions.length > 0 ? rawOptions : undefined;

  const validationObj = isRecord(raw.validation) ? raw.validation : raw;
  const min = typeof validationObj.min === "number" ? validationObj.min : undefined;
  const max = typeof validationObj.max === "number" ? validationObj.max : undefined;
  const minLength =
    typeof validationObj.minLength === "number"
      ? validationObj.minLength
      : typeof validationObj["min-length"] === "number"
        ? validationObj["min-length"]
        : undefined;
  const maxLength =
    typeof validationObj.maxLength === "number"
      ? validationObj.maxLength
      : typeof validationObj["max-length"] === "number"
        ? validationObj["max-length"]
        : undefined;
  const pattern =
    typeof validationObj.pattern === "string" && validationObj.pattern.length > 0
      ? validationObj.pattern
      : undefined;
  const validationMessage =
    isRecord(raw.validation) && typeof raw.validation.message === "string"
      ? raw.validation.message
      : typeof raw["validation-message"] === "string" && raw["validation-message"].length > 0
        ? raw["validation-message"]
        : undefined;

  const hasValidation =
    min !== undefined ||
    max !== undefined ||
    minLength !== undefined ||
    maxLength !== undefined ||
    pattern !== undefined ||
    validationMessage !== undefined;

  return {
    name,
    label,
    type,
    required,
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(helpText !== undefined ? { helpText } : {}),
    ...(hasValidation
      ? {
          validation: {
            ...(min !== undefined ? { min } : {}),
            ...(max !== undefined ? { max } : {}),
            ...(minLength !== undefined ? { minLength } : {}),
            ...(maxLength !== undefined ? { maxLength } : {}),
            ...(pattern !== undefined ? { pattern } : {}),
            ...(validationMessage !== undefined ? { message: validationMessage } : {}),
          },
        }
      : {}),
  };
};

const parseFormDefinition = (
  raw: unknown,
  fallbackIndex: number,
): FormaFormDefinition | undefined => {
  if (!isRecord(raw)) return undefined;
  if (!Array.isArray(raw.fields)) return undefined;
  const title =
    typeof raw.title === "string" ? raw.title : typeof raw.name === "string" ? raw.name : undefined;
  if (!title) return undefined;

  const fields: Array<FormaFormField> = [];
  for (const rawField of raw.fields) {
    const parsed = parseFormField(rawField);
    if (parsed) {
      fields.push(parsed);
    }
  }
  if (fields.length === 0) return undefined;

  const id =
    typeof raw.id === "string" && raw.id.length > 0
      ? raw.id
      : title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || `form-${fallbackIndex + 1}`;
  const description =
    typeof raw.description === "string" && raw.description.length > 0 ? raw.description : undefined;
  const submitLabel =
    typeof raw.submitLabel === "string" && raw.submitLabel.length > 0
      ? raw.submitLabel
      : typeof raw["submit-label"] === "string" && raw["submit-label"].length > 0
        ? raw["submit-label"]
        : undefined;

  return {
    id,
    title,
    ...(description !== undefined ? { description } : {}),
    ...(submitLabel !== undefined ? { submitLabel } : {}),
    fields,
  };
};

const extractFormsFromValue = (val: unknown): ReadonlyArray<FormaFormDefinition> => {
  const results: Array<FormaFormDefinition> = [];
  const seen = new Set<string>();

  const pushIfValid = (candidate: unknown) => {
    const parsed = parseFormDefinition(candidate, results.length);
    if (parsed && !seen.has(parsed.id)) {
      seen.add(parsed.id);
      results.push(parsed);
    }
  };

  if (Array.isArray(val)) {
    for (const item of val) {
      pushIfValid(item);
    }
  } else if (isRecord(val)) {
    pushIfValid(val);
    if (Array.isArray(val.forms)) {
      for (const item of val.forms) {
        pushIfValid(item);
      }
    }
  }

  return results;
};

const COMPILE_TIME_HEADS = new Set([
  "error",
  "service",
  "layer",
  "export",
  "export-from",
  "import",
]);

const nodeContainsDoBang = (node: AstNode): boolean => {
  if (node.kind === "symbol") {
    return node.value === "do!";
  }
  if (node.kind === "list" || node.kind === "vector" || node.kind === "set") {
    return node.items.some(nodeContainsDoBang);
  }
  if (node.kind === "map") {
    return node.entries.some((e) => nodeContainsDoBang(e.key) || nodeContainsDoBang(e.value));
  }
  return false;
};

/**
 * Builds a runnable pure-kernel Forma source by stripping compile-time-only
 * Effect-system declarations (`error`, `service`, `layer`, `import`, `export`,
 * and `define` forms whose bodies use `do!`) while keeping all pure `type`,
 * `define`, and value expressions intact.
 */
const stripCompileTimeFormsForEval = (source: string, sourceId: string): string => {
  const parsed = parse({ source, sourceId });
  if (parsed.diagnostics.some((d) => d.severity === "error")) {
    return source;
  }

  const kept: Array<string> = [];
  for (const node of parsed.ast) {
    if (node.kind === "list" && node.items.length > 0) {
      const head = node.items[0];
      if (head && head.kind === "symbol") {
        if (COMPILE_TIME_HEADS.has(head.value)) {
          continue;
        }
        if (head.value === ":" && node.items.length >= 3) {
          const sigText = formatAstNode(node.items[2]!);
          if (sigText.includes("(Effect ") || sigText.includes("(Layer ")) {
            continue;
          }
        }
        if (head.value === "define" && nodeContainsDoBang(node)) {
          continue;
        }
      }
    }
    if (node.span) {
      kept.push(source.slice(node.span.startOffset, node.span.endOffset));
    } else {
      kept.push(formatAstNode(node));
    }
  }

  return kept.join("\n\n");
};

const formatSchemaType = (schema: unknown): string => {
  if (!isRecord(schema)) return "Unknown";
  if (schema.kind === "Primitive" && typeof schema.name === "string") {
    return schema.name;
  }
  if (schema.kind === "Struct" && Array.isArray(schema.fields)) {
    const fields = schema.fields
      .map((f) =>
        isRecord(f) && typeof f.name === "string" ? `:${f.name} ${formatSchemaType(f.schema)}` : "",
      )
      .filter(Boolean);
    return `{${fields.join(" ")}}`;
  }
  if (schema.kind === "List") {
    return `List<${formatSchemaType(schema.item)}>`;
  }
  if (schema.kind === "Option") {
    return `Option<${formatSchemaType(schema.item)}>`;
  }
  if (typeof schema.name === "string") {
    return authorNames(schema.name);
  }
  return String(schema.kind ?? "Unknown");
};

const extractMechanicsContracts = (
  mechanics: unknown,
  entryFile: string,
): ReadonlyArray<FormaContract> => {
  if (!isRecord(mechanics) || !Array.isArray(mechanics.declarations)) {
    return [];
  }

  const contracts: Array<FormaContract> = [];

  for (const decl of mechanics.declarations) {
    if (!isRecord(decl) || !isRecord(decl.payload)) continue;
    const payload = decl.payload;
    const kind = payload.kind;
    const rawName = typeof payload.name === "string" ? payload.name : undefined;
    if (!rawName) continue;
    const name = authorNames(rawName);

    if (kind === "ErrorDef") {
      contracts.push({
        name,
        kind: "error",
        file: entryFile,
        type: `Error ${formatSchemaType(payload.schema)}`,
      });
    } else if (kind === "ServiceDef" && Array.isArray(payload.methods)) {
      const methodSigs: Array<string> = [];
      const serviceEffects: Array<string> = [];
      const serviceErrors: Array<string> = [];
      for (const method of payload.methods) {
        if (!isRecord(method) || typeof method.name !== "string") continue;
        const params = Array.isArray(method.params)
          ? method.params.map((p) => (isRecord(p) ? formatSchemaType(p.type) : "Unknown"))
          : [];
        const eff = isRecord(method.effect) ? method.effect : undefined;
        const success = eff ? formatSchemaType(eff.success) : "Unit";
        const errs =
          eff && Array.isArray(eff.errors)
            ? eff.errors.filter((e): e is string => typeof e === "string").map(authorNames)
            : [];
        const reqs =
          eff && Array.isArray(eff.requirements)
            ? eff.requirements.filter((r): r is string => typeof r === "string").map(authorNames)
            : [];
        for (const e of errs) {
          if (!serviceErrors.includes(e)) serviceErrors.push(e);
        }
        for (const r of reqs) {
          if (!serviceEffects.includes(r)) serviceEffects.push(r);
        }
        methodSigs.push(`${method.name}: (${params.join(", ")}) -> Effect<${success}>`);
      }
      contracts.push({
        name,
        kind: "service",
        file: entryFile,
        type: `Service { ${methodSigs.join("; ")} }`,
        ...(serviceEffects.length > 0 ? { effects: serviceEffects } : {}),
        ...(serviceErrors.length > 0 ? { errors: serviceErrors } : {}),
      });
    } else if (kind === "EffectDef") {
      const params = Array.isArray(payload.params)
        ? payload.params.map((p) => (isRecord(p) ? formatSchemaType(p.type) : "Unknown"))
        : [];
      const eff = isRecord(payload.effect) ? payload.effect : undefined;
      const success = eff ? formatSchemaType(eff.success) : "Unit";
      const errs =
        eff && Array.isArray(eff.errors)
          ? eff.errors.filter((e): e is string => typeof e === "string").map(authorNames)
          : [];
      const reqs =
        eff && Array.isArray(eff.requirements)
          ? eff.requirements.filter((r): r is string => typeof r === "string").map(authorNames)
          : [];
      const errPart = errs.length > 0 ? `, [${errs.join(", ")}]` : "";
      const reqPart = reqs.length > 0 ? `, [${reqs.join(", ")}]` : "";
      const paramPrefix = params.length > 0 ? `${params.join(" -> ")} -> ` : "";
      contracts.push({
        name,
        kind: "effect",
        file: entryFile,
        type: `${paramPrefix}Effect<${success}${errPart}${reqPart}>`,
        ...(reqs.length > 0 ? { effects: reqs } : {}),
        ...(errs.length > 0 ? { errors: errs } : {}),
      });
    }
  }

  return contracts;
};

/**
 * Compiles, typechecks, expands, and evaluates a Forma project in-process
 * using `@forma-language/forma`. 100% pure JS/TS (Cloudflare Workers + Node safe).
 */
export const evaluateFormaProject = async (
  rawFiles: Readonly<Record<string, string>>,
  options?: EvaluateFormaOptions,
): Promise<FormaEvalResult> => {
  const startedAt = Date.now();
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawFiles)) {
    files[normalizePath(k)] = v;
  }

  const diagnostics: Array<FormaDiagnostic> = [];

  if ("forma.json" in files) {
    try {
      JSON.parse(files["forma.json"] ?? "");
    } catch (err) {
      diagnostics.push({
        file: "forma.json",
        line: 1,
        col: 1,
        severity: "error",
        code: "forma/invalid-manifest",
        phase: "parse",
        message: `Invalid forma.json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const lispFiles = Object.keys(files).filter(isLispFile).sort();
  const entryFile = resolveEntryFile(files, options?.entryFile);

  if (!entryFile || !(entryFile in files)) {
    diagnostics.push({
      file: options?.entryFile ?? "forma.json",
      line: 1,
      col: 1,
      severity: "error",
      code: "forma/no-entry",
      phase: "parse",
      message: "No .lisp entry file found in repository.",
    });
    return {
      ok: false,
      entryFile: options?.entryFile ?? "",
      files: lispFiles,
      diagnostics,
      inferredTypes: [],
      contracts: [],
      expanded: [],
      forms: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const entrySource = files[entryFile] ?? "";
  const moduleSources = lispFiles.map((id) => ({ id, source: files[id] ?? "" }));

  const contracts: Array<FormaContract> = [];
  let inferredType: string | undefined;

  // 1. Module resolution + full typechecking & effect-system checking
  try {
    const resolver = sourceModuleResolver(moduleSources);
    const graph = resolveModuleGraph({ id: entryFile, source: entrySource }, resolver);
    const check = checkModuleGraph(graph);

    for (const diag of check.diagnostics) {
      diagnostics.push(toFormaDiagnostic(diag, files, entryFile));
    }

    const rawDisplay = check.resultDisplays?.get(entryFile);
    if (rawDisplay) {
      inferredType = authorNames(rawDisplay);
    } else {
      const resultType = check.results.get(entryFile);
      if (resultType) {
        inferredType = authorNames(showType(resultType));
      }
    }

    for (const [modId, env] of check.environments.entries()) {
      const cleanMod = normalizePath(modId);
      for (const [rawName, scheme] of env.entries()) {
        const cleanName = authorNames(rawName);
        const typeStr = authorNames(showScheme(scheme));
        contracts.push({
          name: cleanName,
          kind: "binding",
          file: cleanMod,
          type: typeStr,
        });
      }
    }

    const mechanicsContracts = extractMechanicsContracts(check.mechanics, entryFile);
    for (const mc of mechanicsContracts) {
      contracts.push(mc);
    }
  } catch (err: unknown) {
    if (isRecord(err) && Array.isArray(err.diagnostics)) {
      for (const d of err.diagnostics) {
        diagnostics.push(toFormaDiagnostic(d as Diagnostic, files, entryFile));
      }
    } else {
      diagnostics.push({
        file: entryFile,
        line: 1,
        col: 1,
        severity: "error",
        code: "forma/module-error",
        phase: "typecheck",
        message: err instanceof Error ? authorNames(err.message) : String(err),
      });
    }
  }

  // 2. Macro expansion summary for all .lisp files
  const expanded: Array<FormaExpandedSummary> = [];
  for (const file of lispFiles) {
    const src = files[file] ?? "";
    const exp = expand({ source: src, sourceId: file });
    expanded.push({
      file,
      formCount: exp.ast.length,
      forms: exp.ast.map(formatAstNode),
    });
  }

  const elaboratedLines: Array<string> = [];
  for (const summary of expanded) {
    elaboratedLines.push(`;; ${summary.file} (${summary.formCount} top-level forms)`);
    for (const formStr of summary.forms) {
      elaboratedLines.push(formStr);
    }
  }
  const elaborated = elaboratedLines.join("\n");

  // 3. Evaluation (only if no static errors)
  const hasStaticErrors = diagnostics.some((d) => d.severity === "error");
  let output: string | undefined;
  let value: unknown;
  let forms: ReadonlyArray<FormaFormDefinition> = [];

  if (!hasStaticErrors) {
    const evalOpts = options?.stepLimit !== undefined ? { stepLimit: options.stepLimit } : {};
    let evalResult = await evaluate({
      source: entrySource,
      sourceId: entryFile,
      ...evalOpts,
    });

    const hitCompileTimeOnly = evalResult.diagnostics.some(
      (d) =>
        d.code === "KernelTypeError" &&
        /Unbound symbol:\s*(service|error|layer|do!|export|export-from|import)\b/.test(d.message),
    );

    if (hitCompileTimeOnly) {
      const pureSource = stripCompileTimeFormsForEval(entrySource, entryFile);
      if (pureSource.trim().length > 0) {
        evalResult = await evaluate({
          source: pureSource,
          sourceId: entryFile,
          ...evalOpts,
        });
      }
    }

    for (const diag of evalResult.diagnostics) {
      diagnostics.push(toFormaDiagnostic(diag, files, entryFile));
    }

    if (!evalResult.diagnostics.some((d) => d.severity === "error")) {
      output = evalResult.printed ?? JSON.stringify(kValueToJs(evalResult.value));
      value = kValueToJs(evalResult.value);
      forms = extractFormsFromValue(value);

      if (forms.length === 0 && evalResult.env) {
        const discovered: Array<FormaFormDefinition> = [];
        const seenIds = new Set<string>();
        for (const bindingName of evalResult.env.bindingNames()) {
          const boundVal = evalResult.env.lookup(bindingName);
          if (boundVal !== undefined) {
            for (const f of extractFormsFromValue(kValueToJs(boundVal))) {
              if (!seenIds.has(f.id)) {
                seenIds.add(f.id);
                discovered.push(f);
              }
            }
          }
        }
        forms = discovered;
      }
    }
  }

  const ok = !diagnostics.some((d) => d.severity === "error");

  return {
    ok,
    entryFile,
    files: lispFiles,
    diagnostics,
    ...(inferredType !== undefined ? { inferredType } : {}),
    inferredTypes: contracts,
    contracts,
    expanded,
    elaborated,
    ...(output !== undefined ? { output } : {}),
    ...(value !== undefined ? { value } : {}),
    forms,
    durationMs: Date.now() - startedAt,
  };
};

/**
 * Convenience wrapper to check & evaluate a single Forma `.lisp` source string,
 * optionally alongside other repository files.
 */
export const checkFormaSource = async (
  source: string,
  options?: CheckFormaSourceOptions,
): Promise<FormaEvalResult> => {
  const file = normalizePath(options?.file ?? "src/main.lisp");
  const merged: Record<string, string> = {
    ...options?.files,
    [file]: source,
  };
  return evaluateFormaProject(merged, {
    entryFile: file,
    ...(options?.stepLimit !== undefined ? { stepLimit: options.stepLimit } : {}),
  });
};

const fieldsEqual = (a: FormaFormField, b: FormaFormField): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Computes a semantic diff between two Forma project snapshots (e.g. PR base vs head),
 * comparing inferred contracts/effects and elaborated form definitions/fields.
 */
export const diffFormaProjects = async (
  baseFiles: Readonly<Record<string, string>>,
  headFiles: Readonly<Record<string, string>>,
  options?: EvaluateFormaOptions,
): Promise<FormaSemanticDiff> => {
  const [baseResult, headResult] = await Promise.all([
    evaluateFormaProject(baseFiles, options),
    evaluateFormaProject(headFiles, options),
  ]);

  const baseContracts = new Map(
    baseResult.contracts.map((c) => [`${c.kind}:${c.name}`, c] as const),
  );
  const headContracts = new Map(
    headResult.contracts.map((c) => [`${c.kind}:${c.name}`, c] as const),
  );

  const addedContracts: Array<FormaContract> = [];
  const removedContracts: Array<FormaContract> = [];
  const changedContracts: Array<FormaDefinitionChange> = [];

  for (const [key, headC] of headContracts.entries()) {
    const baseC = baseContracts.get(key);
    if (!baseC) {
      addedContracts.push(headC);
    } else if (baseC.type !== headC.type) {
      changedContracts.push({
        name: headC.name,
        file: headC.file,
        kind: headC.kind,
        before: baseC.type,
        after: headC.type,
      });
    }
  }

  for (const [key, baseC] of baseContracts.entries()) {
    if (!headContracts.has(key)) {
      removedContracts.push(baseC);
    }
  }

  const baseForms = new Map(baseResult.forms.map((f) => [f.id, f] as const));
  const headForms = new Map(headResult.forms.map((f) => [f.id, f] as const));

  const addedForms: Array<FormaFormDefinition> = [];
  const removedForms: Array<FormaFormDefinition> = [];
  const fieldChanges: Array<FormaFormFieldChange> = [];

  for (const [id, headForm] of headForms.entries()) {
    const baseForm = baseForms.get(id);
    if (!baseForm) {
      addedForms.push(headForm);
      continue;
    }

    const baseFieldMap = new Map(baseForm.fields.map((f) => [f.name, f] as const));
    const headFieldMap = new Map(headForm.fields.map((f) => [f.name, f] as const));

    for (const [fieldName, headField] of headFieldMap.entries()) {
      const baseField = baseFieldMap.get(fieldName);
      if (!baseField) {
        fieldChanges.push({
          formId: id,
          formTitle: headForm.title,
          fieldName,
          change: "added",
          after: headField,
        });
      } else if (!fieldsEqual(baseField, headField)) {
        fieldChanges.push({
          formId: id,
          formTitle: headForm.title,
          fieldName,
          change: "modified",
          before: baseField,
          after: headField,
        });
      }
    }

    for (const [fieldName, baseField] of baseFieldMap.entries()) {
      if (!headFieldMap.has(fieldName)) {
        fieldChanges.push({
          formId: id,
          formTitle: headForm.title,
          fieldName,
          change: "removed",
          before: baseField,
        });
      }
    }
  }

  for (const [id, baseForm] of baseForms.entries()) {
    if (!headForms.has(id)) {
      removedForms.push(baseForm);
    }
  }

  const parts: Array<string> = [];
  if (addedContracts.length > 0) parts.push(`+${addedContracts.length} contract(s)`);
  if (removedContracts.length > 0) parts.push(`-${removedContracts.length} contract(s)`);
  if (changedContracts.length > 0) parts.push(`~${changedContracts.length} changed contract(s)`);
  if (addedForms.length > 0) parts.push(`+${addedForms.length} form(s)`);
  if (removedForms.length > 0) parts.push(`-${removedForms.length} form(s)`);
  if (fieldChanges.length > 0) parts.push(`${fieldChanges.length} form field change(s)`);

  const summary = parts.length > 0 ? parts.join(", ") : "No semantic changes detected";

  return {
    baseOk: baseResult.ok,
    headOk: headResult.ok,
    addedContracts,
    removedContracts,
    changedContracts,
    addedForms,
    removedForms,
    fieldChanges,
    summary,
  };
};
