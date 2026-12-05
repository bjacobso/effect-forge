import { Data, Effect } from "effect";

export class WorkflowParseError extends Data.TaggedError("WorkflowParseError")<{
  readonly message: string;
  readonly line?: number | undefined;
}> {}

export interface WorkflowStep {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly run?: string | undefined;
  readonly uses?: string | undefined;
  readonly with?: Readonly<Record<string, string>> | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly continueOnError?: boolean | undefined;
  readonly timeoutMinutes?: number | undefined;
}

export interface WorkflowJob {
  readonly id: string;
  readonly name?: string | undefined;
  readonly runsOn: string;
  readonly environment?: string | undefined;
  readonly timeoutMinutes?: number | undefined;
  readonly needs?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly steps: ReadonlyArray<WorkflowStep>;
}

export interface WorkflowDefinition {
  readonly name: string;
  readonly on: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly jobs: Readonly<Record<string, WorkflowJob>>;
}

type YamlValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<YamlValue>
  | { readonly [key: string]: YamlValue };

interface RawLine {
  readonly lineNumber: number;
  readonly indent: number;
  readonly text: string;
  readonly raw: string;
}

const stripInlineComment = (input: string): string => {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && input[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || input[i - 1] === " " || input[i - 1] === "\t") {
        return input.slice(0, i).trimEnd();
      }
    }
  }
  return input.trimEnd();
};

const preprocessLines = (source: string): ReadonlyArray<RawLine> => {
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const result: Array<RawLine> = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") {
      continue;
    }
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") {
      indent++;
    }
    if (raw[indent] === "\t") {
      throw new WorkflowParseError({
        message: "Tabs are not supported for YAML indentation",
        line: i + 1,
      });
    }
    const text = stripInlineComment(raw.slice(indent));
    if (text === "") {
      continue;
    }
    result.push({ lineNumber: i + 1, indent, text, raw });
  }
  return result;
};

const splitFlowItems = (inner: string): ReadonlyArray<string> => {
  const items: Array<string> = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? "";
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle && inner[i - 1] !== "\\") {
      inDouble = !inDouble;
      current += ch;
    } else if (!inSingle && !inDouble && (ch === "[" || ch === "{")) {
      depth++;
      current += ch;
    } else if (!inSingle && !inDouble && (ch === "]" || ch === "}")) {
      depth--;
      current += ch;
    } else if (!inSingle && !inDouble && depth === 0 && ch === ",") {
      if (current.trim() !== "") {
        items.push(current.trim());
      }
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "") {
    items.push(current.trim());
  }
  return items;
};

const findMappingColon = (text: string): number => {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && text[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble && (ch === "[" || ch === "{")) {
      depth++;
    } else if (!inSingle && !inDouble && (ch === "]" || ch === "}")) {
      depth--;
    } else if (!inSingle && !inDouble && depth === 0 && ch === ":") {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return i;
      }
    }
  }
  return -1;
};

