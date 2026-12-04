import type { ActionsServiceShape } from "@effect-forge/actions";
import type { ForgeServiceShape } from "@effect-forge/core";
import { Effect } from "effect";
import { handleMcpJsonRpc, type JsonRpcRequest } from "./McpServer.js";

export interface StdioReadable {
  readonly on: (event: "data", listener: (chunk: Uint8Array | string) => void) => unknown;
  readonly off: (event: "data", listener: (chunk: Uint8Array | string) => void) => unknown;
}

export interface StdioWritable {
  readonly write: (chunk: string) => unknown;
}

export interface McpStdioOptions {
  readonly forge: ForgeServiceShape;
  readonly actions?: ActionsServiceShape | undefined;
  readonly input?: StdioReadable | undefined;
  readonly output?: StdioWritable | undefined;
}

export interface McpStdioHandle {
  readonly stop: () => void;
}

const textDecoder = new TextDecoder("utf-8");

const defaultProcessStdio = (): {
  readonly stdin?: StdioReadable | undefined;
  readonly stdout?: StdioWritable | undefined;
} => {
  const proc = (
    globalThis as {
      readonly process?: {
        readonly stdin?: StdioReadable | undefined;
        readonly stdout?: StdioWritable | undefined;
      };
    }
  ).process;
  return {
    stdin: proc?.stdin,
    stdout: proc?.stdout,
  };
};

/**
 * Starts a lightweight newline-delimited JSON-RPC 2.0 MCP server over stdio
 * (defaulting to `process.stdin` and `process.stdout` in Node.js).
 */
export const startMcpStdioServer = (options: McpStdioOptions): McpStdioHandle => {
  const defaults = defaultProcessStdio();
  const input = options.input ?? defaults.stdin;
  const output = options.output ?? defaults.stdout;
  if (!input || !output) {
    throw new Error("MCP stdio server requires input and output streams");
  }

  let buffer = "";

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      output.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        })}\n`,
      );
      return;
    }

    const response = await Effect.runPromise(
      handleMcpJsonRpc(parsed, options.forge, options.actions),
    );
    if (response !== undefined) {
      output.write(`${JSON.stringify(response)}\n`);
    }
  };

  const onData = (chunk: Uint8Array | string) => {
    buffer += typeof chunk === "string" ? chunk : textDecoder.decode(chunk);
    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      void processLine(line);
      newlineIdx = buffer.indexOf("\n");
    }
  };

  input.on("data", onData);

  return {
    stop: () => {
      input.off("data", onData);
    },
  };
};
