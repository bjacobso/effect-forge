import { highlightCodeLine } from "@effect-forge/ui";
import { Schema } from "effect";
import { Head } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";

export const LandingPagePropsSchema = Schema.Struct({});
export type LandingPageProps = typeof LandingPagePropsSchema.Type;

const GITHUB_URL = "https://github.com/bjacobso/effect-forge";
const NPM_URL = "https://www.npmjs.com/package/effect-forge";
const LIVE_CLONE_CMD = "git clone https://effect-forge.dev/demo/effect-forge.git";
const INSTALL_CMD = "pnpm add effect-forge";

const STACK_LAYERS = [
  {
    key: "agents",
    name: "Agents",
    packages: ["agents", "acp", "mcp"],
    blurb:
      "Effect AI, OpenRouter, ACP bidirectional harness, and MCP server so coding agents commit, open changes, and read CI.",
    tone: "violet",
  },
  {
    key: "interfaces",
    name: "Interfaces",
    packages: ["factory-api", "http", "ui"],
    blurb:
      "Typed Factory HttpApi, Git Smart HTTP and LFS, plus server-rendered Effect UI you can keep or replace.",
    tone: "accent",
  },
  {
    key: "ecosystem",
    name: "Ecosystem",
    packages: ["registry", "federation"],
    blurb: "npm and OCI Distribution v2 registries, HTTP Signatures, WebFinger, and federation.",
    tone: "accent",
  },
  {
    key: "automation",
    name: "Automation",
    packages: ["actions"],
    blurb:
      "Durable workflows from YAML, approval gates, secret redaction, pluggable runners, and live SSE logs.",
    tone: "emerald",
  },
  {
    key: "domain",
    name: "Forge domain",
    packages: ["core"],
    blurb:
      "Repos, branches, pull requests, reviews, merge gates, encrypted secrets, deployments, RBAC, and audit logs.",
    tone: "emerald",
  },
  {
    key: "git",
    name: "Git",
    packages: ["git"],
    blurb: "Pure-TypeScript objects, packfiles, tree diffs, and Smart HTTP protocol v1 and v2.",
    tone: "amber",
  },
  {
    key: "runtimes",
    name: "Runtimes",
    packages: ["sqlite", "node", "cloudflare"],
    blurb:
      "Shared SQLite dialect plus adapters for single-node SQLite/FS or Cloudflare Workers, D1, R2, and Durable Objects.",
    tone: "amber",
  },
] as const;

const PACKAGES = [
  {
    name: "git",
    title: "A Git engine you can read",
    body: "SHA-1 objects, packfile v2 with OFS and REF deltas, pkt-line framing, and Smart HTTP v1 and protocol v2. Storage is two small interfaces: objects and refs.",
    chips: ["packfiles", "protocol v2", "tree diffs"],
  },
  {
    name: "core",
    title: "The forge, as a domain",
    body: "Schemas and typed errors for repos, pull requests, reviews, merge gates, encrypted secrets, deployments, RBAC, and immutable audit logs.",
    chips: ["Schema", "merge gate", "secrets"],
  },
  {
    name: "sqlite",
    title: "One SQLite schema, two runtimes",
    body: "All nine metadata, collaboration, actions, factory, registry, federation, and agent stores written once against a minimal SQLite/D1 interface.",
    chips: ["node:sqlite", "Cloudflare D1", "9 stores"],
  },
  {
    name: "actions",
    title: "CI on effect/workflow",
    body: "Parses workflow YAML, runs jobs as durable workflows, enforces approval gates, redacts secrets, reports commit statuses, and streams logs over SSE.",
    chips: ["durable", "SSE logs", "step runners"],
  },
  {
    name: "factory-api",
    title: "A typed API for coding factories",
    body: "Effect HttpApi for products built on a forge: changes in one call, merge policy, self-explaining gates, delegated actors, and one resumable event stream.",
    chips: ["HttpApi", "delegation", "SSE events"],
  },
  {
    name: "agents",
    title: "Coding agent sessions",
    body: "Multi-turn agent sessions on dedicated branches with Effect AI, OpenRouter tool-calling, ACP harnesses, and a multi-runner registry.",
    chips: ["effect/ai", "OpenRouter", "multi-runner"],
  },
  {
    name: "acp",
    title: "First-party Effect ACP client",
    body: "Standalone Agent Client Protocol JSON-RPC 2.0 library with scoped transports, reverse filesystem/permission handlers, and cancellation on interrupt.",
    chips: ["ACP", "JSON-RPC 2.0", "standalone"],
  },
  {
    name: "http",
    title: "Protocols and APIs",
    body: "An Effect HttpRouter serving Git Smart HTTP, the LFS batch API, and REST endpoints with configurable auth and branch protection policies.",
    chips: ["Smart HTTP", "LFS", "REST"],
  },
  {
    name: "ui",
    title: "A UI that renders anywhere",
    body: "Server-rendered with effect/ui and compiled StyleX: repo browser, split diffs, PR review, CI runs, deployments, agent workspaces, and a /ui zoo.",
    chips: ["effect/ui", "StyleX", "Workers-safe"],
  },
  {
    name: "registry",
    title: "Packages next to code",
    body: "An npm registry and an OCI Distribution v2 container registry backed by the same pluggable blob store as everything else.",
    chips: ["npm", "OCI v2"],
  },
  {
    name: "federation",
    title: "Forges that talk",
    body: "HTTP Signatures with Web Crypto, WebFinger discovery, and ActivityPub actors, inbox, and outbox.",
    chips: ["ActivityPub", "WebFinger"],
  },
  {
    name: "mcp",
    title: "Agents as first-class users",
    body: "A JSON-RPC MCP server over HTTP and stdio, plus a typed Effect client. Agents provision repos, commit files, open and merge PRs, and read CI logs.",
    chips: ["MCP", "HTTP + stdio", "SDK"],
  },
  {
    name: "node",
    title: "One process, one disk",
    body: "node:sqlite stores, filesystem objects and blobs, host shell step runner, stdio ACP transport, and a Git CLI backend in one Node process.",
    chips: ["SQLite", "shell runner", "stdio ACP"],
  },
  {
    name: "cloudflare",
    title: "Or the edge",
    body: "Durable Objects per repo, action run, and agent session; R2 for objects and blobs; D1 for metadata; queues for async CI dispatch.",
    chips: ["Workers", "D1", "R2", "DO"],
  },
] as const;

