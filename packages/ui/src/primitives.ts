import * as stylex from "@stylexjs/stylex";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
  compiledLightTheme,
  compiledStyles,
  compiledTokens,
  LIGHT_THEME_CLASS,
  STYLEX_CSS,
} from "./generated/stylex.css.js";

export {
  compiledLightTheme,
  compiledStyles as runeStyles,
  compiledTokens as runeTokens,
  LIGHT_THEME_CLASS,
  STYLEX_CSS,
};

export type RuneNode<Msg = never> = View.Content<Msg>;
export type RuneStyleInput = Record<string, unknown> | false | null | undefined;

export interface SxResult {
  readonly class: string;
  readonly style?: string | undefined;
}

const serializeInlineStyle = (
  styleObj: Readonly<Record<string, unknown>> | undefined,
): string | undefined => {
  if (!styleObj) return undefined;
  const entries = Object.entries(styleObj).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return undefined;
  return entries
    .map(([key, value]) => {
      const cssKey = key.startsWith("--")
        ? key
        : key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
      return `${cssKey}:${String(value)}`;
    })
    .join(";");
};

export const sx = (...styles: ReadonlyArray<RuneStyleInput>): SxResult => {
  const result = (
    stylex.props as (...args: ReadonlyArray<RuneStyleInput>) => {
      readonly className?: string;
      readonly style?: Readonly<Record<string, unknown>>;
    }
  )(...styles);
  const style = serializeInlineStyle(result.style);
  return {
    class: result.className ?? "",
    ...(style ? { style } : {}),
  };
};

export const sxClass = (...styles: ReadonlyArray<RuneStyleInput>): string => sx(...styles).class;

/** Every compiled StyleX style name (primitives + app styles). */
export type StyleName = keyof typeof compiledStyles;

/**
 * Compose compiled StyleX styles by name — later names win, exactly like
 * `stylex.props(a, b)`. This is the one way pages apply styling.
 */
export const x = (...names: ReadonlyArray<StyleName | false | null | undefined>): string =>
  sxClass(...names.map((name) => (name ? (compiledStyles[name] as RuneStyleInput) : undefined)));

export const joinClasses = (...classes: ReadonlyArray<string | false | null | undefined>): string =>
  classes.filter((c): c is string => typeof c === "string" && c.length > 0).join(" ");

export interface TokenSwatch {
  readonly name: string;
  readonly dark: string;
  readonly light: string;
  readonly cssVar: string;
  readonly group: "surface" | "border" | "text" | "semantic" | "diff";
}

export const RUNE_TOKEN_SWATCHES: ReadonlyArray<TokenSwatch> = [
  {
    name: "canvas",
    dark: "#0c0c0e",
    light: "#f4f4f6",
    cssVar: compiledTokens.canvas,
    group: "surface",
  },
  {
    name: "panel",
    dark: "#131316",
    light: "#ffffff",
    cssVar: compiledTokens.panel,
    group: "surface",
  },
  {
    name: "card",
    dark: "#18181b",
    light: "#fafafb",
    cssVar: compiledTokens.card,
    group: "surface",
  },
  {
    name: "elevated",
    dark: "#202025",
    light: "#f0f0f3",
    cssVar: compiledTokens.elevated,
    group: "surface",
  },
  {
    name: "hover",
    dark: "#1c1c21",
    light: "#ededf1",
    cssVar: compiledTokens.hover,
    group: "surface",
  },
  {
    name: "border",
    dark: "#26262c",
    light: "#e2e2e8",
    cssVar: compiledTokens.border,
    group: "border",
  },
  {
    name: "borderStrong",
    dark: "#34343d",
    light: "#c8c8d2",
    cssVar: compiledTokens.borderStrong,
    group: "border",
  },
  { name: "text", dark: "#ececef", light: "#141418", cssVar: compiledTokens.text, group: "text" },
  {
    name: "textMuted",
    dark: "#8b8b93",
    light: "#585862",
    cssVar: compiledTokens.textMuted,
    group: "text",
  },
  {
    name: "textFaint",
    dark: "#63636b",
    light: "#8b8b96",
    cssVar: compiledTokens.textFaint,
    group: "text",
  },
  {
    name: "accent",
    dark: "#60a5fa",
    light: "#2563eb",
    cssVar: compiledTokens.accent,
    group: "semantic",
  },
  {
    name: "emerald",
    dark: "#4ade80",
    light: "#16a34a",
    cssVar: compiledTokens.emerald,
    group: "semantic",
  },
  {
    name: "rose",
    dark: "#f87171",
    light: "#dc2626",
    cssVar: compiledTokens.rose,
    group: "semantic",
  },
  {
    name: "amber",
    dark: "#fbbf24",
    light: "#d97706",
    cssVar: compiledTokens.amber,
    group: "semantic",
  },
  {
    name: "violet",
    dark: "#c084fc",
    light: "#7c3aed",
    cssVar: compiledTokens.violet,
    group: "semantic",
  },
  {
    name: "diffAddBg",
    dark: "#11251a",
    light: "#eafaf0",
    cssVar: compiledTokens.diffAddBg,
    group: "diff",
  },
  {
    name: "diffAddBar",
    dark: "#22c55e",
    light: "#16a34a",
    cssVar: compiledTokens.diffAddBar,
    group: "diff",
  },
  {
    name: "diffDelBg",
    dark: "#2a1518",
    light: "#fef2f2",
    cssVar: compiledTokens.diffDelBg,
    group: "diff",
  },
  {
    name: "diffDelBar",
    dark: "#ef4444",
    light: "#dc2626",
    cssVar: compiledTokens.diffDelBar,
    group: "diff",
  },
];

