import { defineConfig } from "astro/config";

// Static marketing site for effect-forge. `pnpm --filter @effect-forge/site build` writes dist/.
export default defineConfig({
  site: "https://effect-forge.dev",
  output: "static",
});