const RUNTIMES = [
  {
    id: "memory",
    label: "Tests",
    note: "Everything in memory. Fast, isolated, no setup.",
    code: [
      'import { PureTsGitBackendLive } from "@effect-forge/git";',
      "import {",
      "  InMemoryGitObjectStoreLive,",
      "  InMemoryGitRefStoreLive,",
      '} from "@effect-forge/git";',
      "",
      "const Git = PureTsGitBackendLive.pipe(",
      "  Layer.provide(",
      "    Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive),",
      "  ),",
      ");",
    ],
  },
  {
    id: "node",
    label: "Node",
    note: "One process: node:sqlite for metadata, filesystem objects, host shell CI, and stdio ACP harnesses.",
    code: [
      "import {",
      "  makeNodeFsGitObjectStoreLayer,",
      "  makeNodeShellStepRunnerLayer,",
      "  makeNodeAcpAgentRunnerLayer,",
      '} from "@effect-forge/node";',
      "",
      'const Objects = makeNodeFsGitObjectStoreLayer("/var/forge/objects");',
      "const Runner = makeNodeShellStepRunnerLayer();",
      'const Agent = makeNodeAcpAgentRunnerLayer({ name: "claude", command: "claude" });',
    ],
  },
  {
    id: "edge",
    label: "Cloudflare",
    note: "A Durable Object per repo and agent session, objects in R2, metadata in D1, CI in-isolate or via queues.",
    code: [
      'import { makeDurableObjectGitBackendLayer } from "@effect-forge/cloudflare";',
      'import { makeOpenRouterAgentRunnerLayer } from "@effect-forge/agents";',
      "",
      "const Git = makeDurableObjectGitBackendLayer(",
      "  env.REPO_DO,       // SQLite Durable Object, one per repo",
      "  env.FORGE_OBJECTS, // R2 bucket for git objects",
      ");",
      'const Agent = makeOpenRouterAgentRunnerLayer({ apiKey: env.OPENROUTER_API_KEY, model: "anthropic/claude-sonnet-4" });',
    ],
  },
] as const;

const APP_CODE = [
  'import { Layer } from "effect";',
  'import { ForgeServiceLive } from "@effect-forge/core";',
  'import { ForgeRoutesLive } from "@effect-forge/http";',
  'import { makeForgeUiRoutes } from "@effect-forge/ui";',
  'import { ActionsRoutesLive } from "@effect-forge/actions";',
  'import { FactoryApiRoutesLive } from "@effect-forge/factory-api";',
  "",
  "// Same forge on every runtime; only the layers underneath change.",
  "const Forge = Layer.mergeAll(",
  "  ForgeRoutesLive,",
  '  makeForgeUiRoutes({ homePath: "/explore" }),',
  "  ActionsRoutesLive,",
  "  FactoryApiRoutesLive,",
  ").pipe(",
  "  Layer.provide(ForgeServiceLive),",
  "  Layer.provide(Layer.mergeAll(Git, Stores, Runner, Agent)),",
  ");",
] as const;

const LAYER_MATRIX = [
  {
    layer: "Web / API / UI",
    node: "effect/http + effect/ui + StyleX SSR",
    cloudflare: "effect/http + effect/ui + StyleX SSR (identical)",
  },
  {
    layer: "Pure-TS Git Engine",
    node: "PureTsGitBackendLive (FS objects + SQLite refs)",
    cloudflare: "PureTsGitBackendLive (R2 objects + Repo DO refs)",
  },
  {
    layer: "All 9 SQLite / D1 Stores",
    node: "node:sqlite via @effect-forge/sqlite",
    cloudflare: "Cloudflare D1 via @effect-forge/cloudflare",
  },
  {
    layer: "Actions StepRunner",
    node: "makeNodeShellStepRunnerLayer (host shell + effect/*)",
    cloudflare: "makeEffectStepRunnerLayer + ActionRunnerDO / Queue",
  },
  {
    layer: "Coding Agents",
    node: "Effect AI / OpenRouter / NodeAcpTransport (stdio)",
    cloudflare: "Effect AI / OpenRouter / AgentSessionDO + HTTP ACP",
  },
] as const;

const SHOWCASE_SLIDES = [
  {
    id: "agent-workspace",
    label: "Agent Workspace",
    src: "/screenshots/agent-workspace.png",
    liveHref: "/demo/effect-forge/agents",
    liveLabel: "Open Live Agent Workspace",
    caption:
      "Split-pane coding agent workspace with live transcript, CI checks, git changes tree, 2-column diff, and merge gate.",
  },
  {
    id: "pr-split-diff",
    label: "PR Split Diff",
    src: "/screenshots/pr-split-diff.png",
    liveHref: "/demo/effect-forge/pulls/1",
    liveLabel: "Open Live PR #1",
    caption:
      "Side-by-side split diff with syntax highlighting, inline word highlights, unified toggle, and checks sidebar.",
  },
  {
    id: "repo-browser",
    label: "Repo Browser",
    src: "/screenshots/repo-browser.png",
    liveHref: "/demo/effect-forge",
    liveLabel: "Open Live Demo Repo",
    caption:
      "Floating file tree, branch selector, rendered README markdown, and syntax-highlighted line-numbered code viewer.",
  },
  {
    id: "actions-run",
    label: "Actions & DAG",
    src: "/screenshots/actions-run.png",
    liveHref: "/demo/effect-forge/actions",
    liveLabel: "Open Live Actions",
    caption:
      "Durable Effect Workflow runs with job dependency graph, step status cards, and live SSE terminal logs.",
  },
  {
    id: "ui-zoo",
    label: "Design System Zoo",
    src: "/screenshots/ui-zoo.png",
    liveHref: "/ui",
    liveLabel: "Open Live /ui Zoo",
    caption:
      "Live /ui component catalog powered by StyleX atomic CSS and effect/ui SSR — zero runtime CSS-in-JS.",
  },
] as const;