export type RuneStatus = "success" | "running" | "failure" | "pending" | "muted";

export const StatusDot = <Msg>(h: Html.H<Msg>, status: RuneStatus): RuneNode<Msg> => {
  const tone =
    status === "success"
      ? compiledStyles.statusDotSuccess
      : status === "running"
        ? compiledStyles.statusDotRunning
        : status === "failure"
          ? compiledStyles.statusDotFailure
          : status === "pending"
            ? compiledStyles.statusDotPending
            : compiledStyles.statusDotMuted;
  return h.span
    .class(sxClass(compiledStyles.statusDot, tone))
    .attr("aria-label", status)
    .attr("data-status", status);
};

export const LetterBadge = <Msg>(h: Html.H<Msg>, letter: string): RuneNode<Msg> =>
  h.span.class(sxClass(compiledStyles.letterBadge)).children(letter.slice(0, 2).toUpperCase());

export interface WorkspaceTabItem {
  readonly label: string;
  readonly href: string;
  readonly badge?: string | undefined;
  readonly active?: boolean | undefined;
  readonly status?: RuneStatus | undefined;
  /** Drop this tab on phones (e.g. when the page header already shows it). */
  readonly hideOnMobile?: boolean | undefined;
}

export interface WorkspaceBarProps<Msg = never> {
  readonly brand?: string | undefined;
  readonly brandHref?: string | undefined;
  readonly tabs: ReadonlyArray<WorkspaceTabItem>;
  readonly right?: ReadonlyArray<RuneNode<Msg> | undefined> | undefined;
  readonly showZooLink?: boolean | undefined;
  readonly zooActive?: boolean | undefined;
}

export const WorkspaceBar = <Msg>(h: Html.H<Msg>, props: WorkspaceBarProps<Msg>): RuneNode<Msg> => {
  const showZoo = props.showZooLink ?? true;
  return h.header.class(sxClass(compiledStyles.workspaceBar)).children(
    h.div.class(sxClass(compiledStyles.workspaceLeft)).children(
      props.brand
        ? h.a
            .class(sxClass(compiledStyles.workspaceTab, compiledStyles.workspaceBrand))
            .attr("href", props.brandHref ?? "/")
            .attr("aria-label", props.brand)
            .children(
              LetterBadge(h, props.brand[0] ?? "F"),
              h.span.class(x("workspaceBrandText")).children(props.brand),
            )
        : undefined,
      ...props.tabs.map((tab) =>
        h.a
          .class(
            sxClass(
              compiledStyles.workspaceTab,
              tab.active ? compiledStyles.workspaceTabActive : undefined,
              tab.hideOnMobile ? compiledStyles.mobileHidden : undefined,
            ),
          )
          .attr("href", tab.href)
          .children(
            tab.badge ? LetterBadge(h, tab.badge) : undefined,
            tab.status ? StatusDot(h, tab.status) : undefined,
            h.span.children(tab.label),
          ),
      ),
    ),
    h.div.class(sxClass(compiledStyles.workspaceRight)).children(
      ...(props.right ?? []),
      ThemeToggle(h),
      showZoo
        ? h.a
            .class(
              sxClass(
                compiledStyles.workspaceTab,
                props.zooActive ? compiledStyles.workspaceTabActive : undefined,
                compiledStyles.mobileHidden,
              ),
            )
            .attr("href", "/ui")
            .children(h.span.children("UI Zoo"))
        : undefined,
    ),
  );
};

