import type { Html } from "effect/ui/html";
import { compiledStyles } from "./generated/stylex.css.js";
import {
  Badge,
  joinClasses,
  type RuneNode,
  sxClass,
  Toolbar,
  toolbarTabClasses,
} from "./primitives.js";

export type DiffMode = "split" | "unified";

export interface DiffFileInput {
  readonly path: string;
  readonly status?: "added" | "modified" | "deleted" | undefined;
  readonly unifiedDiff: string;
  readonly defaultMode?: DiffMode | undefined;
  readonly id?: string | undefined;
}

interface ParsedDiffLine {
  readonly kind: "context" | "add" | "del";
  readonly oldNum: number | undefined;
  readonly newNum: number | undefined;
  readonly text: string;
}

interface ParsedHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: ReadonlyArray<ParsedDiffLine>;
}

interface SplitDiffRow {
  readonly kind: "pair" | "collapse";
  readonly left?: ParsedDiffLine | undefined;
  readonly right?: ParsedDiffLine | undefined;
  readonly collapsedCount?: number | undefined;
  readonly headerText?: string | undefined;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export const countDiffStats = (
  unifiedDiff: string,
): { readonly additions: number; readonly deletions: number } => {
  let additions = 0;
  let deletions = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
};

const parseUnifiedDiff = (unifiedDiff: string): ReadonlyArray<ParsedHunk> => {
  const rawLines = unifiedDiff.split("\n");
  const hunks: Array<ParsedHunk> = [];
  let current: {
    header: string;
    oldStart: number;
    newStart: number;
    lines: Array<ParsedDiffLine>;
  } | null = null;
  let oldNum = 1;
  let newNum = 1;

  for (const line of rawLines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git")) {
      continue;
    }
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      if (current) hunks.push(current);
      oldNum = Number.parseInt(match[1] ?? "1", 10);
      newNum = Number.parseInt(match[2] ?? "1", 10);
      current = { header: line, oldStart: oldNum, newStart: newNum, lines: [] };
      continue;
    }
    if (!current) {
      if (line.length === 0) continue;
      current = { header: "@@ -1 +1 @@", oldStart: 1, newStart: 1, lines: [] };
    }
    if (line.startsWith("+")) {
      current.lines.push({ kind: "add", oldNum: undefined, newNum, text: line.slice(1) });
      newNum += 1;
    } else if (line.startsWith("-")) {
      current.lines.push({ kind: "del", oldNum, newNum: undefined, text: line.slice(1) });
      oldNum += 1;
    } else if (line.startsWith(" ")) {
      current.lines.push({ kind: "context", oldNum, newNum, text: line.slice(1) });
      oldNum += 1;
      newNum += 1;
    } else if (line.startsWith("\\ No newline")) {
      continue;
    }
  }
  if (current) hunks.push(current);
  return hunks;
};

// Lightweight tokenizer for syntax highlighting (keywords, strings, types, comments, numbers, fn calls)
const KEYWORDS = new Set([
  "import",
  "export",
  "from",
  "const",
  "let",
  "var",
  "function",
  "return",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "break",
  "continue",
  "type",
  "interface",
  "class",
  "extends",
  "implements",
  "readonly",
  "async",
  "await",
  "yield",
  "new",
  "throw",
  "try",
  "catch",
  "true",
  "false",
  "null",
  "undefined",
  "as",
  "in",
  "of",
]);

const TOKEN_RE =
  /(\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-z_$][A-Za-z0-9_$]*\b(?=\s*\()|\b[a-z_$][A-Za-z0-9_$]*\b)/g;

const HIGHLIGHT_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "yml",
  "yaml",
  "toml",
  "css",
  "sh",
  "bash",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cpp",
  "cs",
  "rb",
  "php",
  "sql",
  "graphql",
]);

/** Only code-like files get the lightweight JS-flavoured highlighter (not .txt/.md). */
export const isHighlightable = (path: string): boolean => {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot > 0 && HIGHLIGHT_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
};