const parseScalar = (raw: string): YamlValue => {
  const value = raw.trim();
  if (value === "" || value === "null" || value === "~") {
    return null;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    if (value.startsWith('"')) {
      return value
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (inner === "") {
      return [];
    }
    return splitFlowItems(inner).map((item) => parseScalar(item));
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const inner = value.slice(1, -1).trim();
    const record: Record<string, YamlValue> = {};
    if (inner === "") {
      return record;
    }
    for (const pair of splitFlowItems(inner)) {
      const colonIdx = findMappingColon(pair);
      if (colonIdx === -1) {
        throw new WorkflowParseError({ message: `Invalid inline mapping entry: ${pair}` });
      }
      const key = unquoteKey(pair.slice(0, colonIdx).trim());
      const val = pair.slice(colonIdx + 1).trim();
      record[key] = parseScalar(val);
    }
    return record;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    return Number(value);
  }
  return value;
};

const unquoteKey = (key: string): string => {
  if (
    (key.startsWith('"') && key.endsWith('"') && key.length >= 2) ||
    (key.startsWith("'") && key.endsWith("'") && key.length >= 2)
  ) {
    return key.slice(1, -1);
  }
  return key;
};

const parseBlockScalar = (
  rawSourceLines: ReadonlyArray<string>,
  afterLineNumber: number,
  parentIndent: number,
  indicator: string,
): { readonly value: string; readonly lastConsumedLineNumber: number } => {
  const folded = indicator.startsWith(">");
  const chomp = indicator.endsWith("-") ? "strip" : indicator.endsWith("+") ? "keep" : "clip";
  const collected: Array<string> = [];
  let blockIndent: number | undefined;
  let lastLine = afterLineNumber;

  for (let lineIdx = afterLineNumber; lineIdx < rawSourceLines.length; lineIdx++) {
    const raw = rawSourceLines[lineIdx] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "") {
      collected.push("");
      lastLine = lineIdx + 1;
      continue;
    }
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") {
      indent++;
    }
    if (indent <= parentIndent) {
      break;
    }
    if (blockIndent === undefined) {
      blockIndent = indent;
    }
    collected.push(raw.slice(Math.min(indent, blockIndent)));
    lastLine = lineIdx + 1;
  }

  let trailingEmpty = 0;
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
    trailingEmpty++;
  }

  let text = folded ? collected.join(" ") : collected.join("\n");
  if (chomp === "keep" && trailingEmpty > 0) {
    text += "\n".repeat(trailingEmpty);
  } else if (chomp === "clip" && text.length > 0) {
    // Keep clean text without trailing newline for command execution ergonomics
  }
  return { value: text, lastConsumedLineNumber: lastLine };
};

interface ParserState {
  readonly lines: ReadonlyArray<RawLine>;
  readonly rawSourceLines: ReadonlyArray<string>;
  index: number;
}

const advancePastLineNumber = (state: ParserState, lineNumber: number): void => {
  while (state.index < state.lines.length) {
    const current = state.lines[state.index];
    if (!current || current.lineNumber > lineNumber) {
      break;
    }
    state.index++;
  }
};

const parseNode = (state: ParserState, minIndent: number): YamlValue => {
  const line = state.lines[state.index];
  if (!line || line.indent < minIndent) {
    return null;
  }
  if (line.text === "-" || line.text.startsWith("- ")) {
    return parseSequence(state, line.indent);
  }
  if (findMappingColon(line.text) !== -1) {
    return parseMapping(state, line.indent);
  }
  state.index++;
  return parseScalar(line.text);
};

const parseSequence = (state: ParserState, seqIndent: number): ReadonlyArray<YamlValue> => {
  const items: Array<YamlValue> = [];
  while (state.index < state.lines.length) {
    const line = state.lines[state.index];
    if (!line || line.indent < seqIndent) {
      break;
    }
    if (line.indent > seqIndent) {
      throw new WorkflowParseError({
        message: `Unexpected indentation in sequence`,
        line: line.lineNumber,
      });
    }
    if (line.text !== "-" && !line.text.startsWith("- ")) {
      break;
    }
    const rest = line.text.slice(1).trim();
    state.index++;

    if (rest === "") {
      const next = state.lines[state.index];
      if (next && next.indent > seqIndent) {
        items.push(parseNode(state, next.indent));
      } else {
        items.push(null);
      }
      continue;
    }

    const colonIdx = findMappingColon(rest);
    if (colonIdx !== -1) {
      const obj: Record<string, YamlValue> = {};
      const itemIndent = line.indent + 2;
      const key = unquoteKey(rest.slice(0, colonIdx).trim());
      const valuePart = rest.slice(colonIdx + 1).trim();
      obj[key] = parseMappingValue(state, valuePart, line.lineNumber, itemIndent);

      // Parse remaining keys belonging to this sequence-item mapping
      while (state.index < state.lines.length) {
        const next = state.lines[state.index];
        if (!next || next.indent < itemIndent) {
          break;
        }
        if (next.indent > itemIndent) {
          throw new WorkflowParseError({
            message: `Unexpected indentation inside sequence mapping`,
            line: next.lineNumber,
          });
        }
        const nextColon = findMappingColon(next.text);
        if (nextColon === -1) {
          break;
        }
        const nextKey = unquoteKey(next.text.slice(0, nextColon).trim());
        const nextVal = next.text.slice(nextColon + 1).trim();
        state.index++;
        obj[nextKey] = parseMappingValue(state, nextVal, next.lineNumber, next.indent);
      }
      items.push(obj);
    } else {
      items.push(parseScalar(rest));
    }
  }
  return items;
};