// ── Theme ────────────────────────────────────────────────────────

/** Runs in <head> before paint so a pinned theme never flashes. */
export const THEME_BOOT_SCRIPT = `(function(){try{var t=localStorage.getItem("ef-theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t);}catch(e){}})();`;

/** Delegated handler for every [data-theme-toggle] button. */
export const THEME_TOGGLE_SCRIPT = `(function(){var root=document.documentElement;var mq=window.matchMedia?window.matchMedia("(prefers-color-scheme: light)"):null;function current(){var t=root.getAttribute("data-theme");if(t==="light"||t==="dark")return t;return mq&&mq.matches?"light":"dark";}function sync(){var next=current()==="light"?"dark":"light";document.querySelectorAll("[data-theme-toggle]").forEach(function(b){b.setAttribute("aria-label","Switch to "+next+" theme");b.setAttribute("title","Switch to "+next+" theme");b.textContent=next==="light"?"Light":"Dark";});}document.addEventListener("click",function(ev){var el=ev.target;var btn=el&&el.closest?el.closest("[data-theme-toggle]"):null;if(!btn)return;var next=current()==="light"?"dark":"light";root.setAttribute("data-theme",next);try{localStorage.setItem("ef-theme",next);}catch(e){}sync();});if(mq&&mq.addEventListener)mq.addEventListener("change",sync);sync();})();`;

export const ThemeToggle = <Msg>(h: Html.H<Msg>): RuneNode<Msg> =>
  h.button
    .class(x("navLink"))
    .attr("type", "button")
    .attr("id", "theme-toggle")
    .attr("data-theme-toggle", "true")
    .attr("aria-label", "Toggle color theme")
    .children("Theme");

export interface PanelCardProps<Msg = never> {
  readonly title?: string | undefined;
  /** Custom header content (replaces `title`) — e.g. author + badge. */
  readonly header?: RuneNode<Msg> | ReadonlyArray<RuneNode<Msg> | undefined> | undefined;
  readonly id?: string | undefined;
  readonly headerRight?: RuneNode<Msg> | undefined;
  readonly body?: RuneNode<Msg> | ReadonlyArray<RuneNode<Msg> | undefined> | undefined;
  readonly noPadding?: boolean | undefined;
  readonly className?: string | undefined;
}

const toNodeArray = <Msg>(
  input: RuneNode<Msg> | ReadonlyArray<RuneNode<Msg> | undefined> | undefined,
): ReadonlyArray<RuneNode<Msg> | undefined> => {
  if (input === undefined) return [];
  return Array.isArray(input)
    ? (input as ReadonlyArray<RuneNode<Msg> | undefined>)
    : [input as RuneNode<Msg>];
};

export const PanelCard = <Msg>(h: Html.H<Msg>, props: PanelCardProps<Msg>): RuneNode<Msg> => {
  const bodyChildren = toNodeArray(props.body);
  const section = h.section.class(joinClasses(sxClass(compiledStyles.panelCard), props.className));
  return (props.id ? section.attr("id", props.id) : section).children(
    props.title || props.header || props.headerRight
      ? h.div
          .class(sxClass(compiledStyles.panelHeader))
          .children(
            props.header
              ? h.div.class(x("inlineRow")).children(...toNodeArray(props.header))
              : props.title
                ? h.span.children(props.title)
                : h.span,
            props.headerRight,
          )
      : undefined,
    props.noPadding
      ? h.div.children(...bodyChildren)
      : h.div.class(sxClass(compiledStyles.panelBody)).children(...bodyChildren),
  );
};

export interface SplitPaneProps<Msg = never> {
  readonly sidebar: ReadonlyArray<RuneNode<Msg> | undefined> | RuneNode<Msg>;
  readonly main: ReadonlyArray<RuneNode<Msg> | undefined> | RuneNode<Msg>;
  readonly className?: string | undefined;
}

export const SplitPane = <Msg>(h: Html.H<Msg>, props: SplitPaneProps<Msg>): RuneNode<Msg> => {
  const sidebarNodes = toNodeArray(props.sidebar);
  const mainNodes = toNodeArray(props.main);
  return h.div
    .class(joinClasses("rune-split-pane", sxClass(compiledStyles.splitPane), props.className))
    .children(
      h.aside.class(sxClass(compiledStyles.splitSidebar)).children(...sidebarNodes),
      h.div.class(sxClass(compiledStyles.splitMain)).children(...mainNodes),
    );
};

