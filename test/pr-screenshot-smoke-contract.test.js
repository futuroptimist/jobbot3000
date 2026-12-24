import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("..", import.meta.url));
const workflowPath = ".github/workflows/pr-screenshot-smoke.yml";
const workflow = parse(
  readFileSync(new URL(`../${workflowPath}`, import.meta.url), "utf8"),
);
const paths = workflow.on.pull_request.paths;

function matches(file) {
  return paths.some((pattern) =>
    pattern.endsWith("/**")
      ? file.startsWith(pattern.slice(0, -2))
      : file === pattern,
  );
}

describe("PR screenshot smoke workflow contract", () => {
  it("covers local imports of the screenshot server and both browser bundles", () => {
    const entryPoints = [
      ["scripts/generate-web-screenshots.js", "node"],
      ["scripts/install-console-font.js", "node"],
      ["src/web/tracker/tracker.js", "browser"],
      ["src/web/tracker/lifecycleDiagramLayout.worker.js", "browser"],
    ];
    const inputs = new Set([
      workflowPath,
      "package.json",
      "package-lock.json",
      "src/web/tracker/index.html",
      "src/web/tracker/tracker.css",
      "test/pr-screenshot-smoke-contract.test.js",
    ]);
    for (const [entry, platform] of entryPoints) {
      const result = buildSync({
        absWorkingDir: root,
        entryPoints: [entry],
        bundle: true,
        platform,
        packages: "external",
        format: "esm",
        write: false,
        metafile: true,
      });
      for (const file of Object.keys(result.metafile.inputs)) inputs.add(file);
    }
    expect([...inputs].filter((file) => !matches(file)).sort()).toEqual([]);
    expect(matches("src/web/server.js")).toBe(true);
    expect(matches("src/web/tracker/new-page.js")).toBe(true);
  });

  it("remains pull-request-only and read-only, without unrelated path triggers", () => {
    expect(Object.keys(workflow.on)).toEqual(["pull_request"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    const { screenshots } = workflow.jobs;
    expect(screenshots.permissions).toBeUndefined();
    expect(screenshots.steps[0].with["persist-credentials"]).toBe(false);
    expect(
      paths.every((pattern) => /^[\w./-]+(?:\/\*\*)?$/.test(pattern)),
    ).toBe(true);
    for (const file of [
      "docs/README.md",
      "docs/screenshots/overview.png",
      "test/parser.test.js",
      "charts/jobbot/Chart.yaml",
      "src/evaluation/unrelated.js",
      ".github/workflows/release-app.yml",
    ]) {
      expect(matches(file), file).toBe(false);
    }
    const source = JSON.stringify(workflow);
    expect(source).not.toMatch(
      /upload-artifact|git push|secrets\.|workflow_dispatch/,
    );
  });
});
