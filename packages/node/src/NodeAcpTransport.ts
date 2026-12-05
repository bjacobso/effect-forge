import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  AcpError,
  type AcpJsonRpcMessage,
  type AcpTransportFactory,
  type AcpTransportShape,
} from "@effect-forge/acp";
import {
  AgentRunner,
  AgentRunnerError,
  type AgentRunnerShape,
  makeAcpAgentRunner,
} from "@effect-forge/agents";
import { Effect, Layer } from "effect";

export interface NodeStdioAcpTransportOptions {
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface AcpProviderPreset {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/**
 * Built-in presets for ACP-compatible CLI harnesses.
 */
export const ACP_PROVIDER_PRESETS: Readonly<Record<string, AcpProviderPreset>> = {
  claude: {
    id: "acp:claude",
    name: "ACP (Claude Code)",
    command: "claude-code-acp",
    args: [],
  },
  gemini: {
    id: "acp:gemini",
    name: "ACP (Gemini CLI)",
    command: "gemini",
    args: ["--experimental-acp"],
  },
  codex: {
    id: "acp:codex",
    name: "ACP (Codex)",
    command: "codex-acp",
    args: [],
  },
  opencode: {
    id: "acp:opencode",
    name: "ACP (OpenCode)",
    command: "opencode",
    args: ["acp"],
  },
};

/**
 * Creates a Node.js stdio `AcpTransportFactory` that spawns an ACP-capable CLI
 * harness speaking newline-delimited JSON-RPC 2.0 over stdin/stdout, with
 * `Effect.acquireRelease` cleanup (`SIGTERM` on scope exit or interruption).
 */
export const makeNodeStdioAcpTransportFactory = (
  options: NodeStdioAcpTransportOptions,
): AcpTransportFactory => {
  return (ctx) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const child = spawn(options.command, options.args ?? [], {
            cwd: ctx.cwd,
            env: {
              ...process.env,
              ...options.env,
              ...ctx.env,
            },
            stdio: ["pipe", "pipe", "pipe"],
          });

          let closed = false;
          let handler: ((message: AcpJsonRpcMessage) => Effect.Effect<void>) | undefined;
          let buffer = "";
          let dispatchChain: Promise<void> = Promise.resolve();
          const bufferedMessages: Array<AcpJsonRpcMessage> = [];

          const deliver = (msg: AcpJsonRpcMessage) => {
            const currentHandler = handler;
            if (!currentHandler) {
              bufferedMessages.push(msg);
              return;
            }
            dispatchChain = dispatchChain.then(() =>
              Effect.runPromise(currentHandler(msg)).catch(() => undefined),
            );
          };

          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => {
            buffer += chunk;
            let nlIdx = buffer.indexOf("\n");
            while (nlIdx >= 0) {
              const line = buffer.slice(0, nlIdx).trim();
              buffer = buffer.slice(nlIdx + 1);
              if (line.length > 0) {
                try {
                  const parsed = JSON.parse(line) as AcpJsonRpcMessage;
                  deliver(parsed);
                } catch {
                  // Ignore non-JSON diagnostic lines on stdout
                }
              }
              nlIdx = buffer.indexOf("\n");
            }
          });

          const closeProcess = () => {
            if (closed) return;
            closed = true;
            try {
              child.stdin.end();
            } catch {
              // Ignore already-closed stdin
            }
            if (!child.killed && child.exitCode === null) {
              child.kill("SIGTERM");
            }
          };

          child.once("exit", () => {
            closed = true;
          });

          const transport: AcpTransportShape = {
            onMessage: (fn) => {
              handler = fn;
              if (bufferedMessages.length > 0) {
                const pending = bufferedMessages.splice(0, bufferedMessages.length);
                for (const msg of pending) {
                  deliver(msg);
                }
              }
            },
            send: (message) =>
              Effect.try({
                try: () => {
                  if (closed || child.stdin.destroyed) {
                    throw new Error("ACP stdio transport is closed");
                  }
                  child.stdin.write(`${JSON.stringify(message)}\n`);
                },
                catch: (cause) =>
                  new AcpError({
                    message: `Failed to write ACP JSON-RPC message: ${cause instanceof Error ? cause.message : String(cause)}`,
                    cause,
                  }),
              }),
            close: () => Effect.sync(closeProcess),
          };

          return { transport, closeProcess };
        },
        catch: (cause) =>
          new AcpError({
            message: `Failed to spawn ACP command "${options.command}": ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      }),
      ({ closeProcess }) => Effect.sync(closeProcess),
    ).pipe(Effect.map(({ transport }) => transport));
};

const materializeAcpWorktree = async (
  workDir: string,
  files: Readonly<Record<string, string>>,
): Promise<void> => {
  const resolvedRoot = path.resolve(workDir);
  for (const [relPath, content] of Object.entries(files)) {
    const clean = relPath.replace(/^\/+/, "");
    const target = path.resolve(resolvedRoot, clean);
    if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
};

export interface NodeAcpAgentRunnerOptions {
  readonly id?: string | undefined;
  readonly name: string;
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly model?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly autoApprovePermissions?: boolean | undefined;
}

/**
 * Creates a Node.js stdio ACP `AgentRunnerShape` combining a scoped temporary
 * worktree, `makeNodeStdioAcpTransportFactory`, and `makeAcpAgentRunner`.
 */
export const makeNodeAcpAgentRunner = (options: NodeAcpAgentRunnerOptions): AgentRunnerShape => {
  const transportFactory = makeNodeStdioAcpTransportFactory({
    command: options.command,
    args: options.args,
    env: options.env,
  });

  return {
    name: options.name,
    model: options.model,
    runTurn: (ctx) =>
      Effect.acquireUseRelease(
        Effect.tryPromise({
          try: async () => {
            const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ef-acp-worktree-"));
            await materializeAcpWorktree(workDir, ctx.files);
            return workDir;
          },
          catch: (cause) =>
            new AgentRunnerError({
              message: `Failed to prepare ACP worktree: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        }),
        (workDir) => {
          const inner = makeAcpAgentRunner({
            name: options.name,
            model: options.model,
            transportFactory,
            autoApprovePermissions: options.autoApprovePermissions,
            cwd: workDir,
            env: options.env,
          });
          return inner.runTurn(ctx);
        },
        (workDir) => Effect.promise(() => fs.rm(workDir, { recursive: true, force: true })),
      ),
  };
};

/**
 * Layer wrapping `makeNodeAcpAgentRunner` for providing a single default `AgentRunner`.
 */
export const makeNodeAcpAgentRunnerLayer = (
  options: NodeAcpAgentRunnerOptions,
): Layer.Layer<AgentRunner> => Layer.succeed(AgentRunner, makeNodeAcpAgentRunner(options));