export interface CheckRowItem {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly status: RuneStatus;
  readonly meta?: string | undefined;
  readonly href?: string | undefined;
}

export interface ChecksCardProps {
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
  readonly checks: ReadonlyArray<CheckRowItem>;
}

export const ChecksCard = <Msg>(h: Html.H<Msg>, props: ChecksCardProps): RuneNode<Msg> => {
  const rows = props.checks.map((check) => {
    const content = [
      h.span.class(sxClass(compiledStyles.checksDotWrap)).children(StatusDot(h, check.status)),
      h.div
        .class(sxClass(compiledStyles.checksBody))
        .children(
          h.span.class(sxClass(compiledStyles.checksTitle)).children(check.title),
          check.subtitle
            ? h.span.class(sxClass(compiledStyles.checksSubtitle)).children(check.subtitle)
            : undefined,
        ),
      check.meta
        ? h.span.class(sxClass(compiledStyles.checksMeta)).children(check.meta)
        : undefined,
    ];
    return check.href
      ? h.a
          .class(sxClass(compiledStyles.checksRow))
          .attr("href", check.href)
          .children(...content)
      : h.div.class(sxClass(compiledStyles.checksRow)).children(...content);
  });

  return PanelCard(h, {
    title: props.title ?? "Checks",
    headerRight: props.summary
      ? h.span.class(sxClass(compiledStyles.checksMeta)).children(props.summary)
      : undefined,
    noPadding: true,
    body: h.div.class(sxClass(compiledStyles.checksList)).children(...rows),
  });
};

export interface FileTreeItem {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "dir";
  readonly depth?: number | undefined;
  readonly href?: string | undefined;
  readonly active?: boolean | undefined;
  readonly status?: "A" | "M" | "D" | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
}

export interface FileTreeProps {
  readonly title?: string | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly items: ReadonlyArray<FileTreeItem>;
  readonly filterPlaceholder?: string | undefined;
  readonly showFilter?: boolean | undefined;
}

const getExtBadge = (filename: string): string => {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".tsx")) return "TSX";
  if (lower.endsWith(".ts")) return "TS";
  if (lower.endsWith(".json")) return "JSON";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "YML";
  if (lower.endsWith(".md")) return "MD";
  if (lower.endsWith(".css")) return "CSS";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "JS";
  if (lower.endsWith(".sh")) return "SH";
  const dot = lower.lastIndexOf(".");
  if (dot > 0 && lower.length - dot - 1 <= 4) {
    return lower.slice(dot + 1).toUpperCase();
  }
  return "FILE";
};

export const FileTree = <Msg>(h: Html.H<Msg>, props: FileTreeProps): RuneNode<Msg> => {
  const showDiffStat = props.additions !== undefined || props.deletions !== undefined;
  const headerRight = showDiffStat
    ? h.span
        .class(sxClass(compiledStyles.diffStat))
        .children(
          h.span.class(sxClass(compiledStyles.diffStatAdd)).children(`+${props.additions ?? 0}`),
          h.span.class(sxClass(compiledStyles.diffStatDel)).children(`-${props.deletions ?? 0}`),
        )
    : undefined;

  const rows = props.items.map((item) => {
    const depth = item.depth ?? 0;
    const indentPx = 8 + depth * 14;
    const statusClass =
      item.status === "A"
        ? compiledStyles.fileStatusAdded
        : item.status === "M"
          ? compiledStyles.fileStatusModified
          : item.status === "D"
            ? compiledStyles.fileStatusDeleted
            : undefined;
    const rowChildren = [
      h.span
        .class(sxClass(compiledStyles.fileTreeChevron))
        .children(item.kind === "dir" ? (item.href ? "▸" : "▾") : ""),
      item.kind === "file"
        ? h.span.class(sxClass(compiledStyles.fileExtBadge)).children(getExtBadge(item.name))
        : undefined,
      h.span.class(sxClass(compiledStyles.fileTreeName)).children(item.name),
      item.status
        ? h.span.class(sxClass(compiledStyles.fileStatusMarker, statusClass)).children(item.status)
        : undefined,
    ];
    const rowClass = sxClass(
      compiledStyles.fileTreeRow,
      item.href ? compiledStyles.fileTreeRowHover : undefined,
      item.active ? compiledStyles.fileTreeRowActive : undefined,
    );
    return item.href
      ? h.a
          .class(rowClass)
          .attr("href", item.href)
          .attr("data-file-path", item.path)
          .attr("style", `padding-left:${indentPx}px`)
          .children(...rowChildren)
      : h.div
          .class(rowClass)
          .attr("data-file-path", item.path)
          .attr("style", `padding-left:${indentPx}px`)
          .children(...rowChildren);
  });

  return PanelCard(h, {
    title: props.title ?? "Files",
    headerRight,
    noPadding: true,
    body: [
      props.showFilter === false
        ? undefined
        : h.div.class(sxClass(compiledStyles.fileFilterWrap)).children(
            h.input
              .class(sxClass(compiledStyles.fileFilterInput))
              .attr("type", "search")
              .attr("placeholder", props.filterPlaceholder ?? "Filter files")
              .attr("aria-label", "Filter files")
              .attr(
                "oninput",
                "const q=this.value.toLowerCase();const list=this.closest('section').querySelector('[data-file-tree-list]');if(list){for(const el of list.children){const p=(el.getAttribute('data-file-path')||'').toLowerCase();el.style.display=p.includes(q)?'':'none';}}",
              ),
          ),
      h.div
        .class(sxClass(compiledStyles.fileTreeList))
        .attr("data-file-tree-list", "true")
        .children(...rows),
    ],
  });
};