const FACTORY_STEPS = [
  {
    who: "Person",
    tone: "who-person",
    title: "Asks for a change",
    body: "A task, a follow-up, or a review comment, with files attached if needed.",
  },
  {
    who: "Agent",
    tone: "who-agent",
    title: "Works on its own branch",
    body: "Edits a clone in a sandbox or in-isolate Effect runner, then commits on a dedicated branch.",
  },
  {
    who: "Forge",
    tone: "who-forge",
    title: "Opens a change and runs CI",
    body: "The pull request is the unit of review. Durable workflow checks run on every new head.",
  },
  {
    who: "Person",
    tone: "who-person",
    title: "Reviews and decides",
    body: "Approves or requests changes. A change request becomes the agent's next turn.",
  },
  {
    who: "Forge",
    tone: "who-forge",
    title: "Gates the merge",
    body: "Required checks, approvals from someone else, who may merge. One rule, enforced and explained.",
  },
] as const;

const PRINCIPLES = [
  {
    title: "Model the use case, not someone else's API",
    body: "Build the domain your product needs: changes, checks, a merge gate. Stay compatible where it pays, like the Git protocol, and nowhere else.",
  },
  {
    title: "Every layer is a Layer",
    body: "Each store, runner, and backend is an Effect service. Swap in-memory for tests, SQLite on a box, D1 at the edge, without touching app code.",
  },
  {
    title: "Typed from wire to disk",
    body: "Requests decode through Schema, failures are tagged errors, and a broken shape fails at the boundary with the path that broke.",
  },
  {
    title: "Small enough to own",
    body: "Pure TypeScript with no native dependencies in the core. Read it, fork a package, or replace one with your own.",
  },
] as const;

const ROADMAP = [
  {
    status: "Shipped",
    tone: "shipped",
    title: "Factory API",
    body: "A small typed Effect HttpApi for products built on a forge: changes in one call, merge policy, self-explaining gates, delegated actors, and one resumable event stream.",
  },
  {
    status: "Shipped",
    tone: "shipped",
    title: "Agent harness (Effect AI, OpenRouter & ACP)",
    body: "Multi-turn agent sessions backed by Effect AI, OpenRouter tool-calling, standalone ACP JSON-RPC 2.0 harnesses, and a multi-runner registry on Node or Cloudflare.",
  },
  {
    status: "In progress",
    tone: "progress",
    title: "Agents configured in the repo",
    body: "Harness, model, setup steps, rules, and MCP servers versioned next to your workflows, with triggers like a requested change.",
  },
] as const;

const QUICKSTART_LINES = [
  "# Clone the live demo repo straight from this Cloudflare Worker",
  LIVE_CLONE_CMD,
  "",
  "# Or run a full persistent forge locally in one minute",
  `git clone ${GITHUB_URL}.git`,
  "cd effect-forge && pnpm install && pnpm build",
  "pnpm --filter @effect-forge/local-app dev",
] as const;

