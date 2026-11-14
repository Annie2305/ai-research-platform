// Repository lint (ticket 10). Deliberately narrow: it enforces architectural import boundaries only, not style.
//   npm run lint
// ADR-012 / component-architecture §2: only packages/agent-runtime may import Pi (@earendil-works/*; the deprecated
// @mariozechner/* names too). packages/agent-runtime/test/import-boundary.test.ts keeps a second, independent guard.
import tsParser from "@typescript-eslint/parser";

const PI_PATTERNS = ["@earendil-works/*", "@mariozechner/*"];
const PI_MESSAGE = "Only packages/agent-runtime may import Pi (ADR-012). Use @arp/agent-runtime instead.";
const PI_SOURCE = "/^@(earendil-works|mariozechner)\\u002F/";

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
      "no-restricted-imports": ["error", { patterns: [{ group: PI_PATTERNS, message: PI_MESSAGE }] }],
      // no-restricted-imports doesn't see dynamic import() or require().
      "no-restricted-syntax": [
        "error",
        { selector: `ImportExpression[source.value=${PI_SOURCE}]`, message: PI_MESSAGE },
        { selector: `CallExpression[callee.name='require'][arguments.0.value=${PI_SOURCE}]`, message: PI_MESSAGE },
      ],
    },
  },
  {
    files: ["packages/agent-runtime/**"],
    rules: { "no-restricted-imports": "off", "no-restricted-syntax": "off" },
  },
];