export interface DagNodeItem {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string | undefined;
  readonly status: RuneStatus;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
}

export interface DagCardProps {
  readonly title?: string | undefined;
  readonly nodes: ReadonlyArray<DagNodeItem>;
}

// SVG presentation attributes can't read CSS variables, so token colors go in `style`.
const statusTokenColor = (status: RuneStatus): string => {
  switch (status) {
    case "success":
      return compiledTokens.emerald;
    case "running":
      return compiledTokens.accent;
    case "failure":
      return compiledTokens.rose;
    case "pending":
      return compiledTokens.amber;
    case "muted":
      return compiledTokens.textFaint;
  }
};

export const DagCard = <Msg>(h: Html.H<Msg>, props: DagCardProps): RuneNode<Msg> => {
  const nodeW = 164;
  const nodeH = 52;
  const colGap = 48;
  const rowGap = 18;
  const padX = 16;
  const padY = 16;

  // Compute topological column per node
  const colById = new Map<string, number>();
  const computeCol = (node: DagNodeItem, visited = new Set<string>()): number => {
    const cached = colById.get(node.id);
    if (cached !== undefined) return cached;
    if (visited.has(node.id)) return 0;
    visited.add(node.id);
    const deps = node.dependsOn ?? [];
    if (deps.length === 0) {
      colById.set(node.id, 0);
      return 0;
    }
    let maxDepCol = 0;
    for (const depId of deps) {
      const depNode = props.nodes.find((n) => n.id === depId);
      if (depNode) {
        maxDepCol = Math.max(maxDepCol, computeCol(depNode, visited) + 1);
      }
    }
    colById.set(node.id, maxDepCol);
    return maxDepCol;
  };

  for (const node of props.nodes) {
    computeCol(node);
  }

  // Group nodes by column
  const columns = new Map<number, Array<DagNodeItem>>();
  for (const node of props.nodes) {
    const col = colById.get(node.id) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(node);
    columns.set(col, list);
  }

  const maxCol = Math.max(0, ...Array.from(columns.keys()));
  const maxRows = Math.max(1, ...Array.from(columns.values()).map((c) => c.length));
  const svgW = padX * 2 + (maxCol + 1) * nodeW + maxCol * colGap;
  const svgH = padY * 2 + maxRows * nodeH + (maxRows - 1) * rowGap;

  const posById = new Map<string, { readonly x: number; readonly y: number }>();
  for (const [col, list] of columns) {
    list.forEach((node, rowIdx) => {
      const x = padX + col * (nodeW + colGap);
      const y = padY + rowIdx * (nodeH + rowGap);
      posById.set(node.id, { x, y });
    });
  }

  // Build SVG edges
  const edges: Array<RuneNode<Msg>> = [];
  for (const node of props.nodes) {
    const targetPos = posById.get(node.id);
    if (!targetPos) continue;
    for (const depId of node.dependsOn ?? []) {
      const srcPos = posById.get(depId);
      if (!srcPos) continue;
      const x1 = srcPos.x + nodeW;
      const y1 = srcPos.y + nodeH / 2;
      const x2 = targetPos.x;
      const y2 = targetPos.y + nodeH / 2;
      const midX = (x1 + x2) / 2;
      edges.push(
        h.path
          .attr("d", `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`)
          .attr("fill", "none")
          .attr("style", `stroke:${compiledTokens.borderStrong}`)
          .attr("stroke-width", "1.5")
          .attr("marker-end", "url(#rune-dag-arrow)"),
      );
    }
  }

  const nodeShapes: Array<RuneNode<Msg>> = [];
  for (const node of props.nodes) {
    const pos = posById.get(node.id);
    if (!pos) continue;
    const dotColor = statusTokenColor(node.status);
    nodeShapes.push(
      h.rect
        .attr("x", String(pos.x))
        .attr("y", String(pos.y))
        .attr("width", String(nodeW))
        .attr("height", String(nodeH))
        .attr("rx", "8")
        .attr("style", `fill:${compiledTokens.card};stroke:${compiledTokens.border}`)
        .attr("stroke-width", "1"),
      h.rect
        .attr("x", String(pos.x + 12))
        .attr("y", String(pos.y + 15))
        .attr("width", "6")
        .attr("height", "6")
        .attr("rx", "1.5")
        .attr("style", `fill:${dotColor}`),
      h.svgText
        .attr("x", String(pos.x + 25))
        .attr("y", String(pos.y + 22))
        .attr("style", `fill:${compiledTokens.text};font-family:${compiledTokens.fontSans}`)
        .attr("font-size", "12")
        .attr("font-weight", "600")
        .children(node.label),
    );
    if (node.subtitle) {
      nodeShapes.push(
        h.svgText
          .attr("x", String(pos.x + 25))
          .attr("y", String(pos.y + 39))
          .attr("style", `fill:${compiledTokens.textMuted};font-family:${compiledTokens.fontSans}`)
          .attr("font-size", "10.5")
          .children(node.subtitle),
      );
    }
  }

  const svg = h.svg
    .attr("width", String(svgW))
    .attr("height", String(svgH))
    .attr("viewBox", `0 0 ${svgW} ${svgH}`)
    .attr("role", "img")
    .attr("aria-label", props.title ?? "Workflow DAG")
    .children(
      h.defs.children(
        h.marker
          .attr("id", "rune-dag-arrow")
          .attr("viewBox", "0 0 10 10")
          .attr("refX", "8")
          .attr("refY", "5")
          .attr("markerWidth", "6")
          .attr("markerHeight", "6")
          .attr("orient", "auto-start-reverse")
          .children(
            h.path
              .attr("d", "M 0 1 L 8 5 L 0 9 z")
              .attr("style", `fill:${compiledTokens.textFaint}`),
          ),
      ),
      ...edges,
      ...nodeShapes,
    );

  return PanelCard(h, {
    title: props.title ?? "Workflow DAG",
    noPadding: true,
    body: h.div.class(sxClass(compiledStyles.dagCanvasWrap)).children(svg),
  });
};