const LANDING_CSS = `
:root {
  color-scheme: dark;
  --canvas: #0a0a0c;
  --panel: #111114;
  --card: #16161a;
  --elevated: #1c1c21;
  --border: #24242a;
  --border-strong: #34343d;
  --text: #ececef;
  --text-muted: #9a9aa6;
  --text-faint: #6b6b78;
  --accent: #60a5fa;
  --accent-soft: rgb(96 165 250 / 0.12);
  --emerald: #4ade80;
  --violet: #c084fc;
  --amber: #fbbf24;
  --rose: #f87171;
  --font-display: "Inter Tight", "Inter", system-ui, sans-serif;
  --font-body: "Inter", system-ui, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, "SF Mono", monospace;
  --radius: 10px;
  --radius-lg: 16px;
  --gutter: clamp(16px, 4vw, 40px);
  --max: 1180px;
}

*, *::before, *::after { box-sizing: border-box; }
html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--canvas);
  color: var(--text);
  font-family: var(--font-body);
  font-size: 16px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}
img { max-width: 100%; display: block; }
a { color: inherit; text-decoration: none; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 4px; }
code, pre { font-family: var(--font-mono); }
[id] { scroll-margin-top: 80px; }

.wrap { width: 100%; max-width: var(--max); margin: 0 auto; padding: 0 var(--gutter); }
.section { padding: clamp(72px, 10vw, 120px) 0; border-top: 1px solid var(--border); }
.mono { font-family: var(--font-mono); }

.eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-faint);
}
.eyebrow::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 2px;
  background: var(--accent);
}
.section-head { max-width: 720px; margin-bottom: clamp(36px, 5vw, 56px); }
.section-head h2 {
  font-family: var(--font-display);
  font-size: clamp(30px, 4.4vw, 48px);
  line-height: 1.08;
  letter-spacing: -0.025em;
  font-weight: 600;
  margin: 14px 0 16px;
  text-wrap: balance;
}
.section-head p {
  margin: 0;
  color: var(--text-muted);
  font-size: clamp(16px, 1.6vw, 18px);
  text-wrap: pretty;
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 44px;
  padding: 0 18px;
  border-radius: 9px;
  font-weight: 500;
  font-size: 14.5px;
  border: 1px solid var(--border-strong);
  background: var(--card);
  color: var(--text);
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, transform 0.15s;
}
.btn:hover { background: var(--elevated); border-color: #46464f; color: var(--text); }
.btn-primary { background: var(--text); color: #0a0a0c; border-color: var(--text); font-weight: 600; }
.btn-primary:hover { background: #fff; border-color: #fff; color: #0a0a0c; }
.btn-sm { height: 34px; padding: 0 12px; font-size: 13px; border-radius: 7px; }

.chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--text-muted);
  background: var(--elevated);
  border: 1px solid var(--border);
  white-space: nowrap;
}

/* ── Nav ─────────────────────────────────────────── */
.nav {
  position: sticky;
  top: 0;
  z-index: 20;
  background: rgb(10 10 12 / 0.8);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
}
.nav-inner { display: flex; align-items: center; gap: 16px; height: 64px; }
.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-family: var(--font-display);
  font-weight: 600;
  font-size: 17px;
  letter-spacing: -0.01em;
  flex-shrink: 0;
}
.brand.small { font-size: 14px; gap: 8px; }
.nav-links { display: flex; gap: 2px; margin-left: auto; }
.nav-links a {
  padding: 6px 10px;
  border-radius: 7px;
  font-size: 13.5px;
  color: var(--text-muted);
  transition: color 0.15s, background 0.15s;
}
.nav-links a:hover { color: var(--text); background: var(--card); }
.nav-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
@media (max-width: 960px) {
  .nav-links { display: none; }
  .nav-right { margin-left: auto; }
}

/* ── Hero ────────────────────────────────────────── */
.hero {
  position: relative;
  padding: clamp(52px, 8vw, 100px) 0 clamp(64px, 9vw, 112px);
  overflow: hidden;
}
.hero-glow {
  position: absolute;
  inset: -20% -10% auto;
  height: 720px;
  background:
    radial-gradient(40% 50% at 70% 30%, rgb(96 165 250 / 0.16), transparent 70%),
    radial-gradient(30% 40% at 85% 60%, rgb(192 132 252 / 0.12), transparent 70%),
    linear-gradient(rgb(255 255 255 / 0.035) 1px, transparent 1px) 0 0 / 100% 48px,
    linear-gradient(90deg, rgb(255 255 255 / 0.035) 1px, transparent 1px) 0 0 / 48px 100%;
  mask-image: radial-gradient(70% 70% at 60% 30%, #000 30%, transparent 75%);
  -webkit-mask-image: radial-gradient(70% 70% at 60% 30%, #000 30%, transparent 75%);
  pointer-events: none;
}
.hero-grid {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
  gap: clamp(36px, 5vw, 64px);
  align-items: center;
}
@media (max-width: 960px) { .hero-grid { grid-template-columns: minmax(0, 1fr); } }
.hero h1 {
  font-family: var(--font-display);
  font-size: clamp(38px, 6vw, 68px);
  line-height: 1.03;
  letter-spacing: -0.035em;
  font-weight: 600;
  margin: 16px 0 20px;
  text-wrap: balance;
}
.hero h1 em { font-style: normal; color: var(--accent); }
.lede {
  font-size: clamp(16px, 1.6vw, 18.5px);
  color: var(--text-muted);
  max-width: 580px;
  margin: 0 0 26px;
  text-wrap: pretty;
}
.hero-actions { display: flex; flex-wrap: wrap; gap: 10px; }
.cmd-bar {
  margin-top: 20px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.cmd-pill {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px 6px 12px;
  border-radius: 8px;
  background: var(--panel);
  border: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
  max-width: 100%;
}
.cmd-pill span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmd-copy {
  appearance: none;
  border: 1px solid var(--border-strong);
  background: var(--elevated);
  color: var(--text);
  border-radius: 5px;
  padding: 2px 8px;
  font-family: var(--font-mono);
  font-size: 11px;
  cursor: pointer;
}
.cmd-copy:hover { border-color: var(--accent); color: var(--accent); }
.hero-facts {
  list-style: none;
  padding: 0;
  margin: 32px 0 0;
  display: flex;
  flex-wrap: wrap;
  gap: 8px 28px;
  font-size: 14px;
  color: var(--text-faint);
}
.hero-facts strong { color: var(--text); font-weight: 500; }

/* ── 7-Layer Stack Figure ────────────────────────── */
.stack {
  margin: 0;
  background: linear-gradient(180deg, rgb(22 22 26 / 0.9), rgb(17 17 20 / 0.9));
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 14px;
  box-shadow: 0 30px 80px -30px rgb(0 0 0 / 0.8), inset 0 1px 0 rgb(255 255 255 / 0.04);
}
.stack-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 4px 6px 12px;
  font-size: 12px;
  color: var(--text-muted);
}
.faint { color: var(--text-faint); }
.layers { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.layer {
  position: relative;
  padding: 11px 14px 11px 18px;
  border-radius: 9px;
  background: var(--canvas);
  border: 1px solid var(--border);
  overflow: hidden;
  animation: rise 0.6s cubic-bezier(0.2, 0.7, 0.2, 1) both;
  animation-delay: calc((6 - var(--i)) * 70ms);
  transition: border-color 0.2s, transform 0.2s, background 0.2s;
}
.layer::before {
  content: "";
  position: absolute;
  left: 0; top: 0; bottom: 0;
  width: 3px;
  background: var(--tone);
  opacity: 0.85;
}
.layer:hover { border-color: var(--border-strong); background: var(--panel); transform: translateX(4px); }
.tone-violet { --tone: var(--violet); }
.tone-accent { --tone: var(--accent); }
.tone-emerald { --tone: var(--emerald); }
.tone-amber { --tone: var(--amber); }
.layer-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.layer-name { font-family: var(--font-display); font-weight: 600; font-size: 14.5px; letter-spacing: -0.01em; }
.layer-pkgs { display: flex; gap: 5px; flex-wrap: wrap; }
.layer-pkgs code {
  font-size: 11px;
  color: var(--tone);
  background: color-mix(in srgb, var(--tone) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--tone) 22%, transparent);
  padding: 1px 7px;
  border-radius: 5px;
}
.layer-blurb { margin: 5px 0 0; font-size: 12.5px; line-height: 1.45; color: var(--text-muted); }
@keyframes rise {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: none; }
}

/* ── Packages ────────────────────────────────────── */
.pkg-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); gap: 12px; }
.pkg {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 24px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: background 0.2s, border-color 0.2s;
}
.pkg:hover { background: var(--card); border-color: var(--border-strong); }
.pkg-name { font-size: 12.5px; color: var(--accent); }
.pkg h3 { margin: 4px 0 0; font-family: var(--font-display); font-size: 18.5px; font-weight: 600; letter-spacing: -0.01em; }
.pkg p { margin: 0; font-size: 14px; color: var(--text-muted); flex: 1; }
.pkg-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }

/* ── Runtimes ────────────────────────────────────── */
.runtimes { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 20px; align-items: start; }
@media (max-width: 960px) { .runtimes { grid-template-columns: minmax(0, 1fr); } }
.tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 10px;
}
.tab-input { position: absolute; opacity: 0; pointer-events: none; }
.tab {
  padding: 7px 14px;
  border-radius: 8px;
  font-size: 14px;
  color: var(--text-muted);
  cursor: pointer;
  border: 1px solid transparent;
  transition: color 0.15s, background 0.15s;
}
.tab:hover { color: var(--text); }
.tab-input:checked + .tab { background: var(--elevated); color: var(--text); border-color: var(--border-strong); }
.tab-panel { display: none; flex-basis: 100%; min-width: 0; padding: 6px 4px 2px; }
#rt-memory:checked ~ .panel-memory,
#rt-node:checked ~ .panel-node,
#rt-edge:checked ~ .panel-edge { display: block; }
.tab-note { margin: 4px 4px 12px; color: var(--text-muted); font-size: 14px; }
.code-box {
  margin: 0;
  padding: 16px 18px;
  border-radius: var(--radius);
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.65;
  overflow-x: auto;
  background: #0d0d10;
  border: 1px solid var(--border);
}
.code-line { display: block; white-space: pre; }
.app-code { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; }
.app-code .code-box { border: 0; border-radius: 0; background: transparent; }
.code-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 18px;
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
  color: var(--text-muted);
}
.matrix-wrap {
  margin-top: 24px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  overflow-x: auto;
}
.matrix-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.matrix-table th, .matrix-table td { padding: 12px 18px; text-align: left; border-bottom: 1px solid var(--border); }
.matrix-table tr:last-child td { border-bottom: 0; }
.matrix-table th {
  font-family: var(--font-mono);
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-faint);
  background: var(--card);
}
.matrix-table td.mono-cell { font-family: var(--font-mono); font-size: 12.5px; color: var(--text-muted); }

/* ── Showcase ────────────────────────────────────── */
.showcase-card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  overflow: hidden;
}
.showcase-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--card);
}
.showcase-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.showcase-tab {
  appearance: none;
  background: transparent;
  color: var(--text-muted);
  border: 1px solid transparent;
  border-radius: 7px;
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: color 0.15s, background 0.15s, border-color 0.15s;
}
.showcase-tab:hover { color: var(--text); }
.showcase-tab[data-active="true"] {
  background: var(--elevated);
  color: var(--text);
  border-color: var(--border-strong);
}
.showcase-body { padding: 16px; }
.showcase-frame {
  border-radius: var(--radius);
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--canvas);
}
.showcase-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 14px;
}
.showcase-caption { margin: 0; font-size: 14px; color: var(--text-muted); }

/* ── Factory flow ────────────────────────────────── */
.flow {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 1000px) { .flow { grid-template-columns: minmax(0, 1fr); } }
.flow-step {
  position: relative;
  padding: 22px 20px 24px;
  border-radius: var(--radius-lg);
  background: var(--panel);
  border: 1px solid var(--border);
  border-top: 2px solid var(--tone);
}
.who-person { --tone: var(--accent); }
.who-agent { --tone: var(--violet); }
.who-forge { --tone: var(--emerald); }
.flow-index { font-size: 12px; color: var(--text-faint); }
.flow-who { float: right; font-size: 11.5px; color: var(--tone); text-transform: uppercase; letter-spacing: 0.08em; }
.flow-step h3 { margin: 18px 0 8px; font-family: var(--font-display); font-size: 17px; font-weight: 600; letter-spacing: -0.01em; }
.flow-step p { margin: 0; font-size: 14px; color: var(--text-muted); }

/* ── Principles ──────────────────────────────────── */
.principle-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1px;
  background: var(--border);
  border-block: 1px solid var(--border);
}
@media (max-width: 720px) { .principle-grid { grid-template-columns: minmax(0, 1fr); } }
.principle { background: var(--canvas); padding: 32px 32px 36px 0; }
.principle:nth-child(even) { padding-left: 32px; }
@media (max-width: 720px) { .principle, .principle:nth-child(even) { padding: 28px 0; } }
.principle-n { font-size: 12px; color: var(--accent); }
.principle h3 { margin: 12px 0 10px; font-family: var(--font-display); font-size: 21px; font-weight: 600; letter-spacing: -0.015em; }
.principle p { margin: 0; color: var(--text-muted); font-size: 15px; max-width: 460px; }

/* ── Roadmap ─────────────────────────────────────── */
.roadmap { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
@media (max-width: 960px) { .roadmap { grid-template-columns: minmax(0, 1fr); } }
.road {
  padding: 26px;
  border-radius: var(--radius-lg);
  border: 1px dashed var(--border-strong);
  background: linear-gradient(180deg, var(--panel), transparent);
}
.road-status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
}
.road-status::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--text-faint); }
.road-status.shipped { color: var(--emerald); }
.road-status.shipped::before { background: var(--emerald); box-shadow: 0 0 0 4px rgb(74 222 128 / 0.15); }
.road-status.progress { color: var(--amber); }
.road-status.progress::before { background: var(--amber); box-shadow: 0 0 0 4px rgb(251 191 36 / 0.15); }
.road h3 { margin: 16px 0 8px; font-family: var(--font-display); font-size: 19px; font-weight: 600; letter-spacing: -0.01em; }
.road p { margin: 0; font-size: 14.5px; color: var(--text-muted); }

/* ── CTA & Footer ────────────────────────────────── */
.cta-inner { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: clamp(32px, 5vw, 64px); align-items: center; }
@media (max-width: 960px) { .cta-inner { grid-template-columns: minmax(0, 1fr); } }
.cta h2 {
  font-family: var(--font-display);
  font-size: clamp(30px, 4.4vw, 44px);
  line-height: 1.08;
  letter-spacing: -0.025em;
  font-weight: 600;
  margin: 14px 0 14px;
  text-wrap: balance;
}
.cta p { color: var(--text-muted); margin: 0 0 28px; max-width: 480px; }
.footer { border-top: 1px solid var(--border); padding: 28px 0 40px; font-size: 14px; color: var(--text-faint); }
.footer-inner { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 24px; }
.footer-note { margin-right: auto; }
.footer a:hover { color: var(--text); }

@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
`;

