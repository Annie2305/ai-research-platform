// Repository lint (ticket 10). Deliberately narrow: it enforces architectural import boundaries only, not style.
//   npm run lint
// ADR-012 / component-architecture §2: only packages/agent-runtime may import Pi (@earendil-works/*; the deprecated
// @mariozechner/* names too). packages/agent-runtime/test/import-boundary.test.ts keeps a second, independent guard.
import tsParser from "@typescript-eslint/parser";

const PI_PATTERNS = ["@earendil-works/*", "@mariozechner/*"];
const PI_MESSAGE = "Only packages/agent-runtime may import Pi (ADR-012). Use @arp/agent-runtime instead.";
const PI_SOURCE = "/^@(earendil-works|mariozechner)\\u002F/";
// AP-04 (component-architecture §2): only apps/api/src/storage talks to S3 or the physical storage tables.
const S3_PATTERNS = ["@aws-sdk/*"];
const S3_MESSAGE = "Only apps/api/src/storage may use the object store (AP-04). Go through Storage or Files.";
const PHYSICAL_TABLES = "/\\b(staged_blobs|storage_objects|pack_entries|standalone_entries|staging_usage|staging_total|staging_reservations)\\b/";
const PHYSICAL_MESSAGE = "Only apps/api/src/storage may query physical storage tables (AP-04).";
const piSyntax = [
  { selector: `ImportExpression[source.value=${PI_SOURCE}]`, message: PI_MESSAGE },
  { selector: `CallExpression[callee.name='require'][arguments.0.value=${PI_SOURCE}]`, message: PI_MESSAGE },
];

export default [
  {
    ignores: ["**/node_modules/**", "**/.next/**", "**/.next-e2e/**", "**/dist/**", "**/build/**", "**/coverage/**", "test-results/**", "playwright-report/**", "**/*.d.ts"],
  },
  {
    files: ["**/*.{ts,tsx,mts,cts,js,mjs,cjs,jsx}"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    // Inline eslint-disable comments in the web app name rules of a Next.js lint setup this config does not load;
    // ignoring inline config also means the boundary cannot be switched off file by file.
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "off" },
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: PI_PATTERNS, message: PI_MESSAGE }, { group: S3_PATTERNS, message: S3_MESSAGE }] }],
      // no-restricted-imports doesn't see dynamic import() or require().
      "no-restricted-syntax": ["error", ...piSyntax],
    },
  },
  {
    files: ["apps/api/src/**"],
    ignores: ["apps/api/src/storage/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...piSyntax,
        { selector: `Literal[value=${PHYSICAL_TABLES}]`, message: PHYSICAL_MESSAGE },
        { selector: `TemplateElement[value.raw=${PHYSICAL_TABLES}]`, message: PHYSICAL_MESSAGE },
      ],
    },
  },
  {
    // The storage module itself, and the test run's bucket setup (tests inspect placement read-only, R-23).
    files: ["apps/api/src/storage/**", "apps/api/test/**"],
    rules: { "no-restricted-imports": ["error", { patterns: [{ group: PI_PATTERNS, message: PI_MESSAGE }] }] },
  },
  {
    files: ["packages/agent-runtime/**"],
    rules: { "no-restricted-imports": "off", "no-restricted-syntax": "off" },
  },
];