const parseMappingValue = (
  state: ParserState,
  valuePart: string,
  lineNumber: number,
  parentIndent: number,
): YamlValue => {
  if (
    valuePart === "|" ||
    valuePart === "|-" ||
    valuePart === "|+" ||
    valuePart === ">" ||
    valuePart === ">-" ||
    valuePart === ">+"
  ) {
    const block = parseBlockScalar(state.rawSourceLines, lineNumber, parentIndent, valuePart);
    advancePastLineNumber(state, block.lastConsumedLineNumber);
    return block.value;
  }
  if (valuePart !== "") {
    return parseScalar(valuePart);
  }
  const next = state.lines[state.index];
  if (!next || next.indent <= parentIndent) {
    return null;
  }
  return parseNode(state, next.indent);
};

const parseMapping = (
  state: ParserState,
  mapIndent: number,
): { readonly [key: string]: YamlValue } => {
  const record: Record<string, YamlValue> = {};
  while (state.index < state.lines.length) {
    const line = state.lines[state.index];
    if (!line || line.indent < mapIndent) {
      break;
    }
    if (line.indent > mapIndent) {
      throw new WorkflowParseError({
        message: `Unexpected indentation in mapping`,
        line: line.lineNumber,
      });
    }
    if (line.text === "-" || line.text.startsWith("- ")) {
      break;
    }
    const colonIdx = findMappingColon(line.text);
    if (colonIdx === -1) {
      throw new WorkflowParseError({
        message: `Expected mapping entry "key: value", got "${line.text}"`,
        line: line.lineNumber,
      });
    }
    const key = unquoteKey(line.text.slice(0, colonIdx).trim());
    const valuePart = line.text.slice(colonIdx + 1).trim();
    state.index++;
    record[key] = parseMappingValue(state, valuePart, line.lineNumber, mapIndent);
  }
  return record;
};

const isPlainObject = (v: YamlValue | undefined): v is { readonly [key: string]: YamlValue } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const toStringRecord = (
  v: YamlValue | undefined,
  fieldName: string,
): Readonly<Record<string, string>> | undefined => {
  if (v === undefined || v === null) {
    return undefined;
  }
  if (!isPlainObject(v)) {
    throw new WorkflowParseError({ message: `"${fieldName}" must be a key-value mapping` });
  }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = val === null ? "" : String(val);
  }
  return out;
};

const parseTriggers = (rawOn: YamlValue | undefined): ReadonlyArray<string> => {
  if (rawOn === undefined || rawOn === null) {
    throw new WorkflowParseError({ message: 'Workflow is missing required "on" trigger' });
  }
  if (typeof rawOn === "string") {
    const trimmed = rawOn.trim();
    if (trimmed === "") {
      throw new WorkflowParseError({ message: 'Workflow "on" trigger cannot be empty' });
    }
    return [trimmed];
  }
  if (Array.isArray(rawOn)) {
    const events = rawOn.map((item) => {
      if (typeof item !== "string" || item.trim() === "") {
        throw new WorkflowParseError({ message: 'Each entry in "on" must be a non-empty string' });
      }
      return item.trim();
    });
    if (events.length === 0) {
      throw new WorkflowParseError({ message: 'Workflow "on" list cannot be empty' });
    }
    return events;
  }
  if (isPlainObject(rawOn)) {
    const keys = Object.keys(rawOn);
    if (keys.length === 0) {
      throw new WorkflowParseError({ message: 'Workflow "on" mapping cannot be empty' });
    }
    return keys;
  }
  throw new WorkflowParseError({
    message: 'Workflow "on" must be a string, list of events, or event mapping',
  });
};