const INTERACTIVE_SCRIPT = `(function(){
  document.querySelectorAll("[data-copy]").forEach(function(btn){
    btn.addEventListener("click",function(){
      var text=btn.getAttribute("data-copy")||"";
      if(navigator.clipboard&&text){navigator.clipboard.writeText(text).catch(function(){});}
      btn.textContent="Copied!";
      setTimeout(function(){btn.textContent="Copy";},1500);
    });
  });
  var tabs=document.querySelectorAll("[data-showcase-tab]");
  var img=document.getElementById("showcase-img");
  var cap=document.getElementById("showcase-caption");
  var liveBtn=document.getElementById("showcase-live-link");
  tabs.forEach(function(btn){
    btn.addEventListener("click",function(){
      tabs.forEach(function(b){b.setAttribute("data-active","false");});
      btn.setAttribute("data-active","true");
      if(img){
        img.setAttribute("src",btn.getAttribute("data-src")||"");
        img.setAttribute("alt",btn.getAttribute("data-label")||"");
      }
      if(cap){cap.textContent=btn.getAttribute("data-caption")||"";}
      if(liveBtn){
        liveBtn.setAttribute("href",btn.getAttribute("data-live-href")||"/demo/effect-forge");
        liveBtn.textContent=(btn.getAttribute("data-live-label")||"Open Live")+" ->";
      }
    });
  });
})();`;

