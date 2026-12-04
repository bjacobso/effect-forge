import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: "esm",
  dts: true,
  clean: true,
  fixedExtension: false,
  target: "es2022",
  tsconfig: "tsconfig.json",
});
