import { Effect, Layer } from "effect";
import { ArchilClient, type ArchilClientShape } from "./Client.js";
import {
  type ArchilDisk,
  ArchilError,
  type ArchilExecOptions,
  type ArchilExecResult,
  type ArchilFileEntry,
  DEFAULT_ARCHIL_REGION,
} from "./Schema.js";

export interface MockArchilExecContext {
  readonly diskId: string;
  readonly disk: ArchilDisk;
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly readFile: (path: string) => Uint8Array | null;
  readonly readTextFile: (path: string) => string | null;
  readonly writeFile: (path: string, content: Uint8Array | string) => void;
  readonly deleteFile: (path: string) => void;
  readonly listFiles: (prefix?: string) => ReadonlyArray<ArchilFileEntry>;
}

export type MockArchilCommandHandler = (
  ctx: MockArchilExecContext,
) => ArchilExecResult | Effect.Effect<ArchilExecResult, ArchilError> | undefined;

export interface MockArchilClientOptions {
  readonly region?: string | undefined;
  readonly execHandler?: MockArchilCommandHandler | undefined;
  readonly initialDisks?:
    | ReadonlyArray<{
        readonly id?: string | undefined;
        readonly name: string;
        readonly files?: Readonly<Record<string, Uint8Array | string>> | undefined;
      }>
    | undefined;
}

interface MockDiskState {
  readonly meta: ArchilDisk;
  /**
   * Copy-on-write file map: `fork()` shallow-clones this Map so unchanged
   * `Uint8Array` blobs are shared by reference without copying bytes, while
   * writes and deletes mutate only the target disk's Map.
   */
  readonly files: Map<string, Uint8Array>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const normalizePath = (path: string): string => {
  const parts = path.replace(/^\/+/, "").split("/");
  const stack: Array<string> = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
};

const resolvePath = (cwd: string, target: string): string => {
  if (target.startsWith("/mnt/archil/")) {
    return normalizePath(target.slice("/mnt/archil/".length));
  }
  if (target === "/mnt/archil") {
    return "";
  }
  if (target.startsWith("/")) {
    return normalizePath(target);
  }
  return cwd.length > 0 ? normalizePath(`${cwd}/${target}`) : normalizePath(target);
};

const toImmutableBytes = (content: Uint8Array | string): Uint8Array =>
  typeof content === "string" ? textEncoder.encode(content) : new Uint8Array(content);

const expandVars = (input: string, env: Readonly<Record<string, string>>): string =>
  input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => {
    const key = (a ?? b) as string;
    return env[key] ?? "";
  });

/** Minimal POSIX-like tokenizer supporting single quotes, double quotes, and backslash escapes. */
const tokenize = (input: string, env: Readonly<Record<string, string>>): Array<string> => {
  const tokens: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < input.length) {
        i++;
        current += input[i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i++;
      current += input[i]!;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) {
    tokens.push(current);
  }

  // Re-expand variables on tokens that were not single-quoted.
  // For simplicity, expand on the raw command before splitting only for unquoted/double-quoted parts.
  void env;
  return tokens;
};

const expandUnquotedAndDoubleQuoted = (
  input: string,
  env: Readonly<Record<string, string>>,
): string => {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      out += ch;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      out += ch;
      continue;
    }
    if (ch === "$") {
      const rest = input.slice(i);
      const braceMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest);
      if (braceMatch !== null) {
        out += env[braceMatch[1]!] ?? "";
        i += braceMatch[0].length - 1;
        continue;
      }
      const varMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      if (varMatch !== null) {
        out += env[varMatch[1]!] ?? "";
        i += varMatch[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
};

interface ShellSegment {
  readonly command: string;
  readonly operator: "&&" | ";" | null;
}

const splitStatements = (script: string): Array<ShellSegment> => {
  const segments: Array<ShellSegment> = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  const pushSegment = (op: "&&" | ";" | null) => {
    const trimmed = current.trim();
    if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      segments.push({ command: trimmed, operator: op });
    }
    current = "";
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\n") {
      pushSegment(";");
      continue;
    }
    if (ch === ";") {
      pushSegment(";");
      continue;
    }
    if (ch === "&" && script[i + 1] === "&") {
      pushSegment("&&");
      i++;
      continue;
    }
    current += ch;
  }
  pushSegment(null);
  return segments;
};

