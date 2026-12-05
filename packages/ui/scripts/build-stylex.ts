import * as babel from "@babel/core";
import stylexBabelPlugin from "@stylexjs/babel-plugin";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const srcDir = path.join(pkgRoot, "src");
const generatedDir = path.join(srcDir, "generated");

interface StylexMetadata {
  readonly stylex?: ReadonlyArray<unknown>;
}

const transformStylexFile = (filePath: string) => {
  const source = readFileSync(filePath, "utf8");
  const result = babel.transformSync(source, {
    filename: filePath,
    presets: ["@babel/preset-typescript"],
    plugins: [
      [
        stylexBabelPlugin,
        {
          dev: false,
          runtimeInjection: false,
          treeshakeCompensation: true,
          unstable_moduleResolution: {
            type: "commonJS",
            rootDir: pkgRoot,
          },
        },
      ],
    ],
    sourceType: "module",
    babelrc: false,
    configFile: false,
  });

  if (!result || !result.code) {
    throw new Error(`Failed to transform StyleX file: ${filePath}`);
  }

  const metadata = result.metadata as StylexMetadata | undefined;
  return {
    code: result.code,
    rules: metadata?.stylex ?? [],
  };
};

// Transform tokens.stylex.ts, primitives.stylex.ts and app.stylex.ts
const tokensFile = path.join(srcDir, "tokens.stylex.ts");
const primitivesFile = path.join(srcDir, "primitives.stylex.ts");
const appFile = path.join(srcDir, "app.stylex.ts");

const tokensTransformed = transformStylexFile(tokensFile);
const primitivesTransformed = transformStylexFile(primitivesFile);
const appTransformed = transformStylexFile(appFile);

const allRules = [
  ...tokensTransformed.rules,
  ...primitivesTransformed.rules,
  ...appTransformed.rules,
];
const rawAtomicCss: string = (
  stylexBabelPlugin as unknown as {
    processStylexRules: (rules: ReadonlyArray<unknown>, useLayers?: boolean) => string;
  }
).processStylexRules(allRules, false);

// Evaluate compiled CommonJS modules in-process so we capture exact compiled style objects
const require = createRequire(import.meta.url);

const evalCompiledEsmAsCjs = (
  esmCode: string,
  filename: string,
  localModules: Record<string, unknown> = {},
): Record<string, unknown> => {
  const cjs = babel.transformSync(esmCode, {
    filename,
    plugins: [["@babel/plugin-transform-modules-commonjs", {}]],
    babelrc: false,
    configFile: false,
  });
  if (!cjs?.code) {
    throw new Error(`Failed to convert ${filename} to CJS`);
  }
  const mod = { exports: {} as Record<string, unknown> };
  const customRequire = (id: string) => {
    if (id in localModules) return localModules[id];
    return require(id);
  };
  // oxlint-disable-next-line typescript/no-implied-eval
  const fn = new Function("require", "module", "exports", cjs.code);
  fn(customRequire, mod, mod.exports);
  return mod.exports;
};

const tokensExports = evalCompiledEsmAsCjs(tokensTransformed.code, "tokens.stylex.js");
const primitivesExports = evalCompiledEsmAsCjs(primitivesTransformed.code, "primitives.stylex.js", {
  "./tokens.stylex.js": tokensExports,
  "./tokens.stylex": tokensExports,
});

const appExports = evalCompiledEsmAsCjs(appTransformed.code, "app.stylex.js", {
  "./tokens.stylex.js": tokensExports,
  "./tokens.stylex": tokensExports,
});

const compiledTokens = tokensExports.tokens as Record<string, string>;
const compiledLightTheme = tokensExports.lightTheme as Record<string, unknown>;
const primitiveStyles = primitivesExports.primitiveStyles as Record<
  string,
  Record<string, unknown>
>;
const appStyles = appExports.appStyles as Record<string, Record<string, unknown>>;

// One merged style map: names must be unique across primitives + app styles.
const collisions = Object.keys(appStyles).filter((key) => key in primitiveStyles);
if (collisions.length > 0) {
  throw new Error(`[build-stylex] Duplicate style names: ${collisions.join(", ")}`);
}
const compiledStyles = { ...primitiveStyles, ...appStyles };

// Extract the generated light theme class name so [data-theme="light"] also activates the same vars
const lightThemeClass = Object.entries(compiledLightTheme).find(
  ([k, v]) => k !== "$$css" && typeof v === "string",
)?.[1] as string | undefined;

// Theme rules. Dark is the defineVars default on :root. Light applies when the
// OS prefers light (unless the user pinned dark) or when the user pinned light.
const extractRuleBody = (selectorPattern: string): string | undefined =>
  rawAtomicCss.match(new RegExp(`${selectorPattern}[^{]*\\{([^}]+)\\}`))?.[1];