const renderCodeLines = <Msg>(h: Html.H<Msg>, lines: ReadonlyArray<string>): View.Content<Msg> =>
  h.pre
    .class("code-box")
    .children(
      ...lines.map((line) =>
        h.span.class("code-line").children(line.length > 0 ? highlightCodeLine(h, line) : " "),
      ),
    );

export const LandingPageComponent = Html.component({
  name: "LandingPage",
  props: LandingPagePropsSchema,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title("effect-forge · Build the forge you need"),
    HtmlHead.lang("en"),
    HtmlHead.meta({
      name: "description",
      content:
        "A suite of Effect-native building blocks for building your own forge, from a pure-TypeScript Git engine to CI, registries, federation, and coding agents. Live on Cloudflare Workers.",
    }),
    HtmlHead.meta({ name: "theme-color", content: "#0a0a0c" }),
    HtmlHead.link({ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }),
    HtmlHead.link({ rel: "preconnect", href: "https://fonts.googleapis.com" }),
    HtmlHead.link({
      rel: "stylesheet",
      href: "https://fonts.googleapis.com/css2?family=Inter+Tight:wght@500;600;700&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap",
    }),
  ],
  view: (h) => {
    const firstSlide = SHOWCASE_SLIDES[0]!;

    return h.div.children(
      h.el("style", LANDING_CSS),
      // 1. Sticky Glassmorphic Header Nav
      h.header
        .class("nav")
        .children(
          h.div
            .class("wrap nav-inner")
            .children(
              h.a
                .class("brand")
                .attr("href", "/")
                .attr("aria-label", "effect-forge home")
                .children(
                  h.img
                    .attr("src", "/favicon.svg")
                    .attr("alt", "")
                    .attr("width", "26")
                    .attr("height", "26"),
                  h.span.children("effect-forge"),
                ),
              h.nav
                .class("nav-links")
                .attr("aria-label", "Sections")
                .children(
                  h.a.attr("href", "#stack").children("Stack"),
                  h.a.attr("href", "#runtimes").children("Runtimes"),
                  h.a.attr("href", "#ui").children("Live Demo"),
                  h.a.attr("href", "#factories").children("Factories"),
                  h.a.attr("href", "#roadmap").children("Roadmap"),
                ),
              h.div
                .class("nav-right")
                .children(
                  h.a.class("btn btn-sm").attr("href", "/explore").children("Explore"),
                  h.a.class("btn btn-sm").attr("href", "/ui").children("/ui"),
                  h.a
                    .class("btn btn-primary btn-sm")
                    .attr("href", "/demo/effect-forge")
                    .children("Try Live Demo"),
                  h.a.class("btn btn-sm").attr("href", GITHUB_URL).children("GitHub"),
                ),
            ),
        ),

      h.main.children(
        // 2. 2-Column Hero + Animated 7-Layer Stack
        h.section.class("hero").children(
          h.div.class("hero-glow").attr("aria-hidden", "true"),
          h.div.class("wrap hero-grid").children(
            h.div.class("hero-copy").children(
              h.span.class("eyebrow").children("Effect-native forge toolkit"),
              h.h1.children(
                "Build the forge ",
                h.em.children("you"),
                " need. From Git to coding\u00a0agents.",
              ),
              h.p
                .class("lede")
                .children(
                  "effect-forge is a suite of Effect v4 building blocks for teams who want their own forge. This site — effect-forge.dev — is itself a live running instance on Cloudflare Workers, D1, R2, and SQLite Durable Objects.",
                ),
              h.div
                .class("hero-actions")
                .children(
                  h.a
                    .class("btn btn-primary")
                    .attr("href", "/demo/effect-forge")
                    .children("Try Live Demo"),
                  h.a
                    .class("btn")
                    .attr("href", "/demo/effect-forge/agents")
                    .children("Agent Workspace"),
                  h.a.class("btn").attr("href", "#stack").children("Explore the stack"),
                ),
              h.div
                .class("cmd-bar")
                .children(
                  h.div
                    .class("cmd-pill")
                    .children(
                      h.span.children(LIVE_CLONE_CMD),
                      h.button
                        .class("cmd-copy")
                        .attr("type", "button")
                        .attr("data-copy", LIVE_CLONE_CMD)
                        .children("Copy"),
                    ),
                  h.div
                    .class("cmd-pill")
                    .children(
                      h.span.children(INSTALL_CMD),
                      h.button
                        .class("cmd-copy")
                        .attr("type", "button")
                        .attr("data-copy", INSTALL_CMD)
                        .children("Copy"),
                    ),
                ),
              h.ul
                .class("hero-facts")
                .attr("aria-label", "At a glance")
                .children(
                  h.li.children(h.strong.children("14"), " packages"),
                  h.li.children(h.strong.children("Effect v4"), " end to end"),
                  h.li.children(h.strong.children("Node"), " or ", h.strong.children("Workers")),
                ),
            ),
            h.figure
              .class("stack")
              .attr(
                "aria-label",
                "The effect-forge stack, from runtimes at the bottom to agents at the top",
              )
              .children(
                h.div
                  .class("stack-head")
                  .children(
                    h.span.class("mono").children("effect-forge"),
                    h.span.class("mono faint").children("7 layers · 14 packages"),
                  ),
                h.ol.class("layers").children(
                  ...STACK_LAYERS.map((layer, idx) =>
                    h.li
                      .class(`layer tone-${layer.tone}`)
                      .attr("style", `--i: ${idx}`)
                      .children(
                        h.div
                          .class("layer-top")
                          .children(
                            h.span.class("layer-name").children(layer.name),
                            h.span
                              .class("layer-pkgs")
                              .children(...layer.packages.map((p) => h.code.children(p))),
                          ),
                        h.p.class("layer-blurb").children(layer.blurb),
                      ),
                  ),
                ),
              ),
          ),
        ),

        // 3. The Stack — Full 14-Package Grid
        h.section
          .class("section")
          .attr("id", "stack")
          .children(
            h.div
              .class("wrap")
              .children(
                h.div
                  .class("section-head")
                  .children(
                    h.span.class("eyebrow").children("The stack"),
                    h.h2.children("Fourteen packages. Use one, or all of them."),
                    h.p.children(
                      "Each package owns one concern and depends only on the layers beneath it. Embed the Git engine in a tool, put the CI or ACP harness behind your own API, or run the full forge.",
                    ),
                  ),
                h.div
                  .class("pkg-grid")
                  .children(
                    ...PACKAGES.map((pkg) =>
                      h.article
                        .class("pkg")
                        .children(
                          h.code.class("pkg-name").children(`@effect-forge/${pkg.name}`),
                          h.h3.children(pkg.title),
                          h.p.children(pkg.body),
                          h.div
                            .class("pkg-chips")
                            .children(...pkg.chips.map((c) => h.span.class("chip").children(c))),
                        ),
                    ),
                  ),
              ),
          ),

        // 4. Runtimes
        h.section
          .class("section")
          .attr("id", "runtimes")
          .children(
            h.div.class("wrap").children(
              h.div
                .class("section-head")
                .children(
                  h.span.class("eyebrow").children("Runtimes"),
                  h.h2.children("Same forge on Node, Cloudflare, or in memory."),
                  h.p.children(
                    "Every store, Git backend, step runner, and agent runner is an Effect service. Pick the layers for your target runtime without changing a line of forge code.",
                  ),
                ),
              h.div.class("runtimes").children(
                h.div.class("tabs").children(
                  ...RUNTIMES.flatMap((rt, idx) => [
                    h.input
                      .class("tab-input")
                      .attr("type", "radio")
                      .attr("name", "runtime")
                      .attr("id", `rt-${rt.id}`)
                      .checked(idx === 0),
                    h.label.class("tab").attr("for", `rt-${rt.id}`).children(rt.label),
                  ]),
                  ...RUNTIMES.map((rt) =>
                    h.div
                      .class(`tab-panel panel-${rt.id}`)
                      .children(
                        h.p.class("tab-note").children(rt.note),
                        renderCodeLines(h, rt.code),
                      ),
                  ),
                ),
                h.div
                  .class("app-code")
                  .children(
                    h.div
                      .class("code-title")
                      .children(
                        h.span.class("mono").children("forge.ts"),
                        h.span.class("chip").children("Layer.mergeAll"),
                      ),
                    renderCodeLines(h, APP_CODE),
                  ),
              ),
              h.div
                .class("matrix-wrap")
                .children(
                  h.table
                    .class("matrix-table")
                    .children(
                      h.thead.children(
                        h.tr.children(
                          h.th.children("Layer"),
                          h.th.children("Single-Node (Node.js)"),
                          h.th.children("Cloudflare (Workers + Alchemy)"),
                        ),
                      ),
                      h.tbody.children(
                        ...LAYER_MATRIX.map((row) =>
                          h.tr.children(
                            h.td.children(h.strong.children(row.layer)),
                            h.td.class("mono-cell").children(row.node),
                            h.td.class("mono-cell").children(row.cloudflare),
                          ),
                        ),
                      ),
                    ),
                ),
            ),
          ),

        // 5. Interface & Live Demo
        h.section
          .class("section")
          .attr("id", "ui")
          .children(
            h.div.class("wrap").children(
              h.div
                .class("section-head")
                .children(
                  h.span.class("eyebrow").children("Interface & Live Demo"),
                  h.h2.children("Server-rendered with effect/ui and StyleX. Live right here."),
                  h.p.children(
                    "Inspect the real screens captured by Playwright — or click through to the live seeded demo running on this Cloudflare Worker.",
                  ),
                ),
              h.div.class("showcase-card").children(
                h.div.class("showcase-bar").children(
                  h.div.class("showcase-tabs").children(
                    ...SHOWCASE_SLIDES.map((slide, idx) =>
                      h.button
                        .class("showcase-tab")
                        .attr("type", "button")
                        .attr("data-showcase-tab", slide.id)
                        .attr("data-active", idx === 0 ? "true" : "false")
                        .attr("data-src", slide.src)
                        .attr("data-label", slide.label)
                        .attr("data-caption", slide.caption)
                        .attr("data-live-href", slide.liveHref)
                        .attr("data-live-label", slide.liveLabel)
                        .children(slide.label),
                    ),
                  ),
                  h.a
                    .class("btn btn-primary btn-sm")
                    .attr("id", "showcase-live-link")
                    .attr("href", firstSlide.liveHref)
                    .children(`${firstSlide.liveLabel} ->`),
                ),
                h.div
                  .class("showcase-body")
                  .children(
                    h.div
                      .class("showcase-frame")
                      .children(
                        h.img
                          .attr("id", "showcase-img")
                          .attr("src", firstSlide.src)
                          .attr("alt", firstSlide.label),
                      ),
                    h.div
                      .class("showcase-foot")
                      .children(
                        h.p
                          .class("showcase-caption")
                          .attr("id", "showcase-caption")
                          .children(firstSlide.caption),
                        h.a
                          .class("btn btn-sm")
                          .attr("href", "/explore")
                          .children("Explore All Repos"),
                      ),
                  ),
              ),
            ),
          ),

        // 6. Coding Factories
        h.section
          .class("section")
          .attr("id", "factories")
          .children(
            h.div
              .class("wrap")
              .children(
                h.div
                  .class("section-head")
                  .children(
                    h.span.class("eyebrow").children("Coding factories"),
                    h.h2.children("One loop for people, agents, and checks."),
                    h.p.children(
                      "Give agents their own branches, run durable CI on every push, and enforce one explicit merge gate across humans and bots.",
                    ),
                  ),
                h.ol
                  .class("flow")
                  .children(
                    ...FACTORY_STEPS.map((step, idx) =>
                      h.li
                        .class(`flow-step ${step.tone}`)
                        .children(
                          h.span
                            .class("flow-index mono")
                            .children(String(idx + 1).padStart(2, "0")),
                          h.span.class("flow-who mono").children(step.who),
                          h.h3.children(step.title),
                          h.p.children(step.body),
                        ),
                    ),
                  ),
              ),
          ),

        // 7. Principles
        h.section
          .class("section")
          .attr("id", "principles")
          .children(
            h.div
              .class("wrap")
              .children(
                h.div
                  .class("section-head")
                  .children(
                    h.span.class("eyebrow").children("Principles"),
                    h.h2.children("From first principles, not a clone."),
                    h.p.children(
                      "Forges are general by design. Yours doesn't have to be. Build exactly the domain your product needs on parts that are easy to read and replace.",
                    ),
                  ),
                h.div
                  .class("principle-grid")
                  .children(
                    ...PRINCIPLES.map((p, idx) =>
                      h.article
                        .class("principle")
                        .children(
                          h.span
                            .class("principle-n mono")
                            .children(String(idx + 1).padStart(2, "0")),
                          h.h3.children(p.title),
                          h.p.children(p.body),
                        ),
                    ),
                  ),
              ),
          ),

        // 8. Roadmap
        h.section
          .class("section")
          .attr("id", "roadmap")
          .children(
            h.div
              .class("wrap")
              .children(
                h.div
                  .class("section-head")
                  .children(
                    h.span.class("eyebrow").children("Roadmap"),
                    h.h2.children("The forge as the agent harness."),
                    h.p.children(
                      "An agent turn looks a lot like a CI job: a trigger, a workspace, a sandbox, streamed output — ending in a commit and a gated change.",
                    ),
                  ),
                h.div
                  .class("roadmap")
                  .children(
                    ...ROADMAP.map((item) =>
                      h.article
                        .class("road")
                        .children(
                          h.span.class(`road-status ${item.tone}`).children(item.status),
                          h.h3.children(item.title),
                          h.p.children(item.body),
                        ),
                    ),
                  ),
              ),
          ),

        // 9. Quickstart CTA
        h.section
          .class("section cta")
          .attr("id", "quickstart")
          .children(
            h.div
              .class("wrap cta-inner")
              .children(
                h.div.children(
                  h.span.class("eyebrow").children("Quickstart"),
                  h.h2.children("Clone live now, or run locally in a minute."),
                  h.p.children(
                    "UI, Factory HttpApi, Git over HTTP, durable CI, coding agents, registries, and federation — persisted to SQLite locally or Cloudflare D1 + R2 at the edge.",
                  ),
                  h.div
                    .class("hero-actions")
                    .children(
                      h.a
                        .class("btn btn-primary")
                        .attr("href", "/demo/effect-forge")
                        .children("Open Live Demo"),
                      h.a.class("btn").attr("href", GITHUB_URL).children("View on GitHub"),
                      h.a
                        .class("btn")
                        .attr("href", `${GITHUB_URL}/blob/main/ARCHITECTURE.md`)
                        .children("Read Architecture"),
                    ),
                ),
                h.div.children(renderCodeLines(h, QUICKSTART_LINES)),
              ),
          ),
      ),

      // Footer
      h.footer
        .class("footer")
        .children(
          h.div
            .class("wrap footer-inner")
            .children(
              h.span
                .class("brand small")
                .children(
                  h.img
                    .attr("src", "/favicon.svg")
                    .attr("alt", "")
                    .attr("width", "20")
                    .attr("height", "20"),
                  h.span.children("effect-forge"),
                ),
              h.span.class("footer-note").children("Built with Effect v4. Open source."),
              h.a.attr("href", "/demo/effect-forge").children("Live Demo"),
              h.a.attr("href", "/explore").children("Explore"),
              h.a.attr("href", "/ui").children("/ui"),
              h.a.attr("href", GITHUB_URL).children("GitHub"),
              h.a.attr("href", NPM_URL).children("npm"),
            ),
        ),
      h.el("script", INTERACTIVE_SCRIPT),
    );
  },
});