export const highlightCodeLine = <Msg>(
  h: Html.H<Msg>,
  line: string,
  enabled = true,
): ReadonlyArray<RuneNode<Msg> | string> => {
  if (line.length === 0) return [" "];
  if (!enabled) return [line];
  const parts: Array<RuneNode<Msg> | string> = [];
  let lastIndex = 0;

  for (const match of line.matchAll(TOKEN_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (index > lastIndex) {
      parts.push(line.slice(lastIndex, index));
    }
    if (token.startsWith("//")) {
      parts.push(h.span.class(sxClass(compiledStyles.synComment)).children(token));
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      parts.push(h.span.class(sxClass(compiledStyles.synString)).children(token));
    } else if (/^\d/.test(token)) {
      parts.push(h.span.class(sxClass(compiledStyles.synNumber)).children(token));
    } else if (KEYWORDS.has(token)) {
      parts.push(h.span.class(sxClass(compiledStyles.synKeyword)).children(token));
    } else if (/^[A-Z]/.test(token)) {
      parts.push(h.span.class(sxClass(compiledStyles.synType)).children(token));
    } else if (line[index + token.length] === "(") {
      parts.push(h.span.class(sxClass(compiledStyles.synFn)).children(token));
    } else {
      parts.push(token);
    }
    lastIndex = index + token.length;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts;
};

const renderInlineDiffLine = <Msg>(
  h: Html.H<Msg>,
  text: string,
  otherText: string,
  kind: "add" | "del",
  highlight: boolean,
): ReadonlyArray<RuneNode<Msg> | string> => {
  let prefixLen = 0;
  const minLen = Math.min(text.length, otherText.length);
  while (prefixLen < minLen && text[prefixLen] === otherText[prefixLen]) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    text[text.length - 1 - suffixLen] === otherText[otherText.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const changedEnd = text.length - suffixLen;
  if (prefixLen === 0 && suffixLen === 0) {
    return highlightCodeLine(h, text, highlight);
  }
  const before = text.slice(0, prefixLen);
  const changed = text.slice(prefixLen, changedEnd);
  const after = text.slice(changedEnd);
  const hlClass = sxClass(
    kind === "add" ? compiledStyles.diffInlineAdd : compiledStyles.diffInlineDel,
  );
  return [
    ...(before.length > 0 ? highlightCodeLine(h, before, highlight) : []),
    changed.length > 0 ? h.span.class(hlClass).children(changed) : "",
    ...(after.length > 0 ? highlightCodeLine(h, after, highlight) : []),
  ];
};

const buildSplitRows = (hunks: ReadonlyArray<ParsedHunk>): ReadonlyArray<SplitDiffRow> => {
  const rows: Array<SplitDiffRow> = [];
  let prevOldEnd = 1;

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx]!;
    const skipped = hunk.oldStart - prevOldEnd;
    if (hIdx > 0 && skipped > 0) {
      rows.push({
        kind: "collapse",
        collapsedCount: skipped,
        headerText: `${skipped} unmodified line${skipped === 1 ? "" : "s"}`,
      });
    } else if (hIdx === 0 && hunk.oldStart > 1) {
      const lead = hunk.oldStart - 1;
      rows.push({
        kind: "collapse",
        collapsedCount: lead,
        headerText: `${lead} unmodified line${lead === 1 ? "" : "s"}`,
      });
    }

    let i = 0;
    while (i < hunk.lines.length) {
      const line = hunk.lines[i]!;
      if (line.kind === "context") {
        rows.push({ kind: "pair", left: line, right: line });
        prevOldEnd = (line.oldNum ?? prevOldEnd) + 1;
        i += 1;
        continue;
      }
      // Group consecutive del + add blocks so they align side by side
      const dels: Array<ParsedDiffLine> = [];
      const adds: Array<ParsedDiffLine> = [];
      while (i < hunk.lines.length && hunk.lines[i]!.kind === "del") {
        const d = hunk.lines[i]!;
        dels.push(d);
        prevOldEnd = (d.oldNum ?? prevOldEnd) + 1;
        i += 1;
      }
      while (i < hunk.lines.length && hunk.lines[i]!.kind === "add") {
        adds.push(hunk.lines[i]!);
        i += 1;
      }
      const pairCount = Math.max(dels.length, adds.length);
      for (let p = 0; p < pairCount; p++) {
        rows.push({ kind: "pair", left: dels[p], right: adds[p] });
      }
    }
  }

  return rows;
};

export const renderDiffView = <Msg>(h: Html.H<Msg>, input: DiffFileInput): RuneNode<Msg> => {
  const mode: DiffMode = input.defaultMode ?? "split";
  const hunks = parseUnifiedDiff(input.unifiedDiff);
  const highlight = isHighlightable(input.path);
  const stats = countDiffStats(input.unifiedDiff);
  const splitRows = buildSplitRows(hunks);

  const tabCls = toolbarTabClasses();
  // Switch mode and move the active highlight to the clicked tab.
  const toggleJs = (nextMode: DiffMode) =>
    `const wrap=this.closest('.rune-diff-view');if(wrap){wrap.setAttribute('data-diff-mode','${nextMode}');wrap.querySelectorAll('[data-toolbar-value]').forEach(function(b){b.className=b.getAttribute('data-toolbar-value')==='${nextMode}'?${JSON.stringify(tabCls.active).replace(/"/g, "'")}:${JSON.stringify(tabCls.inactive).replace(/"/g, "'")};b.setAttribute('aria-pressed',String(b.getAttribute('data-toolbar-value')==='${nextMode}'));});}`;

  const statusTone =
    input.status === "added" ? "success" : input.status === "deleted" ? "danger" : "warning";

  const splitTable = h.div
    .class(joinClasses("rune-diff-split", sxClass(compiledStyles.diffScroll)))
    .children(
      h.table.class(sxClass(compiledStyles.diffTable)).children(
        // Fixed layout takes widths from the first row; a colspan collapse row
        // there would split all four columns evenly, so pin them explicitly.
        h.colgroup.children(
          h.col.class(sxClass(compiledStyles.diffGutterCol)),
          h.col,
          h.col.class(sxClass(compiledStyles.diffGutterCol)),
          h.col,
        ),
        h.tbody.children(
          ...splitRows.map((row) => {
            if (row.kind === "collapse") {
              return h.tr.children(
                h.td
                  .class(sxClass(compiledStyles.diffCollapseCell))
                  .attr("colspan", "4")
                  .children(`↕ ${row.headerText ?? "unmodified lines"}`),
              );
            }

            const left = row.left;
            const right = row.right;
            const isModifiedPair = left?.kind === "del" && right?.kind === "add";

            const leftNumCls = sxClass(
              compiledStyles.diffLineNum,
              left?.kind === "del" ? compiledStyles.diffLineNumDel : undefined,
            );
            const leftCodeCls = sxClass(
              compiledStyles.diffCodeCell,
              compiledStyles.diffSplitDivider,
              left?.kind === "del"
                ? compiledStyles.diffCodeDel
                : !left
                  ? compiledStyles.diffCodeEmpty
                  : undefined,
            );

            const rightNumCls = sxClass(
              compiledStyles.diffLineNum,
              right?.kind === "add" ? compiledStyles.diffLineNumAdd : undefined,
            );
            const rightCodeCls = sxClass(
              compiledStyles.diffCodeCell,
              right?.kind === "add"
                ? compiledStyles.diffCodeAdd
                : !right
                  ? compiledStyles.diffCodeEmpty
                  : undefined,
            );

            const leftContent = !left
              ? [" "]
              : isModifiedPair && right
                ? renderInlineDiffLine(h, left.text, right.text, "del", highlight)
                : highlightCodeLine(h, left.text, highlight);

            const rightContent = !right
              ? [" "]
              : isModifiedPair && left
                ? renderInlineDiffLine(h, right.text, left.text, "add", highlight)
                : highlightCodeLine(h, right.text, highlight);

            return h.tr.children(
              h.td
                .class(leftNumCls)
                .children(left?.oldNum !== undefined ? String(left.oldNum) : ""),
              h.td.class(leftCodeCls).children(...leftContent),
              h.td
                .class(rightNumCls)
                .children(right?.newNum !== undefined ? String(right.newNum) : ""),
              h.td.class(rightCodeCls).children(...rightContent),
            );
          }),
        ),
      ),
    );

  const unifiedRows: Array<RuneNode<Msg>> = [];
  for (const hunk of hunks) {
    unifiedRows.push(
      h.tr
        .attr("data-line", "hunk")
        .children(
          h.td
            .class(sxClass(compiledStyles.diffCollapseCell))
            .attr("colspan", "3")
            .children(hunk.header),
        ),
    );
    for (const line of hunk.lines) {
      const numCls = sxClass(
        compiledStyles.diffLineNum,
        line.kind === "add"
          ? compiledStyles.diffLineNumAdd
          : line.kind === "del"
            ? compiledStyles.diffLineNumDel
            : undefined,
      );
      const codeCls = sxClass(
        compiledStyles.diffCodeCell,
        compiledStyles.diffCodeCellUnified,
        line.kind === "add"
          ? compiledStyles.diffCodeAdd
          : line.kind === "del"
            ? compiledStyles.diffCodeDel
            : undefined,
      );
      const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
      unifiedRows.push(
        h.tr
          .attr("data-line", line.kind)
          .children(
            h.td.class(numCls).children(line.oldNum !== undefined ? String(line.oldNum) : ""),
            h.td
              .class(sxClass(compiledStyles.diffLineNum))
              .children(line.newNum !== undefined ? String(line.newNum) : ""),
            h.td.class(codeCls).children(prefix, ...highlightCodeLine(h, line.text, highlight)),
          ),
      );
    }
  }

  const unifiedTable = h.div
    .class(joinClasses("rune-diff-unified", sxClass(compiledStyles.diffScroll)))
    .children(
      h.table
        .class(sxClass(compiledStyles.diffTable, compiledStyles.diffTableUnified))
        .children(h.tbody.children(...unifiedRows)),
    );

  const root = h.section
    .class(joinClasses("rune-diff-view", sxClass(compiledStyles.diffWrap)))
    .attr("data-diff-mode", mode);
  const rootWithId = input.id ? root.attr("id", input.id) : root;

  return rootWithId.children(
    Toolbar(h, {
      hideTabsOnMobile: true,
      left: [
        h.span.class(sxClass(compiledStyles.diffPath)).children(input.path),
        input.status ? Badge(h, { label: input.status, tone: statusTone, mono: true }) : undefined,
      ],
      tabs: [
        {
          label: "Split",
          active: mode === "split",
          dataValue: "split",
          onClick: toggleJs("split"),
        },
        {
          label: "Unified",
          active: mode === "unified",
          dataValue: "unified",
          onClick: toggleJs("unified"),
        },
      ],
      right: h.span
        .class(sxClass(compiledStyles.diffStat))
        .children(
          h.span.class(sxClass(compiledStyles.diffStatAdd)).children(`+${stats.additions}`),
          h.span.class(sxClass(compiledStyles.diffStatDel)).children(`-${stats.deletions}`),
        ),
    }),
    splitTable,
    unifiedTable,
  );
};

export const renderMultiFileDiff = <Msg>(
  h: Html.H<Msg>,
  files: ReadonlyArray<DiffFileInput>,
  options?: { readonly defaultMode?: DiffMode | undefined },
): RuneNode<Msg> =>
  h.div.class(sxClass(compiledStyles.splitMain)).children(
    ...files.map((file, idx) =>
      renderDiffView(h, {
        ...file,
        // A one-sided diff (added/deleted file) wastes half the width in split mode.
        defaultMode:
          file.defaultMode ??
          (file.status === "added" || file.status === "deleted"
            ? "unified"
            : (options?.defaultMode ?? "split")),
        id: file.id ?? `diff-file-${idx}`,
      }),
    ),
  );