export type BadgeTone = "default" | "accent" | "success" | "danger" | "warning" | "violet";

export interface BadgeProps {
  readonly label: string;
  readonly tone?: BadgeTone | undefined;
  readonly mono?: boolean | undefined;
  readonly dot?: RuneStatus | undefined;
  readonly href?: string | undefined;
  readonly title?: string | undefined;
  readonly id?: string | undefined;
}

export const Badge = <Msg>(h: Html.H<Msg>, props: BadgeProps): RuneNode<Msg> => {
  const toneStyle =
    props.tone === "accent"
      ? compiledStyles.badgeAccent
      : props.tone === "success"
        ? compiledStyles.badgeSuccess
        : props.tone === "danger"
          ? compiledStyles.badgeDanger
          : props.tone === "warning"
            ? compiledStyles.badgeWarning
            : props.tone === "violet"
              ? compiledStyles.badgeViolet
              : undefined;
  const cls = sxClass(
    compiledStyles.badge,
    toneStyle,
    props.mono ? compiledStyles.badgeMono : undefined,
  );
  let el = (props.href ? h.a.attr("href", props.href) : h.span)
    .class(cls)
    .attr("data-tone", props.tone ?? "default");
  if (props.title) el = el.attr("title", props.title);
  if (props.id) el = el.attr("id", props.id);
  return el.children(props.dot ? StatusDot(h, props.dot) : undefined, props.label);
};

