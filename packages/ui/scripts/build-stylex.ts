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

// Transform tokens.stylex.ts and primitives.stylex.ts
const tokensFile = path.join(srcDir, "tokens.stylex.ts");
const primitivesFile = path.join(srcDir, "primitives.stylex.ts");

const tokensTransformed = transformStylexFile(tokensFile);
const primitivesTransformed = transformStylexFile(primitivesFile);

const allRules = [...tokensTransformed.rules, ...primitivesTransformed.rules];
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

const compiledTokens = tokensExports.tokens as Record<string, string>;
const compiledLightTheme = tokensExports.lightTheme as Record<string, unknown>;
const compiledStyles = primitivesExports.primitiveStyles as Record<string, Record<string, unknown>>;

// Extract the generated light theme class name so [data-theme="light"] also activates the same vars
const lightThemeClass = Object.entries(compiledLightTheme).find(
  ([k, v]) => k !== "$$css" && typeof v === "string",
)?.[1] as string | undefined;

// Extract light theme variable declarations from the generated CSS for [data-theme="light"] support
let lightDataThemeRule = "";
if (lightThemeClass) {
  const primaryClass = lightThemeClass.split(/\s+/)[0] ?? lightThemeClass;
  const escaped = primaryClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = rawAtomicCss.match(new RegExp(`\\.${escaped}[^{]*\\{([^}]+)\\}`));
  if (match?.[1]) {
    lightDataThemeRule = `\n:root[data-theme="light"], [data-theme="light"] { ${match[1]} }\n`;
  }
}

const baseResetCss = `
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background-color: var(${compiledTokens.canvas?.replace(/^var\(|\)$/g, "") ?? "--canvas"}, #0c0c0e);
  color: var(${compiledTokens.text?.replace(/^var\(|\)$/g, "") ?? "--text"}, #ececef);
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.rune-split-pane {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  gap: 8px;
  align-items: start;
}
@media (max-width: 860px) {
  .rune-split-pane {
    grid-template-columns: minmax(0, 1fr);
  }
}
.rune-diff-view[data-diff-mode="split"] .rune-diff-unified { display: none; }
.rune-diff-view[data-diff-mode="unified"] .rune-diff-split { display: none; }
`;

const fullCss = `${baseResetCss}\n${rawAtomicCss}\n${lightDataThemeRule}`.trim();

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
