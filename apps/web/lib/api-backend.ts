/**
 * Which backend serves a same-origin `/api` request (AR-11.5, ticket 09), decided per request from the server's
 * environment so one built image runs anywhere (ticket 44: company CI builds it once, Kubernetes sets the variables).
 * `next.config.ts` rewrites were evaluated at build time and frozen into the build, so they couldn't do this.
 *
 * Routes the real API implements go to `PLATFORM_API_URL` when it's set; every other route still goes to the mock at
 * `MOCK_API_URL`. Without `PLATFORM_API_URL`, everything goes to the mock (Phase 1). File metadata, bytes and preview
 * requests stay on one backend. Add a route to REAL_API_ROUTES when the real API implements it.
 */

/**
 * Routes served by the real API (`:name` matches exactly one path segment).
 * Ticket 11 adds cancellation to the real API chat routes.
 */
export const REAL_API_ROUTES = [
  "/api/v1/workbenches/:workbenchId/files",
  "/api/v1/workbenches/:workbenchId/shared",
  "/api/v1/workbenches/:workbenchId/search",
  "/api/v1/workbenches/:workbenchId/trash", // HC-06: the Trash and its restores stay with the file routes
  "/api/v1/folders", "/api/v1/folders/:folderId", "/api/v1/folders/:folderId/restore",
  "/api/v1/files/:fileId", "/api/v1/files/:fileId/content", "/api/v1/files/:fileId/restore",
  "/api/v1/files/:fileId/copy", "/api/v1/files/:fileId/versions",
  "/api/v1/files/:fileId/versions/:versionId/content",
  "/api/v1/files/:fileId/versions/:versionId/restore",
  // Preview tokens are deliberately routed to the real backend as well: never mix real versions with mock bytes.
  "/api/v1/files/:fileId/versions/:versionId/preview-token",
  "/api/v1/files/:fileId/versions/:versionId/download-link", "/api/v1/downloads/:token",
  "/api/v1/catalog/models", "/api/v1/catalog/tools", "/api/v1/catalog/skills",
  "/api/v1/workbenches/:workbenchId/agent-config",
  "/api/v1/workbenches/:workbenchId/agent-config/versions",
  "/api/v1/workbenches/:workbenchId/agent-config/bundle-updates",
  "/api/v1/agent-config-versions/:versionId",
  "/api/v1/workbenches/:workbenchId/library/items",
  "/api/v1/workbenches/:workbenchId/library/items/:itemId/fork",
  "/api/v1/workbenches/:workbenchId/library/items/:itemId/apply",
  "/api/v1/library/items",
  "/api/v1/library/items/:itemId/versions",
  "/api/v1/library/items/:itemId/versions/:version",
  "/api/v1/library/items/:itemId/versions/:version/withdraw",
  "/api/v1/me",
  "/api/v1/workbenches",
  "/api/v1/workbenches/:workbenchId",
  "/api/v1/workbenches/:workbenchId/sessions",
  "/api/v1/sessions",
  "/api/v1/sessions/:sessionId",
  "/api/v1/sessions/:sessionId/transcript",
  "/api/v1/sessions/:sessionId/messages",
  "/api/v1/agent-runs/:runId",
  "/api/v1/agent-runs/:runId/events",
  "/api/v1/agent-runs/:runId/cancel",
  "/api/v1/lineage/files/:versionId",
  "/api/v1/lineage/agent-runs/:runId",
  // Ticket 22: simulations, their jobs, simulation lineage and the workbench event stream.
  "/api/v1/simulations", "/api/v1/simulations/:simulationId",
  "/api/v1/simulations/:simulationId/results", "/api/v1/simulations/:simulationId/cancel",
  "/api/v1/workbenches/:workbenchId/jobs", "/api/v1/jobs/:jobId", "/api/v1/jobs/:jobId/cancel",
  "/api/v1/lineage/simulations/:runId",
  "/api/v1/workbenches/:workbenchId/events",
  // Ticket 24: workbench membership.
  "/api/v1/workbenches/:workbenchId/members", "/api/v1/workbenches/:workbenchId/members/:userId",
  // Ticket 25: read-only resource grants.
  "/api/v1/resource-grants", "/api/v1/resource-grants/:grantId",
  // Ticket 27: Python execution records (with their code) and their lineage.
  "/api/v1/python-executions/:executionId", "/api/v1/lineage/python-executions/:executionId",
] as const;

const REAL_API_PATTERNS = REAL_API_ROUTES.map(
  (route) => ({ route, regex: new RegExp(`^${route.replace(/:[A-Za-z]+/g, "[^/]+")}$`) }),
);

/** The REAL_API_ROUTES pattern a pathname matches, or undefined. */
export function matchRealApiRoute(pathname: string): string | undefined {
  return REAL_API_PATTERNS.find((p) => p.regex.test(pathname))?.route;
}

export const DEFAULT_MOCK_API_URL = "http://localhost:8080";

/** Reads a variable when the request runs, never at build time (a computed key is never inlined by the bundler). */
export function runtimeEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/** The base URL to forward a pathname (`/api/...`) to, without a trailing slash. */
export function apiBackendFor(pathname: string, env: (name: string) => string | undefined = runtimeEnv): string {
  const platform = env("PLATFORM_API_URL");
  const base = platform && matchRealApiRoute(pathname) ? platform : env("MOCK_API_URL") ?? DEFAULT_MOCK_API_URL;
  return base.replace(/\/+$/, "");
}

/**
 * A bare http(s) origin (scheme, host, optional port), like the API's `CONTENT_ORIGIN` check, returned in its
 * URL-normalised form (`https://Content.Example:443` → `https://content.example`); anything else, including a `*`
 * anywhere (a CSP wildcard), is undefined.
 */
export function bareOrigin(value: string): string | undefined {
  if (value.includes("*")) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined;
  if (url.pathname !== "/" || url.search || url.hash || value.trim() !== value) return undefined;
  // Only an optional trailing slash may follow the origin as written (no "?", "#" or path, even empty ones).
  if (!/^https?:\/\/[^/?#\s]+\/?$/i.test(value)) return undefined;
  return url.origin;
}

let warnedInvalidOrigin = false;

/**
 * The content origin the app's CSP allows previews from (ADR-017; `NEXT_PUBLIC_CONTENT_ORIGIN`, read at runtime).
 * Unset means the local default. An invalid value fails closed: undefined (no preview source allowed), logged once.
 */
export function contentOrigin(env: (name: string) => string | undefined = runtimeEnv, warn: (msg: string) => void = console.error): string | undefined {
  const raw = env("NEXT_PUBLIC_CONTENT_ORIGIN");
  if (raw === undefined) return "http://localhost:8081";
  const origin = bareOrigin(raw);
  if (!origin && !warnedInvalidOrigin) {
    warnedInvalidOrigin = true;
    warn(`NEXT_PUBLIC_CONTENT_ORIGIN must be one bare http(s) origin such as https://content.example (got ${JSON.stringify(raw)}); previews are blocked by the CSP until it is fixed.`);
  }
  return origin;
}

/** App CSP (security-boundaries §5.3): previews may only be framed or loaded from the content origin. */
export function appContentSecurityPolicy(origin: string | undefined, isDev: boolean): string {
  const scriptSrc = isDev ? "'self' 'unsafe-eval' 'unsafe-inline'" : "'self' 'unsafe-inline'";
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    origin ? `img-src 'self' data: blob: ${origin}` : "img-src 'self' data: blob:",
    `frame-src ${origin ?? "'none'"}`,
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
  ].join("; ");
}
