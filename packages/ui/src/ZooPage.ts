import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import { renderDiffView } from "./DiffRenderer.js";
import {
  Badge,
  Button,
  ChecksCard,
  DagCard,
  FileTree,
  LetterBadge,
  LIGHT_THEME_CLASS,
  PanelCard,
  RUNE_TOKEN_SWATCHES,
  runeStyles,
  SplitPane,
  StatusDot,
  STYLEX_CSS,
  sxClass,
  Terminal,
  Toolbar,
  WorkspaceBar,
} from "./primitives.js";

export const ZooPagePropsSchema = Schema.Struct({
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ZooPageProps = typeof ZooPagePropsSchema.Type;

const ZOO_EXTRA_CSS = `
.zoo-shell {
  min-height: 100vh;
  background: var(--ef-canvas, #0c0c0e);
  color: var(--ef-text, #ececef);
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
}
.zoo-container {
  max-width: 1320px;
  margin: 0 auto;
  padding: 16px 20px 48px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.zoo-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 20px;
  background: var(--ef-panel, #131316);
  border: 1px solid var(--ef-border, #26262c);
  border-radius: 10px;
}
.zoo-hero-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.zoo-hero-sub {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--ef-text-muted, #8b8b93);
}
.zoo-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}
.zoo-section-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ef-text-muted, #8b8b93);
}
.zoo-swatch-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
  gap: 8px;
}
.zoo-swatch {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  background: var(--ef-card, #18181b);
  border: 1px solid var(--ef-border, #26262c);
  border-radius: 6px;
}
.zoo-swatch-chip {
  width: 24px;
  height: 24px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  flex-shrink: 0;
}
.zoo-swatch-name {
  font-size: 12px;
  font-weight: 500;
}
.zoo-swatch-hex {
  font-family: "JetBrains Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--ef-text-faint, #63636b);
}
.zoo-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.zoo-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.zoo-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.zoo-mono-sample {
  font-family: "JetBrains Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  color: var(--ef-text, #ececef);
}
.zoo-input {
  height: 30px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--ef-border, #26262c);
  background: var(--ef-canvas, #0c0c0e);
  color: var(--ef-text, #ececef);
  font-size: 12.5px;
  outline: none;
  min-width: 210px;
}
.zoo-sidebar-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
@media (max-width: 900px) {
  .zoo-grid-2 {
    grid-template-columns: 1fr;
  }
}
`;

const SAMPLE_TS_DIFF = `@@ -1,5 +1,6 @@
 import { Effect } from "effect";
+import { ActionsStore } from "./Store.js";
 
-export const runWorkflow = (id: string) =>
-  Effect.succeed({ id, status: "queued" });
+export const runWorkflow = (id: string, retries = 3) =>
+  Effect.succeed({ id, retries, status: "running" });
 
@@ -8,4 +9,5 @@
 export const finalizeRun = (id: string) => {
   // Persist final workflow state
-  return { id, ok: true };
+  return { id, ok: true, finishedAt: Date.now() };
 };`;

const ZOO_INTERACTIVE_SCRIPT = `
(function () {
  var btn = document.getElementById("theme-toggle");
  var root = document.documentElement;
  var lightClass = ${JSON.stringify(LIGHT_THEME_CLASS)};
  if (btn) {
    btn.addEventListener("click", function () {
      var isLight = root.getAttribute("data-theme") === "light";
      if (isLight) {
        root.setAttribute("data-theme", "dark");
        root.classList.remove(lightClass);
        btn.textContent = "Light theme";
      } else {
        root.setAttribute("data-theme", "light");
        root.classList.add(lightClass);
        btn.textContent = "Obsidian dark";
      }
    });
  }

  document.querySelectorAll("[data-diff-container]").forEach(function (container) {
    var splitPane = container.querySelector("[data-diff-mode='split']");
    var unifiedPane = container.querySelector("[data-diff-mode='unified']");
    container.querySelectorAll("[data-value]").forEach(function (tab) {
      tab.addEventListener("click", function (ev) {
        ev.preventDefault();
        var mode = tab.getAttribute("data-value");
        if (splitPane && unifiedPane) {
          splitPane.style.display = mode === "split" ? "" : "none";
          unifiedPane.style.display = mode === "unified" ? "" : "none";
        }
      });
    });
  });

  document.querySelectorAll("[data-file-tree-filter]").forEach(function (input) {
    input.addEventListener("input", function () {
      var q = String(input.value || "").toLowerCase();
      var tree = input.closest("[data-file-tree]");
      if (!tree) return;
      tree.querySelectorAll("[data-file-path]").forEach(function (row) {
        var path = (row.getAttribute("data-file-path") || "").toLowerCase();
        row.style.display = path.indexOf(q) !== -1 ? "" : "none";
      });
    });
  });
})();
`;

const TOKEN_GROUPS: ReadonlyArray<{
  readonly key: "surface" | "border" | "text" | "semantic" | "diff";
  readonly label: string;
}> = [
  { key: "surface", label: "Surfaces" },
  { key: "border", label: "Borders" },
  { key: "text", label: "Text" },
  { key: "semantic", label: "Semantic Status" },
  { key: "diff", label: "Diff & Gutter" },
];

/**
 * Comprehensive OpenCode / Anomaly Rune Design System Zoo (`GET /ui`).
 * Showcases all StyleX tokens, typography, controls, ChecksCard, FileTree,
 * Split & Unified DiffRenderer, Workflow DagCard, Terminal, and SplitPane.
 */
export const ZooPageComponent = Html.component({
  name: "ZooPage",
  props: ZooPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title("Design System Zoo · effect-forge"),
    HtmlHead.lang("en"),
    HtmlHead.meta({
      name: "description",
      content: "OpenCode / Anomaly Rune Design System Zoo built with effect/ui and StyleX",
    }),
  ],
  view: (h) => {
    const { currentUser } = h.props;

    return h.div.class("zoo-shell").children(
      h.el("style").children(`${STYLEX_CSS}\n${ZOO_EXTRA_CSS}`),
      WorkspaceBar(h, {
        brand: "effect-forge",
        brandHref: "/",
        showZooLink: true,
        zooActive: true,
        tabs: [
          { label: "Local", href: "/", badge: "L", status: "success" },
          { label: "HTTP", href: "/api/v1/version", badge: "H", status: "running" },
          { label: "Tests", href: "#zoo-checks", badge: "T", status: "success" },
          { label: "Queue", href: "#zoo-dag", badge: "Q", status: "pending" },
        ],
        right: [
          ...(currentUser ? [Badge(h, { label: `@${currentUser}`, mono: true })] : []),
          h.button
            .attr("id", "theme-toggle")
            .attr("type", "button")
            .class(sxClass(runeStyles.button, runeStyles.buttonSm))
            .children("Light theme"),
        ],
      }),
      h.main.class("zoo-container").children(
        // Hero Header
        h.section
          .class("zoo-hero")
          .children(
            h.div.children(
              h.h1.class("zoo-hero-title").children("OpenCode / Anomaly Rune Design System"),
              h.p
                .class("zoo-hero-sub")
                .children(
                  "Dense obsidian developer chrome powered by StyleX atomic CSS and effect/ui SSR primitives — zero runtime CSS-in-JS overhead, Cloudflare Workers safe.",
                ),
            ),
            h.div
              .class("zoo-row")
              .children(
                Badge(h, { label: "StyleX", tone: "accent", mono: true }),
                Badge(h, { label: "effect/ui", tone: "success", mono: true }),
                Badge(h, { label: "v0.1.0", mono: true }),
              ),
          ),

        // 1. Surface & Color Token Swatches
        h.section.attr("id", "zoo-tokens").children(
          h.div
            .class("zoo-section-head")
            .children(
              h.h2.class("zoo-section-title").children("Surface & Color Tokens"),
              Badge(h, { label: `${RUNE_TOKEN_SWATCHES.length} tokens`, mono: true }),
            ),
          PanelCard(h, {
            body: h.div.class("zoo-col").children(
              ...TOKEN_GROUPS.map((group) => {
                const swatches = RUNE_TOKEN_SWATCHES.filter((s) => s.group === group.key);
                return h.div
                  .class("zoo-col")
                  .children(
                    h.span.class("zoo-section-title").children(group.label),
                    h.div
                      .class("zoo-swatch-grid")
                      .children(
                        ...swatches.map((swatch) =>
                          h.div
                            .class("zoo-swatch")
                            .children(
                              h.span
                                .class("zoo-swatch-chip")
                                .attr("style", `background:${swatch.cssVar};`),
                              h.div.children(
                                h.div.class("zoo-swatch-name").children(swatch.name),
                                h.div
                                  .class("zoo-swatch-hex")
                                  .children(`${swatch.dark} / ${swatch.light}`),
                              ),
                            ),
                        ),
                      ),
                  );
              }),
            ),
          }),
        ),

        // 2. Typography Specimens & 3. Interactive Controls
        h.section
          .attr("id", "zoo-typography")
          .class("zoo-grid-2")
          .children(
            PanelCard(h, {
              title: "Typography Specimens",
              headerRight: Badge(h, { label: "Inter + JetBrains Mono", mono: true }),
              body: h.div
                .class("zoo-col")
                .children(
                  h.div
                    .attr("style", "font-size:18px;font-weight:600;letter-spacing:-0.02em;")
                    .children("Heading · Dense Developer Chrome"),
                  h.div
                    .attr("style", "font-size:13px;color:var(--ef-text,#ececef);")
                    .children("Body 13px · High-signal metadata, crisp 1px hairline borders."),
                  h.div
                    .attr("style", "font-size:12px;color:var(--ef-text-muted,#8b8b93);")
                    .children("Muted 12px · Secondary labels, timestamps, and commit subtitles."),
                  h.div
                    .class("zoo-row")
                    .children(
                      h.code.class("zoo-mono-sample").children("af05fba"),
                      h.code.class("zoo-mono-sample").children("8413406"),
                      h.span.class(sxClass(runeStyles.diffStatAdd)).children("+68"),
                      h.span.class(sxClass(runeStyles.diffStatDel)).children("-6"),
                      h.code
                        .class("zoo-mono-sample")
                        .children("pnpm --filter @effect-forge/ui build"),
                    ),
                ),
            }),
            PanelCard(h, {
              title: "Interactive Controls",
              headerRight: Toolbar(h, {
                tabs: [
                  { label: "Split", active: true, dataValue: "split" },
                  { label: "Unified", dataValue: "unified" },
                ],
              }),
              body: h.div
                .class("zoo-col")
                .children(
                  h.div
                    .class("zoo-row")
                    .children(
                      Button(h, { label: "Primary", variant: "primary" }),
                      Button(h, { label: "Secondary", variant: "secondary" }),
                      Button(h, { label: "Ghost", variant: "ghost" }),
                      Button(h, { label: "Danger", variant: "danger" }),
                      Button(h, { label: "Small", variant: "secondary", size: "sm" }),
                    ),
                  h.div
                    .class("zoo-row")
                    .children(
                      Badge(h, { label: "default" }),
                      Badge(h, { label: "accent", tone: "accent", dot: "running" }),
                      Badge(h, { label: "success", tone: "success", dot: "success" }),
                      Badge(h, { label: "warning", tone: "warning", dot: "pending" }),
                      Badge(h, { label: "danger", tone: "danger", dot: "failure" }),
                    ),
                  h.div
                    .class("zoo-row")
                    .children(
                      LetterBadge(h, "L"),
                      LetterBadge(h, "H"),
                      LetterBadge(h, "T"),
                      LetterBadge(h, "Q"),
                      StatusDot(h, "success"),
                      StatusDot(h, "running"),
                      StatusDot(h, "pending"),
                      StatusDot(h, "failure"),
                      StatusDot(h, "muted"),
                      h.input
                        .class("zoo-input")
                        .attr("type", "text")
                        .attr("placeholder", "Filter workflows or branches..."),
                    ),
                ),
            }),
          ),

        // 4. Floating Split-Pane Workspace Preview (Checks + FileTree + Split/Unified Diff)
        h.section.attr("id", "zoo-checks").children(
          h.div
            .class("zoo-section-head")
            .children(
              h.h2.class("zoo-section-title").children("Floating Split-Pane Workspace Preview"),
              Badge(h, { label: "8px gutter · 2-col", mono: true }),
            ),
          SplitPane(h, {
            sidebar: h.div.class("zoo-sidebar-stack").children(
              ChecksCard(h, {
                title: "Checks",
                summary: "2 passed · 1 running · 1 failed",
                checks: [
                  {
                    title: "14 passed",
                    subtitle: "bun test",
                    status: "success",
                    meta: "1.2s",
                  },
                  {
                    title: "first retry is immediate",
                    subtitle: "effect/workflow",
                    status: "success",
                    meta: "42ms",
                  },
                  {
                    title: "slow end-to-end test",
                    subtitle: "playwright test --project=chromium",
                    status: "running",
                    meta: "running",
                  },
                  {
                    title: "lint --deny-warnings",
                    subtitle: "oxlint packages/ui",
                    status: "failure",
                    meta: "exit 1",
                  },
                ],
              }),
              FileTree(h, {
                title: "Git changes",
                additions: 68,
                deletions: 6,
                showFilter: true,
                filterPlaceholder: "Filter files",
                items: [
                  { path: "packages", name: "packages", kind: "dir", depth: 0 },
                  { path: "packages/actions/src", name: "actions/src", kind: "dir", depth: 1 },
                  {
                    path: "packages/actions/src/Engine.ts",
                    name: "Engine.ts",
                    kind: "file",
                    depth: 2,
                    active: true,
                    status: "M",
                  },
                  {
                    path: "packages/actions/src/Store.ts",
                    name: "Store.ts",
                    kind: "file",
                    depth: 2,
                    status: "A",
                  },
                  { path: "config", name: "config", kind: "dir", depth: 0 },
                  {
                    path: "config/account.json",
                    name: "account.json",
                    kind: "file",
                    depth: 1,
                    status: "M",
                  },
                  {
                    path: ".forge/workflows/validate.yml",
                    name: "validate.yml",
                    kind: "file",
                    depth: 1,
                    status: "A",
                  },
                  {
                    path: "README.md",
                    name: "README.md",
                    kind: "file",
                    depth: 0,
                    status: "D",
                  },
                ],
              }),
            ),
            main: renderDiffView(h, {
              path: "packages/actions/src/Engine.ts",
              status: "modified",
              unifiedDiff: SAMPLE_TS_DIFF,
              defaultMode: "split",
              id: "zoo-diff",
            }),
          }),
        ),

        // 5. Workflow DAG Card & Terminal Log Stream
        h.section
          .attr("id", "zoo-dag")
          .class("zoo-grid-2")
          .children(
            DagCard(h, {
              title: "Workflow DAG",
              nodes: [
                {
                  id: "validate",
                  label: "Validate JSON",
                  subtitle: "effect/validate-json",
                  status: "success",
                },
                {
                  id: "build",
                  label: "Build",
                  subtitle: "tsdown + tsc",
                  status: "running",
                  dependsOn: ["validate"],
                },
                {
                  id: "deploy",
                  label: "Deploy",
                  subtitle: "alchemy worker",
                  status: "pending",
                  dependsOn: ["build"],
                },
              ],
            }),
            Terminal(h, {
              title: "Live Step Logs",
              status: "running",
              id: "zoo-terminal",
              lines: [
                {
                  lineNumber: 1,
                  text: "$ effect/validate-json config/account.json",
                  level: "info",
                },
                { lineNumber: 2, text: "Valid JSON: config/account.json", level: "info" },
                { lineNumber: 3, text: "$ pnpm --filter @effect-forge/ui build", level: "info" },
                {
                  lineNumber: 4,
                  text: "Compiled 84 StyleX atomic rules -> stylex.css.ts",
                  level: "info",
                },
                {
                  lineNumber: 5,
                  text: "stderr: warning: slow end-to-end test still executing...",
                  level: "error",
                },
              ],
            }),
          ),
      ),
      h.el("script").children(ZOO_INTERACTIVE_SCRIPT),
    );
  },
});