const parseStep = (rawStep: YamlValue, jobId: string, index: number): WorkflowStep => {
  if (!isPlainObject(rawStep)) {
    throw new WorkflowParseError({
      message: `Job "${jobId}" step #${index + 1} must be an object`,
    });
  }
  const id = typeof rawStep["id"] === "string" ? rawStep["id"] : undefined;
  const name = typeof rawStep["name"] === "string" ? rawStep["name"] : undefined;
  const run = typeof rawStep["run"] === "string" ? rawStep["run"] : undefined;
  const uses = typeof rawStep["uses"] === "string" ? rawStep["uses"] : undefined;
  const withRecord = toStringRecord(rawStep["with"], `jobs.${jobId}.steps[${index}].with`);
  const envRecord = toStringRecord(rawStep["env"], `jobs.${jobId}.steps[${index}].env`);
  const continueOnError =
    typeof rawStep["continue-on-error"] === "boolean" ? rawStep["continue-on-error"] : undefined;
  const rawStepTimeout = rawStep["timeout-minutes"];
  let timeoutMinutes: number | undefined;
  if (typeof rawStepTimeout === "number" && Number.isFinite(rawStepTimeout) && rawStepTimeout > 0) {
    timeoutMinutes = rawStepTimeout;
  } else if (rawStepTimeout !== undefined && rawStepTimeout !== null) {
    throw new WorkflowParseError({
      message: `Job "${jobId}" step #${index + 1} "timeout-minutes" must be a positive number`,
    });
  }

  if (run === undefined && uses === undefined) {
    throw new WorkflowParseError({
      message: `Job "${jobId}" step #${index + 1} must specify either "run" or "uses"`,
    });
  }

  return {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(run !== undefined ? { run } : {}),
    ...(uses !== undefined ? { uses } : {}),
    ...(withRecord !== undefined ? { with: withRecord } : {}),
    ...(envRecord !== undefined ? { env: envRecord } : {}),
    ...(continueOnError !== undefined ? { continueOnError } : {}),
    ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
  };
};

const parseNeeds = (
  rawNeeds: YamlValue | undefined,
  jobId: string,
): ReadonlyArray<string> | undefined => {
  if (rawNeeds === undefined || rawNeeds === null) {
    return undefined;
  }
  if (typeof rawNeeds === "string") {
    return [rawNeeds];
  }
  if (Array.isArray(rawNeeds)) {
    return rawNeeds.map((item) => {
      if (typeof item !== "string") {
        throw new WorkflowParseError({ message: `Job "${jobId}" "needs" entries must be strings` });
      }
      return item;
    });
  }
  throw new WorkflowParseError({ message: `Job "${jobId}" "needs" must be a string or list` });
};

