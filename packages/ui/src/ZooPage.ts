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
  PanelCard,
  RUNE_TOKEN_SWATCHES,
  runeStyles,
  SplitPane,
  StatusDot,
  sxClass,
  x,
  Terminal,
  Toolbar,
  WorkspaceBar,
} from "./primitives.js";

export const ZooPagePropsSchema = Schema.Struct({
  currentUser: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ZooPageProps = typeof ZooPagePropsSchema.Type;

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

    return h.div.class(x("page")).children(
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
        right: currentUser ? [Badge(h, { label: `@${currentUser}`, mono: true })] : [],
      }),
      h.main.class(x("zooContainer")).children(
        // Hero Header
        h.section
          .class(x("zooHero"))
          .children(
            h.div.children(
              h.h1.class(x("zooHeroTitle")).children("OpenCode / Anomaly Rune Design System"),
              h.p
                .class(x("zooHeroSub"))
                .children(
                  "Dense obsidian developer chrome powered by StyleX atomic CSS and effect/ui SSR primitives — zero runtime CSS-in-JS overhead, Cloudflare Workers safe.",
                ),
            ),
            h.div
              .class(x("zooRow"))
              .children(
                Badge(h, { label: "StyleX", tone: "accent", mono: true }),
                Badge(h, { label: "effect/ui", tone: "success", mono: true }),
                Badge(h, { label: "v0.1.0", mono: true }),
              ),
          ),

        // 1. Surface & Color Token Swatches
        h.section.attr("id", "zoo-tokens").children(
          h.div
            .class(x("zooSectionHead"))
            .children(
              h.h2.class(x("zooSectionTitle")).children("Surface & Color Tokens"),
              Badge(h, { label: `${RUNE_TOKEN_SWATCHES.length} tokens`, mono: true }),
            ),
          PanelCard(h, {
            body: h.div.class(x("zooCol")).children(
              ...TOKEN_GROUPS.map((group) => {
                const swatches = RUNE_TOKEN_SWATCHES.filter((s) => s.group === group.key);
                return h.div
                  .class(x("zooCol"))
                  .children(
                    h.span.class(x("zooSectionTitle")).children(group.label),
                    h.div
                      .class(x("zooSwatchGrid"))
                      .children(
                        ...swatches.map((swatch) =>
                          h.div
                            .class(x("zooSwatch"))
                            .children(
                              h.span
                                .class(x("zooSwatchChip"))
                                .attr("style", `background:${swatch.cssVar};`),
                              h.div.children(
                                h.div.class(x("zooSwatchName")).children(swatch.name),
                                h.div
                                  .class(x("zooSwatchHex"))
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
          .class(x("zooGrid2"))
          .children(
            PanelCard(h, {
              title: "Typography Specimens",
              headerRight: Badge(h, { label: "Inter + JetBrains Mono", mono: true }),
              body: h.div
                .class(x("zooCol"))
                .children(
                  h.div.class(x("pageTitle")).children("Heading · Dense Developer Chrome"),
                  h.div.children("Body 13px · High-signal metadata, crisp 1px hairline borders."),
                  h.div
                    .class(x("muted", "small"))
                    .children("Muted 12px · Secondary labels, timestamps, and commit subtitles."),
                  h.div
                    .class(x("zooRow"))
                    .children(
                      h.code.class(x("zooMonoSample")).children("af05fba"),
                      h.code.class(x("zooMonoSample")).children("8413406"),
                      h.span.class(sxClass(runeStyles.diffStatAdd)).children("+68"),
                      h.span.class(sxClass(runeStyles.diffStatDel)).children("-6"),
                      h.code
                        .class(x("zooMonoSample"))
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
                .class(x("zooCol"))
                .children(
                  h.div
                    .class(x("zooRow"))
                    .children(
                      Button(h, { label: "Primary", variant: "primary" }),
                      Button(h, { label: "Secondary", variant: "secondary" }),
                      Button(h, { label: "Ghost", variant: "ghost" }),
                      Button(h, { label: "Danger", variant: "danger" }),
                      Button(h, { label: "Small", variant: "secondary", size: "sm" }),
                    ),
                  h.div
                    .class(x("zooRow"))
                    .children(
                      Badge(h, { label: "default" }),
                      Badge(h, { label: "accent", tone: "accent", dot: "running" }),
                      Badge(h, { label: "success", tone: "success", dot: "success" }),
                      Badge(h, { label: "warning", tone: "warning", dot: "pending" }),
                      Badge(h, { label: "danger", tone: "danger", dot: "failure" }),
                      Badge(h, { label: "merged", tone: "violet" }),
                    ),
                  h.div
                    .class(x("zooRow"))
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
                        .class(x("formInput", "zooInputWidth"))
                        .attr("type", "text")
                        .attr("placeholder", "Filter workflows or branches..."),
                    ),
                ),
            }),
          ),

        // 4. Floating Split-Pane Workspace Preview (Checks + FileTree + Split/Unified Diff)
        h.section.attr("id", "zoo-checks").children(
          h.div
            .class(x("zooSectionHead"))
            .children(
              h.h2.class(x("zooSectionTitle")).children("Floating Split-Pane Workspace Preview"),
              Badge(h, { label: "8px gutter · 2-col", mono: true }),
            ),
          SplitPane(h, {
            sidebar: h.div.class(x("stack")).children(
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
          .class(x("zooGrid2"))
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
    );
  },
});