const runBuiltinShell = (
  state: MockDiskState,
  script: string,
  options?: ArchilExecOptions,
): ArchilExecResult => {
  let cwd = options?.cwd ? resolvePath("", options.cwd) : "";
  const env: Record<string, string> = { ...options?.env };
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  let errexit = false;

  const segments = splitStatements(script);

  for (const segment of segments) {
    const expanded = expandUnquotedAndDoubleQuoted(segment.command, env);

    // Check for output redirection `>> file` or `> file` outside quotes
    let redirectMode: "overwrite" | "append" | null = null;
    let redirectTarget: string | null = null;
    let cmdPart = expanded;

    let quote: "'" | '"' | null = null;
    for (let i = 0; i < expanded.length; i++) {
      const ch = expanded[i]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === ">") {
        if (expanded[i + 1] === ">") {
          redirectMode = "append";
          cmdPart = expanded.slice(0, i).trim();
          redirectTarget = expanded.slice(i + 2).trim();
        } else {
          redirectMode = "overwrite";
          cmdPart = expanded.slice(0, i).trim();
          redirectTarget = expanded.slice(i + 1).trim();
        }
        break;
      }
    }

    const args = tokenize(cmdPart, env);
    if (args.length === 0) {
      continue;
    }

    let stepOut = "";
    let stepErr = "";
    let stepCode = 0;
    let shouldExit = false;

    const cmd = args[0]!;
    const rest = args.slice(1);

    // Handle inline VAR=VALUE assignment
    const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(cmd);
    if (assignMatch !== null && rest.length === 0) {
      env[assignMatch[1]!] = expandVars(assignMatch[2]!, env);
    } else if (cmd === "export") {
      for (const item of rest) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(item);
        if (m !== null) {
          env[m[1]!] = m[2]!;
        }
      }
    } else if (cmd === "set") {
      if (rest.some((r) => r.startsWith("-") && r.includes("e"))) {
        errexit = true;
      }
    } else if (cmd === "echo") {
      const noNewline = rest[0] === "-n";
      const text = (noNewline ? rest.slice(1) : rest).join(" ");
      stepOut = noNewline ? text : `${text}\n`;
    } else if (cmd === "printf") {
      stepOut = (rest[0] ?? "").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
    } else if (cmd === "pwd") {
      stepOut = cwd.length > 0 ? `/mnt/archil/${cwd}\n` : "/mnt/archil\n";
    } else if (cmd === "cd") {
      const target = rest[0] ?? "";
      cwd = target === "" ? "" : resolvePath(cwd, target);
    } else if (cmd === "mkdir") {
      // Virtual object store has implicit directories.
      stepCode = 0;
    } else if (cmd === "touch") {
      for (const file of rest) {
        const key = resolvePath(cwd, file);
        if (!state.files.has(key)) {
          state.files.set(key, new Uint8Array(0));
        }
      }
    } else if (cmd === "cat") {
      for (const file of rest) {
        const key = resolvePath(cwd, file);
        const bytes = state.files.get(key);
        if (bytes === undefined) {
          stepErr += `cat: ${file}: No such file or directory\n`;
          stepCode = 1;
        } else {
          stepOut += textDecoder.decode(bytes);
        }
      }
    } else if (cmd === "ls") {
      const targetArg = rest.find((a) => !a.startsWith("-"));
      const prefix = targetArg !== undefined ? resolvePath(cwd, targetArg) : cwd;
      const prefixWithSlash = prefix.length > 0 ? `${prefix}/` : "";
      const entries = new Set<string>();
      for (const key of state.files.keys()) {
        if (prefixWithSlash.length === 0) {
          const top = key.split("/")[0];
          if (top) entries.add(top);
        } else if (key === prefix) {
          entries.add(key);
        } else if (key.startsWith(prefixWithSlash)) {
          const rel = key.slice(prefixWithSlash.length);
          const top = rel.split("/")[0];
          if (top) entries.add(top);
        }
      }
      const sorted = [...entries].sort();
      stepOut = sorted.length > 0 ? `${sorted.join("\n")}\n` : "";
    } else if (cmd === "find") {
      const targetArg = rest.find((a) => !a.startsWith("-")) ?? ".";
      const prefix = resolvePath(cwd, targetArg);
      const prefixWithSlash = prefix.length > 0 ? `${prefix}/` : "";
      const matches = [...state.files.keys()]
        .filter(
          (k) => prefixWithSlash.length === 0 || k === prefix || k.startsWith(prefixWithSlash),
        )
        .sort();
      stepOut = matches.length > 0 ? `${matches.join("\n")}\n` : "";
    } else if (cmd === "rm") {
      const force = rest.some((a) => a.startsWith("-") && a.includes("f"));
      const recursive = rest.some((a) => a.startsWith("-") && (a.includes("r") || a.includes("R")));
      const targets = rest.filter((a) => !a.startsWith("-"));
      for (const target of targets) {
        const key = resolvePath(cwd, target);
        if (state.files.has(key)) {
          state.files.delete(key);
        } else if (recursive) {
          const dirPrefix = `${key}/`;
          for (const k of state.files.keys()) {
            if (k.startsWith(dirPrefix)) state.files.delete(k);
          }
        } else if (!force) {
          stepErr += `rm: cannot remove '${target}': No such file or directory\n`;
          stepCode = 1;
        }
      }
    } else if (cmd === "cp" || cmd === "mv") {
      const targets = rest.filter((a) => !a.startsWith("-"));
      const src = targets[0];
      const dst = targets[1];
      if (!src || !dst) {
        stepErr += `${cmd}: missing file operand\n`;
        stepCode = 1;
      } else {
        const srcKey = resolvePath(cwd, src);
        const dstKey = resolvePath(cwd, dst);
        const bytes = state.files.get(srcKey);
        if (bytes === undefined) {
          stepErr += `${cmd}: cannot stat '${src}': No such file or directory\n`;
          stepCode = 1;
        } else {
          state.files.set(dstKey, new Uint8Array(bytes));
          if (cmd === "mv") {
            state.files.delete(srcKey);
          }
        }
      }
    } else if (cmd === "grep") {
      const flags = rest.filter((a) => a.startsWith("-"));
      const positional = rest.filter((a) => !a.startsWith("-"));
      const pattern = positional[0] ?? "";
      const files = positional.slice(1);
      const ignoreCase = flags.some((f) => f.includes("i"));
      const regex = new RegExp(pattern, ignoreCase ? "i" : "");
      let matchedAny = false;
      for (const file of files) {
        const key = resolvePath(cwd, file);
        const bytes = state.files.get(key);
        if (bytes === undefined) {
          stepErr += `grep: ${file}: No such file or directory\n`;
          stepCode = 2;
          continue;
        }
        const lines = textDecoder.decode(bytes).split("\n");
        for (const line of lines) {
          if (regex.test(line)) {
            matchedAny = true;
            stepOut += files.length > 1 ? `${file}:${line}\n` : `${line}\n`;
          }
        }
      }
      if (stepCode === 0 && !matchedAny) {
        stepCode = 1;
      }
    } else if (cmd === "wc") {
      const countBytes = rest.includes("-c");
      const file = rest.find((a) => !a.startsWith("-"));
      if (file) {
        const key = resolvePath(cwd, file);
        const bytes = state.files.get(key);
        if (bytes === undefined) {
          stepErr += `wc: ${file}: No such file or directory\n`;
          stepCode = 1;
        } else if (countBytes) {
          stepOut = `${bytes.byteLength} ${file}\n`;
        } else {
          const text = textDecoder.decode(bytes);
          const lines =
            text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
          stepOut = `${lines} ${file}\n`;
        }
      }
    } else if (cmd === "test" || cmd === "[") {
      const testArgs = cmd === "[" && rest[rest.length - 1] === "]" ? rest.slice(0, -1) : rest;
      if (testArgs[0] === "-f" && testArgs[1] !== undefined) {
        const key = resolvePath(cwd, testArgs[1]);
        stepCode = state.files.has(key) ? 0 : 1;
      } else if (testArgs[0] === "-n") {
        stepCode = (testArgs[1] ?? "").length > 0 ? 0 : 1;
      } else if (testArgs[0] === "-z") {
        stepCode = (testArgs[1] ?? "").length === 0 ? 0 : 1;
      } else if (testArgs[1] === "=" || testArgs[1] === "==") {
        stepCode = testArgs[0] === testArgs[2] ? 0 : 1;
      } else if (testArgs[1] === "!=") {
        stepCode = testArgs[0] !== testArgs[2] ? 0 : 1;
      } else {
        stepCode = 1;
      }
    } else if (cmd === "env" || cmd === "printenv") {
      if (cmd === "printenv" && rest[0] !== undefined) {
        const val = env[rest[0]];
        if (val === undefined) {
          stepCode = 1;
        } else {
          stepOut = `${val}\n`;
        }
      } else {
        stepOut =
          Object.entries(env)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${k}=${v}`)
            .join("\n") + (Object.keys(env).length > 0 ? "\n" : "");
      }
    } else if (cmd === "true" || cmd === ":") {
      stepCode = 0;
    } else if (cmd === "false") {
      stepCode = 1;
    } else if (cmd === "exit") {
      stepCode = rest[0] !== undefined ? Number(rest[0]) || 0 : 0;
      shouldExit = true;
    } else {
      stepErr = `sh: ${cmd}: command not found\n`;
      stepCode = 127;
    }

    if (redirectMode !== null && redirectTarget !== null && redirectTarget.length > 0) {
      const targetTokens = tokenize(redirectTarget, env);
      const targetFile = targetTokens[0];
      if (targetFile !== undefined) {
        const key = resolvePath(cwd, targetFile);
        const existing = redirectMode === "append" ? state.files.get(key) : undefined;
        const incoming = textEncoder.encode(stepOut);
        if (existing !== undefined) {
          const combined = new Uint8Array(existing.byteLength + incoming.byteLength);
          combined.set(existing, 0);
          combined.set(incoming, existing.byteLength);
          state.files.set(key, combined);
        } else {
          state.files.set(key, incoming);
        }
        stepOut = "";
      }
    }

    stdout += stepOut;
    stderr += stepErr;
    exitCode = stepCode;

    if (shouldExit) {
      break;
    }
    if (stepCode !== 0 && (segment.operator === "&&" || errexit)) {
      break;
    }
  }

  return { stdout, stderr, exitCode, durationMs: 1 };
};

/**
 * Create an in-memory mock `ArchilClient` Layer with true Copy-on-Write
 * `fork()`, binary-safe file operations, and a built-in POSIX-like shell
 * interpreter + optional custom `execHandler` for zero-credential local runs
 * and Vitest suites.
 *
 * 100% Cloudflare Workers + Node compatible.
 */
export const makeMockArchilClientLayer = (
  options?: MockArchilClientOptions,
): Layer.Layer<ArchilClient> =>
  Layer.sync(ArchilClient, () => {
    const region = options?.region ?? DEFAULT_ARCHIL_REGION;
    const disks = new Map<string, MockDiskState>();
    let seq = 0;

    const nextDiskId = (): string => {
      seq += 1;
      return `dsk-mock-${String(seq).padStart(4, "0")}`;
    };

    for (const seed of options?.initialDisks ?? []) {
      const id = seed.id ?? nextDiskId();
      const files = new Map<string, Uint8Array>();
      for (const [path, content] of Object.entries(seed.files ?? {})) {
        files.set(normalizePath(path), toImmutableBytes(content));
      }
      disks.set(id, {
        meta: {
          id,
          name: seed.name,
          region,
          status: "active",
          createdAt: new Date().toISOString(),
        },
        files,
      });
    }

    const requireDisk = (
      diskId: string,
      operation: string,
    ): Effect.Effect<MockDiskState, ArchilError> => {
      const state = disks.get(diskId);
      if (state === undefined) {
        return Effect.fail(
          new ArchilError({
            operation,
            diskId,
            status: 404,
            code: "DiskNotFound",
            message: `Mock Archil disk "${diskId}" not found`,
          }),
        );
      }
      return Effect.succeed(state);
    };

    const listDiskFiles = (
      state: MockDiskState,
      prefix?: string,
    ): ReadonlyArray<ArchilFileEntry> => {
      const normalizedPrefix = prefix !== undefined ? normalizePath(prefix) : "";
      const entries: Array<ArchilFileEntry> = [];
      for (const [path, bytes] of state.files.entries()) {
        if (normalizedPrefix.length === 0 || path.startsWith(normalizedPrefix)) {
          entries.push({
            path,
            size: bytes.byteLength,
          });
        }
      }
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return entries;
    };

    return {
      createDisk: (opts) =>
        Effect.sync(() => {
          const id = nextDiskId();
          const meta: ArchilDisk = {
            id,
            name: opts.name,
            region: opts.region ?? region,
            status: "active",
            createdAt: new Date().toISOString(),
          };
          disks.set(id, { meta, files: new Map() });
          return meta;
        }),

      getDisk: (diskId) => requireDisk(diskId, "getDisk").pipe(Effect.map((s) => s.meta)),

      listDisks: (opts) =>
        Effect.sync(() => {
          let result = [...disks.values()].map((s) => s.meta);
          if (opts?.name !== undefined) {
            result = result.filter((d) => d.name === opts.name);
          }
          if (opts?.limit !== undefined) {
            result = result.slice(0, opts.limit);
          }
          return result;
        }),

      deleteDisk: (diskId) =>
        Effect.sync(() => {
          disks.delete(diskId);
        }),

      fork: (sourceDiskId, opts) =>
        requireDisk(sourceDiskId, "fork").pipe(
          Effect.map((source) => {
            const id = nextDiskId();
            const meta: ArchilDisk = {
              id,
              name: opts.name,
              region: source.meta.region,
              status: "active",
              createdAt: new Date().toISOString(),
              parentDiskId: sourceDiskId,
              branchName: opts.name,
            };
            // Copy-on-Write: share immutable Uint8Array references via shallow Map clone.
            disks.set(id, {
              meta,
              files: new Map(source.files),
            });
            return meta;
          }),
        ),

      exec: (diskId, command, execOpts) =>
        Effect.gen(function* () {
          const state = yield* requireDisk(diskId, "exec");
          if (options?.execHandler !== undefined) {
            const ctx: MockArchilExecContext = {
              diskId,
              disk: state.meta,
              command,
              cwd: execOpts?.cwd ? resolvePath("", execOpts.cwd) : "",
              env: execOpts?.env ?? {},
              readFile: (path) => {
                const bytes = state.files.get(normalizePath(path));
                return bytes !== undefined ? new Uint8Array(bytes) : null;
              },
              readTextFile: (path) => {
                const bytes = state.files.get(normalizePath(path));
                return bytes !== undefined ? textDecoder.decode(bytes) : null;
              },
              writeFile: (path, content) => {
                state.files.set(normalizePath(path), toImmutableBytes(content));
              },
              deleteFile: (path) => {
                state.files.delete(normalizePath(path));
              },
              listFiles: (prefix) => listDiskFiles(state, prefix),
            };
            const handled = options.execHandler(ctx);
            if (handled !== undefined) {
              return Effect.isEffect(handled) ? yield* handled : handled;
            }
          }
          return runBuiltinShell(state, command, execOpts);
        }),

      readFile: (diskId, path) =>
        requireDisk(diskId, "readFile").pipe(
          Effect.map((state) => {
            const bytes = state.files.get(normalizePath(path));
            return bytes !== undefined ? new Uint8Array(bytes) : null;
          }),
        ),

      readTextFile: (diskId, path) =>
        requireDisk(diskId, "readTextFile").pipe(
          Effect.map((state) => {
            const bytes = state.files.get(normalizePath(path));
            return bytes !== undefined ? textDecoder.decode(bytes) : null;
          }),
        ),

      writeFile: (diskId, path, content) =>
        requireDisk(diskId, "writeFile").pipe(
          Effect.map((state) => {
            state.files.set(normalizePath(path), toImmutableBytes(content));
          }),
        ),

      listFiles: (diskId, prefix) =>
        requireDisk(diskId, "listFiles").pipe(Effect.map((state) => listDiskFiles(state, prefix))),

      deleteFile: (diskId, path) =>
        requireDisk(diskId, "deleteFile").pipe(
          Effect.map((state) => {
            state.files.delete(normalizePath(path));
          }),
        ),
    } satisfies ArchilClientShape;
  });