let themeCss = "";
if (lightThemeClass) {
  const primaryClass = lightThemeClass.split(/\s+/)[0] ?? lightThemeClass;
  const escaped = primaryClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lightBody = extractRuleBody(`\\.${escaped}`);
  if (lightBody) {
    themeCss = `
:root { color-scheme: dark; }
:root[data-theme="light"] { color-scheme: light; ${lightBody} }
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) { color-scheme: light; ${lightBody} }
}
`;
  }
}

const v = (name: string): string => compiledTokens[name] ?? `var(--${name})`;

// Global layer: only element-level rules StyleX cannot express (document
// defaults, focus rings, and descendants of rendered Markdown). Every value
// references a design token so light/dark stay in sync.
const baseResetCss = `
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background-color: ${v("canvas")};
  color: ${v("text")};
  font-family: ${v("fontSans")};
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
a { color: ${v("accent")}; text-decoration: none; }
a:hover { color: ${v("accentHover")}; }
:focus-visible { outline: 2px solid ${v("accent")}; outline-offset: 1px; }
input:focus-visible, textarea:focus-visible, select:focus-visible { outline: none; }
::placeholder { color: ${v("textFaint")}; }
::selection { background-color: ${v("accentSubtle")}; }
[id] { scroll-margin-top: 12px; }
.rune-diff-view[data-diff-mode="split"] .rune-diff-unified { display: none; }
.rune-diff-view[data-diff-mode="unified"] .rune-diff-split { display: none; }
/* Side-by-side diffs are unreadable on phones: always show unified there. */
@media (max-width: 760px) {
  .rune-diff-view[data-diff-mode] .rune-diff-split { display: none; }
  .rune-diff-view[data-diff-mode] .rune-diff-unified { display: block; }
}
.prose > :first-child { margin-top: 0; }
.prose > :last-child { margin-bottom: 0; }
.prose h1, .prose h2, .prose h3 { margin: 1em 0 0.45em; line-height: 1.25; font-weight: 600; }
.prose h1 { font-size: 20px; letter-spacing: -0.01em; }
.prose h2 { font-size: 16px; }
.prose h3 { font-size: 14px; }
.prose p, .prose ul, .prose ol, .prose pre, .prose blockquote { margin: 0 0 0.75em; }
.prose ul, .prose ol { padding-left: 1.5em; }
.prose li + li { margin-top: 0.25em; }
.prose code {
  font-family: ${v("fontMono")};
  font-size: 0.9em;
  background: ${v("elevated")};
  padding: 1px 5px;
  border-radius: 4px;
}
.prose pre {
  background: ${v("codeBg")};
  border: 1px solid ${v("border")};
  border-radius: ${v("radiusSm")};
  padding: 10px 12px;
  overflow-x: auto;
  font-family: ${v("fontMono")};
  font-size: 12px;
}
.prose pre code { background: transparent; padding: 0; }
.prose blockquote { border-left: 3px solid ${v("borderStrong")}; padding-left: 12px; color: ${v("textMuted")}; }
.prose hr { border: 0; border-top: 1px solid ${v("border")}; margin: 1.25em 0; }
.prose table { border-collapse: collapse; }
.prose th, .prose td { border: 1px solid ${v("border")}; padding: 4px 8px; }
`;

const fullCss = `${baseResetCss}\n${rawAtomicCss}\n${themeCss}`.trim();

const generatedTs = `// Auto-generated by scripts/build-stylex.ts — do not edit manually.
// Deterministic StyleX atomic CSS + compiled style maps (Cloudflare Workers safe).

export const STYLEX_CSS: string = ${JSON.stringify(fullCss)};

export const LIGHT_THEME_CLASS: string = ${JSON.stringify(lightThemeClass ?? "")};

export const compiledTokens = ${JSON.stringify(compiledTokens, null, 2)} as const;

export const compiledLightTheme = ${JSON.stringify(compiledLightTheme, null, 2)} as const;

export const compiledStyles = ${JSON.stringify(compiledStyles, null, 2)} as const;
`;

mkdirSync(generatedDir, { recursive: true });
const outFile = path.join(generatedDir, "stylex.css.ts");
writeFileSync(outFile, generatedTs, "utf8");
try {
  execFileSync("pnpm", ["exec", "oxfmt", outFile], { cwd: pkgRoot, stdio: "ignore" });
} catch {
  // oxfmt is optional when running outside the workspace
}
console.log(
  `[build-stylex] Generated src/generated/stylex.css.ts (${fullCss.length} bytes CSS, ${Object.keys(compiledStyles).length} style rules)`,
);