export interface ButtonProps {
  readonly label: string;
  readonly variant?: "primary" | "secondary" | "ghost" | "danger" | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly href?: string | undefined;
  readonly type?: "button" | "submit" | "reset" | undefined;
  readonly onClick?: string | undefined;
  readonly name?: string | undefined;
  readonly value?: string | undefined;
}

export const Button = <Msg>(h: Html.H<Msg>, props: ButtonProps): RuneNode<Msg> => {
  const variantStyle =
    props.variant === "primary"
      ? compiledStyles.buttonPrimary
      : props.variant === "ghost"
        ? compiledStyles.buttonGhost
        : props.variant === "danger"
          ? compiledStyles.buttonDanger
          : undefined;
  const cls = sxClass(
    compiledStyles.button,
    variantStyle,
    props.size === "sm" ? compiledStyles.buttonSm : undefined,
  );
  if (props.href) {
    return h.a.class(cls).attr("href", props.href).children(props.label);
  }
  let btn = h.button.class(cls).attr("type", props.type ?? "button");
  if (props.onClick) btn = btn.attr("onclick", props.onClick);
  if (props.name) btn = btn.attr("name", props.name);
  if (props.value !== undefined) btn = btn.attr("value", props.value);
  return btn.children(props.label);
};

export interface ToolbarTab {
  readonly label: string;
  readonly href?: string | undefined;
  readonly active?: boolean | undefined;
  readonly onClick?: string | undefined;
  readonly dataValue?: string | undefined;
}

export interface ToolbarProps<Msg = never> {
  readonly left?: RuneNode<Msg> | ReadonlyArray<RuneNode<Msg> | undefined> | undefined;
  readonly tabs?: ReadonlyArray<ToolbarTab> | undefined;
  readonly right?: RuneNode<Msg> | ReadonlyArray<RuneNode<Msg> | undefined> | undefined;
  /** Hide the segmented tabs below 640px (e.g. Split/Unified, which is forced to unified there). */
  readonly hideTabsOnMobile?: boolean | undefined;
}

/** Class strings for toolbar tabs, so inline scripts can move the active state. */
export const toolbarTabClasses = (): { readonly active: string; readonly inactive: string } => ({
  active: x("toolbarTab", "toolbarTabActive"),
  inactive: x("toolbarTab"),
});

export const Toolbar = <Msg>(h: Html.H<Msg>, props: ToolbarProps<Msg>): RuneNode<Msg> => {
  const leftNodes = toNodeArray(props.left);
  const rightNodes = toNodeArray(props.right);
  return h.div.class(sxClass(compiledStyles.toolbar)).children(
    h.div.class(sxClass(compiledStyles.toolbarLeft)).children(...leftNodes),
    h.div.class(sxClass(compiledStyles.toolbarRight)).children(
      props.tabs && props.tabs.length > 0
        ? h.div.class(x("toolbarGroup", props.hideTabsOnMobile && "mobileHidden")).children(
            ...props.tabs.map((tab) => {
              const cls = sxClass(
                compiledStyles.toolbarTab,
                tab.active ? compiledStyles.toolbarTabActive : undefined,
              );
              if (tab.href) {
                return h.a.class(cls).attr("href", tab.href).children(tab.label);
              }
              let el = h.button.class(cls).attr("type", "button");
              if (tab.dataValue) {
                el = el
                  .attr("data-toolbar-value", tab.dataValue)
                  .attr("aria-pressed", tab.active === true ? "true" : "false");
              }
              if (tab.onClick) el = el.attr("onclick", tab.onClick);
              return el.children(tab.label);
            }),
          )
        : undefined,
      rightNodes.length > 0 ? h.div.children(...rightNodes) : undefined,
    ),
  );
};

export interface TerminalLineItem {
  readonly lineNumber?: number | undefined;
  readonly text: string;
  readonly level?: "info" | "error" | undefined;
}

export interface TerminalProps {
  readonly title?: string | undefined;
  readonly status?: RuneStatus | undefined;
  readonly lines: ReadonlyArray<TerminalLineItem | string>;
  readonly id?: string | undefined;
}

