import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { renderPage } from "../src/Layout.js";
import { RUNE_TOKEN_SWATCHES } from "../src/primitives.js";
import { ZooPageComponent } from "../src/ZooPage.js";

describe("@effect-forge/ui Design System Zoo (GET /ui)", () => {
  it("renders all OpenCode / Anomaly Rune zoo sections, tokens, theme toggle, split diff, checks, file tree, and DAG SVG", async () => {
    const html = await Effect.runPromise(renderPage(ZooPageComponent, { currentUser: "ben" }));

    // Theme toggle & StyleX CSS
    expect(html).toContain("OpenCode / Anomaly Rune Design System");
    expect(html).toContain('id="theme-toggle"');
    expect(html).toContain("data-theme");
    expect(html).toContain("@ben");

    // Surface & Color Token Swatches
    expect(html).toContain("Surface &amp; Color Tokens");
    for (const swatch of RUNE_TOKEN_SWATCHES.slice(0, 6)) {
      expect(html).toContain(swatch.name);
      expect(html).toContain(swatch.dark);
    }

    // Typography & Interactive Controls
    expect(html).toContain("Typography Specimens");
    expect(html).toContain("Interactive Controls");
    expect(html).toContain("+68");
    expect(html).toContain("-6");
    expect(html).toContain("Primary");
    expect(html).toContain("Danger");

    // Checks Card specimens
    expect(html).toContain("14 passed");
    expect(html).toContain("bun test");
    expect(html).toContain("first retry is immediate");
    expect(html).toContain("slow end-to-end test");
    expect(html).toContain("lint --deny-warnings");

    // File Tree sidebar
    expect(html).toContain("Git changes");
    expect(html).toContain("Filter files");
    expect(html).toContain("Engine.ts");
    expect(html).toContain("account.json");
    expect(html).toContain("validate.yml");

    // Split & Unified Diff Viewer
    expect(html).toContain("packages/actions/src/Engine.ts");
    expect(html).toContain("2 unmodified lines");
    expect(html).toContain("ActionsStore");

    // Workflow DAG SVG & Terminal
    expect(html).toContain("<svg");
    expect(html).toContain("Validate JSON");
    expect(html).toContain("Build");
    expect(html).toContain("Deploy");
    expect(html).toContain("Live Step Logs");
    expect(html).toContain("Compiled 84 StyleX atomic rules");
  });
});
