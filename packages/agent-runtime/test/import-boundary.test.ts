/**
 * ADR-012: only `@arp/agent-runtime` may import Pi (`@earendil-works/*`).
 *
 * The repository lint rule (`npm run lint`, eslint.config.mjs, ticket 10) enforces this on imports;
 * this test stays as an independent second guard and also checks package manifests. Scans source
 * files of every other workspace.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", "test-results", "playwright-report", ".git"]);
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const PI_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']@(?:earendil-works|mariozechner)\//;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    // Every Next.js build directory (`.next`, and NEXT_DIST_DIR variants such as `.next-e2e`): generated bundles that a
    // concurrent build rewrites mid-scan, which made this test fail intermittently.
    if (SKIP_DIRS.has(name) || name.startsWith(".next")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (SOURCE.test(name)) out.push(path);
  }
  return out;
}

describe("Pi import boundary (ADR-012)", () => {
  it("no workspace other than packages/agent-runtime imports @earendil-works/*", () => {
    const roots = ["apps", "packages", "tests"].flatMap((top) => {
      const dir = join(repoRoot, top);
      try {
        return top === "tests" ? [dir] : readdirSync(dir).map((name) => join(dir, name)).filter((p) => statSync(p).isDirectory());
      } catch {
        return [];
      }
    });
    const offenders = roots
      .filter((dir) => relative(repoRoot, dir) !== join("packages", "agent-runtime"))
      .flatMap(sourceFiles)
      .filter((file) => PI_IMPORT.test(readFileSync(file, "utf8")))
      .map((file) => relative(repoRoot, file));
    expect(offenders).toEqual([]);
  });

  it("no other workspace declares a Pi dependency", () => {
    for (const top of ["apps", "packages"]) {
      for (const name of readdirSync(join(repoRoot, top))) {
        if (top === "packages" && name === "agent-runtime") continue;
        let manifest: string;
        try {
          manifest = readFileSync(join(repoRoot, top, name, "package.json"), "utf8");
        } catch {
          continue;
        }
        expect(manifest, `${top}/${name}/package.json`).not.toMatch(/@earendil-works\//);
      }
    }
    expect(readFileSync(join(repoRoot, "package.json"), "utf8")).not.toMatch(/@earendil-works\//);
  });
});
