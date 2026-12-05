export const GITHUB_URL = "https://github.com/bjacobso/effect-forge";

/** The stack, top to bottom. Each layer is one or more packages you can use on its own. */
export const layers = [
  {
    key: "agents",
    name: "Agents",
    packages: ["@effect-forge/mcp"],
    blurb:
      "MCP server and agent SDK so coding agents can provision repos, commit, open PRs and read CI.",
    tone: "violet",
  },
  {
    key: "interfaces",
    name: "Interfaces",
    packages: ["@effect-forge/http", "@effect-forge/ui"],
    blurb: "REST API, Git Smart HTTP and LFS, plus a server-rendered UI you can keep or replace.",
    tone: "accent",
  },
  {
    key: "ecosystem",
    name: "Ecosystem",
    packages: ["@effect-forge/registry", "@effect-forge/federation"],
    blurb: "npm and OCI registries, ActivityPub and ForgeFed federation.",
    tone: "accent",
  },
  {
    key: "automation",
    name: "Automation",
    packages: ["@effect-forge/actions"],
    blurb: "Durable workflows from YAML, pluggable step runners, commit statuses, live logs.",
    tone: "emerald",
  },
  {
    key: "domain",
    name: "Forge domain",
    packages: ["@effect-forge/core"],
    blurb: "Repos, branches, pull requests, reviews, protection, RBAC, tokens, webhooks.",
    tone: "emerald",
  },
  {
    key: "git",
    name: "Git",
    packages: ["@effect-forge/git"],
    blurb: "Pure-TypeScript objects, packfiles and the Smart HTTP protocol, v1 and v2.",
    tone: "amber",
  },
  {
    key: "runtimes",
    name: "Runtimes",
    packages: ["@effect-forge/node", "@effect-forge/cloudflare"],
    blurb:
      "Adapters for Node with SQLite and the filesystem, or Workers with D1, R2 and Durable Objects.",
    tone: "amber",
  },
] as const;

export const packages = [
  {
    name: "git",
    title: "A Git engine you can read",
    body: "SHA-1 objects, packfile v2 with OFS and REF deltas, pkt-line framing, and Smart HTTP v1 and protocol v2. Storage is two small interfaces: objects and refs.",
    chips: ["packfiles", "protocol v2", "tree diffs"],
  },
  {
    name: "core",
    title: "The forge, as a domain",
    body: "Schemas and typed errors for repos, pull requests, reviews, issues, branch protection and access. Every store is a service you can replace.",
    chips: ["Schema", "typed errors", "RBAC"],
  },
  {
    name: "actions",
    title: "CI on effect/workflow",
    body: "Parses workflow YAML, runs jobs as durable workflows, reports commit statuses and streams logs over SSE. Steps run in-process, on a shell or in a remote sandbox.",
    chips: ["durable", "SSE logs", "step runners"],
  },
  {
    name: "http",
    title: "Protocols and APIs",
    body: "An Effect HttpRouter serving Git Smart HTTP, the LFS batch API and a REST API, with an auth policy you configure.",
    chips: ["Smart HTTP", "LFS", "REST"],
  },
  {
    name: "ui",
    title: "A UI that renders anywhere",
    body: "Server-rendered with effect/ui and compiled StyleX: repo browser, diffs, PR review, CI runs and a design system, Workers-safe.",
    chips: ["SSR", "StyleX", "dark + light"],
  },
  {
    name: "registry",
    title: "Packages next to code",
    body: "An npm registry and an OCI Distribution v2 container registry backed by the same blob store as everything else.",
    chips: ["npm", "OCI v2"],
  },
  {
    name: "federation",
    title: "Forges that talk",
    body: "HTTP Signatures with Web Crypto, WebFinger, and ActivityPub/ForgeFed actors, inbox and outbox.",
    chips: ["ForgeFed", "WebFinger"],
  },
  {
    name: "mcp",
    title: "Agents as first-class users",
    body: "A JSON-RPC MCP server over HTTP and stdio, and a typed client. Agents provision repos, commit files, open and merge PRs, and read CI logs.",
    chips: ["MCP", "agent SDK"],
  },
  {
    name: "node",
    title: "One process, one disk",
    body: "node:sqlite stores, filesystem objects and blobs, a shell step runner and a Git CLI backend. A full forge in one Node process.",
    chips: ["SQLite", "filesystem"],
  },
  {
    name: "cloudflare",
    title: "Or the edge",
    body: "Durable Objects per repo and per run, R2 for objects and blobs, D1 for metadata, queues for CI dispatch. Runs locally in workerd.",
    chips: ["Workers", "D1", "R2", "DO"],
  },
] as const;

export const factorySteps = [
  {
    who: "Person",
    title: "Asks for a change",
    body: "A task, a follow-up or a review comment, with files attached if needed.",
  },
  {
    who: "Agent",
    title: "Works on its own branch",
    body: "Edits a clone in a sandbox, then commits as a bot, naming who asked.",
  },
  {
    who: "Forge",
    title: "Opens a change and runs CI",
    body: "The pull request is the unit of review. Checks run on every new head.",
  },
  {
    who: "Person",
    title: "Reviews and decides",
    body: "Approves or requests changes. A change request becomes the agent's next turn.",
  },
  {
    who: "Forge",
    title: "Gates the merge",
    body: "Required checks, approvals from someone else, who may merge. One rule, enforced and explained.",
  },
] as const;

export const principles = [
  {
    title: "Model the use case, not someone else's API",
    body: "Build the domain your product needs: changes, checks, a merge gate. Stay compatible where it pays, like the Git protocol, and nowhere else.",
  },
  {
    title: "Every layer is a Layer",
    body: "Each store, runner and backend is an Effect service. Swap in-memory for tests, SQLite on a box, D1 at the edge, without touching app code.",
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

export const roadmap = [
  {
    status: "In progress",
    title: "Factory API",
    body: "A small typed API for products built on a forge: changes in one call, a merge policy, a gate that explains itself, acting on behalf of people, and one event stream.",
  },
  {
    status: "Planned",
    title: "Agent harness",
    body: "Agent sessions as durable workflows: a turn prepares a workspace, runs a harness such as OpenCode, commits and updates the change. Pluggable harnesses, sandboxes and a model gateway with per-turn cost.",
  },
  {
    status: "Planned",
    title: "Agents configured in the repo",
    body: "Harness, model, setup steps, rules and MCP servers versioned next to your workflows, with triggers like a requested change.",
  },
] as const;