const parseJobs = (rawJobs: YamlValue | undefined): Readonly<Record<string, WorkflowJob>> => {
  if (!isPlainObject(rawJobs)) {
    throw new WorkflowParseError({ message: 'Workflow is missing required "jobs" mapping' });
  }
  const entries = Object.entries(rawJobs);
  if (entries.length === 0) {
    throw new WorkflowParseError({ message: 'Workflow "jobs" must define at least one job' });
  }

  const jobs: Record<string, WorkflowJob> = {};
  for (const [jobId, rawJob] of entries) {
    if (!isPlainObject(rawJob)) {
      throw new WorkflowParseError({ message: `Job "${jobId}" must be a mapping` });
    }
    const rawRunsOn = rawJob["runs-on"];
    let runsOn: string;
    if (typeof rawRunsOn === "string" && rawRunsOn.trim() !== "") {
      runsOn = rawRunsOn.trim();
    } else if (
      Array.isArray(rawRunsOn) &&
      rawRunsOn.length > 0 &&
      typeof rawRunsOn[0] === "string"
    ) {
      runsOn = rawRunsOn.map(String).join(",");
    } else {
      throw new WorkflowParseError({ message: `Job "${jobId}" is missing required "runs-on"` });
    }

    const rawSteps = rawJob["steps"];
    if (!Array.isArray(rawSteps)) {
      throw new WorkflowParseError({ message: `Job "${jobId}" is missing required "steps" list` });
    }
    const steps = rawSteps.map((step, i) => parseStep(step, jobId, i));
    const name = typeof rawJob["name"] === "string" ? rawJob["name"] : undefined;
    const needs = parseNeeds(rawJob["needs"], jobId);
    const env = toStringRecord(rawJob["env"], `jobs.${jobId}.env`);

    const rawEnvironment = rawJob["environment"];
    let environment: string | undefined;
    if (typeof rawEnvironment === "string" && rawEnvironment.trim() !== "") {
      environment = rawEnvironment.trim();
    } else if (
      isPlainObject(rawEnvironment) &&
      typeof rawEnvironment["name"] === "string" &&
      rawEnvironment["name"].trim() !== ""
    ) {
      environment = rawEnvironment["name"].trim();
    } else if (rawEnvironment !== undefined && rawEnvironment !== null) {
      throw new WorkflowParseError({
        message: `Job "${jobId}" "environment" must be a non-empty string or object with "name"`,
      });
    }

    const rawTimeout = rawJob["timeout-minutes"];
    let timeoutMinutes: number | undefined;
    if (typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      timeoutMinutes = rawTimeout;
    } else if (rawTimeout !== undefined && rawTimeout !== null) {
      throw new WorkflowParseError({
        message: `Job "${jobId}" "timeout-minutes" must be a positive number`,
      });
    }

    jobs[jobId] = {
      id: jobId,
      runsOn,
      steps,
      ...(name !== undefined ? { name } : {}),
      ...(environment !== undefined ? { environment } : {}),
      ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
      ...(needs !== undefined ? { needs } : {}),
      ...(env !== undefined ? { env } : {}),
    };
  }
  return jobs;
};

/**
 * Synchronously parses a Forgejo/GitHub Actions workflow YAML string into a
 * validated `WorkflowDefinition`.
 */
export const parseWorkflowYamlSync = (
  yamlSource: string,
  options?: { readonly defaultName?: string | undefined },
): WorkflowDefinition => {
  const rawSourceLines = yamlSource.replace(/\r\n/g, "\n").split("\n");
  const lines = preprocessLines(yamlSource);
  if (lines.length === 0) {
    throw new WorkflowParseError({ message: "Workflow YAML is empty" });
  }
  const state: ParserState = { lines, rawSourceLines, index: 0 };
  const root = parseNode(state, 0);
  if (!isPlainObject(root)) {
    throw new WorkflowParseError({ message: "Workflow YAML root must be a mapping" });
  }

  const name =
    typeof root["name"] === "string" && root["name"].trim() !== ""
      ? root["name"].trim()
      : (options?.defaultName ?? "Unnamed Workflow");
  // Note: YAML 1.1 sometimes parses unquoted `on` as boolean, our parser keeps keys as strings.
  const on = parseTriggers(root["on"]);
  const env = toStringRecord(root["env"], "env");
  const jobs = parseJobs(root["jobs"]);

  return {
    name,
    on,
    jobs,
    ...(env !== undefined ? { env } : {}),
  };
};

/**
 * Parses a `.forgejo/workflows/*.yml` workflow definition into a typed
 * `WorkflowDefinition` Effect.
 */
export const parseWorkflowYaml = (
  yamlSource: string,
  options?: { readonly defaultName?: string | undefined },
): Effect.Effect<WorkflowDefinition, WorkflowParseError> =>
  Effect.try({
    try: () => parseWorkflowYamlSync(yamlSource, options),
    catch: (err) =>
      err instanceof WorkflowParseError
        ? err
        : new WorkflowParseError({
            message: err instanceof Error ? err.message : String(err),
          }),
  });

/**
 * Checks whether a parsed workflow should trigger for the given repository event.
 */
export const matchesWorkflowTrigger = (workflow: WorkflowDefinition, event: string): boolean =>
  workflow.on.includes(event);
