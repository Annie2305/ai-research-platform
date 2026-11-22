import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DOMAIN_BUNDLES_DIR, loadDomainBundles } from "../src/library/seed.ts";

/**
 * ADR-023 and v0.2 dev rule 5 (ticket 34, PR-2.10): domain content is data in `apps/api/domain-bundles`, and platform
 * modules contain no domain-specific identifiers. The banned identifiers are read from that directory: every bundle's
 * domain and ID (as words), and every skill, prompt and tool ID and tool name it seeds (as word sequences). Identifiers
 * are split into words, so compound names are caught; the vendor service name `punderfill` (ADR-024) is one word and
 * isn't a match.
 *
 * Platform modules: the API, agent-worker and job-worker source and migrations, the web app, and the shared packages.
 * Not scanned: tests; `packages/shared-types/src/generated` (generated from the OpenAPI documents, whose `examples`
 * may name a domain; never hand-edited); the mock API (development stand-in); the Mock Simulator, which stands behind
 * the Simulator Service contract where domain specifics belong (component-architecture §1).
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const PLATFORM_ROOTS = ["apps/api/src", "apps/api/migrations", "apps/web", "packages/agent-runtime/src", "packages/shared-types/src"];
const SKIP_DIRS = new Set(["node_modules", "generated", "test-results", "playwright-report", "public"]);
const SOURCE = /\.(ts|tsx|js|mjs|cjs|json|css|sql)$/;

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || name.startsWith(".next") || / 2(\.|$)/.test(name)) continue; // iCloud duplicates: handoff › Gotchas
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path));
    else if (SOURCE.test(name) && !name.endsWith(".tsbuildinfo")) out.push(path);
  }
  return out;
}

/** Lower-case words of an identifier, split at `_`, `-`, camelCase/PascalCase and digit boundaries. */
export function words(identifier: string): string[] {
  return identifier.split(/[_-]+/).flatMap((part) => part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? []).map((w) => w.toLowerCase());
}

/**
 * Banned words come from every bundle's `domain` and ID; banned word sequences from every skill, prompt and tool ID
 * and tool name. An identifier is a hit if one of its words is a banned word, or its words contain a banned sequence
 * (so `buildUnderfillPreset`, `UNDERFILL_DEFAULTS` and `my_underfill_tool` are hits). A single word that merely
 * contains a banned one, such as the vendor service name `punderfill` (ADR-024), isn't.
 */
export function domainVocabulary(dir = DOMAIN_BUNDLES_DIR) {
  const bannedWords = new Set<string>();
  const sequences: string[][] = [];
  for (const { item_id, input } of loadDomainBundles(dir)) {
    if (input.kind === "bundle") {
      for (const w of [...words(item_id), ...words(input.domain ?? "")]) bannedWords.add(w);
    } else {
      sequences.push(words(item_id));
      if (input.kind === "tool") sequences.push(words(input.name));
    }
  }
  return { bannedWords, sequences };
}

export function hits(line: string, vocabulary: ReturnType<typeof domainVocabulary>): string[] {
  const out: string[] = [];
  for (const token of line.match(/[A-Za-z0-9_-]+/g) ?? []) {
    const w = words(token);
    const contains = (seq: string[]) => seq.length > 0 && w.some((_, i) => seq.every((x, j) => w[i + j] === x));
    if (w.some((x) => vocabulary.bannedWords.has(x)) || vocabulary.sequences.some(contains)) out.push(token);
  }
  return out;
}

describe("platform modules contain no domain-specific identifiers (ADR-023; ticket 34)", () => {
  const vocabulary = domainVocabulary();

  it("reads the banned vocabulary from the bundle directory", () => {
    expect([...vocabulary.bannedWords]).toEqual(["underfill"]);
    expect(vocabulary.sequences).toEqual(expect.arrayContaining([["underfill", "quick", "preview"], ["underfill", "detailed", "run"], ["underfill", "simulation", "workflows"], ["underfill", "system"]]));
  });

  it("matches domain words inside compound identifiers, in any case, but not words that merely contain them", () => {
    for (const hit of ["const id = 'underfill';", "domain: Underfill", "call underfill_quick_preview now", "UNDERFILL-SYSTEM",
      "buildUnderfillPreset()", "const UNDERFILL_DEFAULTS = {}", "my_underfill_tool", "x-underfill", "UnderfillQuickPreview", "loadUNDERFILLDefaults"]) {
      expect(hits(hit, vocabulary), hit).not.toEqual([]);
    }
    for (const miss of ["the punderfill adapter (ADR-024)", "PunderfillAdapter", "punderfill_client", "underfilling", "fill under", "quick_preview"]) {
      expect(hits(miss, vocabulary), miss).toEqual([]);
    }
  });

  it("finds none in the platform modules", () => {
    const scanned = PLATFORM_ROOTS.flatMap((root) => files(join(ROOT, root)));
    expect(scanned.length).toBeGreaterThan(100);
    const found: string[] = [];
    for (const path of scanned) {
      readFileSync(path, "utf8").split("\n").forEach((line, i) => {
        if (hits(line, vocabulary).length) found.push(`${relative(ROOT, path)}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(found).toEqual([]);
  });
});