export const Terminal = <Msg>(h: Html.H<Msg>, props: TerminalProps): RuneNode<Msg> => {
  const normalized = props.lines.map((line, idx) =>
    typeof line === "string"
      ? { lineNumber: idx + 1, text: line, level: "info" as const }
      : { lineNumber: line.lineNumber ?? idx + 1, text: line.text, level: line.level ?? "info" },
  );
  const bodyEl = h.pre.class(sxClass(compiledStyles.terminalBody));
  const bodyWithId = props.id ? bodyEl.attr("id", props.id) : bodyEl;

  return h.div
    .class(sxClass(compiledStyles.terminal))
    .children(
      h.div
        .class(sxClass(compiledStyles.terminalHeader))
        .children(
          h.span.children(props.title ?? "Output"),
          props.status ? StatusDot(h, props.status) : undefined,
        ),
      bodyWithId.children(
        ...normalized.map((line) =>
          h.div
            .class(sxClass(compiledStyles.terminalLine))
            .children(
              h.span
                .class(sxClass(compiledStyles.terminalLineNum))
                .children(String(line.lineNumber)),
              h.span
                .class(
                  sxClass(
                    line.level === "error"
                      ? compiledStyles.terminalError
                      : compiledStyles.terminalText,
                  ),
                )
                .children(line.text),
            ),
        ),
      ),
    );
};

// ── Page-level building blocks ───────────────────────────────────

export interface PageHeaderProps<Msg = never> {
  readonly title: string;
  /** Rendered muted before the title, e.g. "#12". */
  readonly number?: string | undefined;
  readonly meta?: ReadonlyArray<RuneNode<Msg> | undefined> | undefined;
  readonly actions?: ReadonlyArray<RuneNode<Msg> | undefined> | undefined;
}

export const PageHeader = <Msg>(h: Html.H<Msg>, props: PageHeaderProps<Msg>): RuneNode<Msg> =>
  h.div
    .class(x("pageHead"))
    .children(
      h.div
        .class(x("pageHeadMain"))
        .children(
          h.h2
            .class(x("pageTitle"))
            .children(
              props.number
                ? h.span.class(x("pageTitleNumber")).children(`${props.number} `)
                : undefined,
              props.title,
            ),
          props.meta && props.meta.length > 0
            ? h.div.class(x("inlineRow")).children(...props.meta)
            : undefined,
        ),
      props.actions && props.actions.length > 0
        ? h.div.class(x("inlineRow")).children(...props.actions)
        : undefined,
    );

export const SectionTitle = <Msg>(
  h: Html.H<Msg>,
  title: string,
  count?: number | undefined,
): RuneNode<Msg> =>
  h.h3
    .class(x("sectionTitle"))
    .children(
      title,
      count !== undefined ? h.span.class(x("sectionCount")).children(String(count)) : undefined,
    );

export interface PillLinkProps {
  readonly label: string;
  readonly href: string;
  readonly active?: boolean | undefined;
  readonly mono?: boolean | undefined;
}

export const PillLink = <Msg>(h: Html.H<Msg>, props: PillLinkProps): RuneNode<Msg> => {
  const el = h.a
    .class(x("pillLink", props.mono && "pillLinkMono", props.active && "pillLinkActive"))
    .attr("href", props.href);
  return (props.active ? el.attr("aria-current", "page") : el).children(props.label);
};

export const PillGroup = <Msg>(
  h: Html.H<Msg>,
  label: string | undefined,
  pills: ReadonlyArray<PillLinkProps>,
): RuneNode<Msg> =>
  h.div
    .class(x("inlineRow"))
    .children(
      label ? h.span.class(x("pillLabel")).children(label) : undefined,
      ...pills.map((pill) => PillLink(h, pill)),
    );

export const EmptyState = <Msg>(h: Html.H<Msg>, text: string): RuneNode<Msg> =>
  h.div.class(x("emptyState")).children(text);

export const FormError = <Msg>(
  h: Html.H<Msg>,
  text: string | null | undefined,
): RuneNode<Msg> | undefined =>
  text ? h.div.class(x("formError")).attr("role", "alert").children(text) : undefined;

export interface FieldProps<Msg = never> {
  readonly label: string;
  readonly htmlFor: string;
  readonly control: RuneNode<Msg>;
  readonly hint?: string | undefined;
}

export const Field = <Msg>(h: Html.H<Msg>, props: FieldProps<Msg>): RuneNode<Msg> =>
  h.div
    .class(x("formGroup"))
    .children(
      h.label.class(x("formLabel")).attr("for", props.htmlFor).children(props.label),
      props.control,
      props.hint ? h.div.class(x("formHint")).children(props.hint) : undefined,
    );

/** Class names for native form controls. */
export const inputClass = (mono = false): string => x("formInput", mono && "formMono");
export const textareaClass = (mono = false): string =>
  x("formInput", "formTextarea", mono && "formMono");
export const selectClass = (): string => x("formInput");
