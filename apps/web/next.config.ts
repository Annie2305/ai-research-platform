import type { NextConfig } from "next";

/**
 * The app talks to the platform API through a same-origin /api proxy (AR-11.5).
 *
 * Backend selection (ticket 09): routes the real API implements go to PLATFORM_API_URL when it's set; every other
 * route still goes to the mock at MOCK_API_URL. Without PLATFORM_API_URL, everything goes to the mock (Phase 1).
 * The dev seeds share user/workbench IDs (`DEV_SEED`), but their files are independent. File metadata, bytes and
 * preview requests stay on one backend. Add a route to REAL_API_ROUTES when the real API implements it.
 */
const MOCK_API_URL = process.env.MOCK_API_URL ?? "http://localhost:8080";
const PLATFORM_API_URL = process.env.PLATFORM_API_URL;
const CONTENT_ORIGIN = process.env.NEXT_PUBLIC_CONTENT_ORIGIN ?? "http://localhost:8081";

/**
 * Routes served by the real API (path-to-regexp; `:id` matches one segment only).
 * Ticket 11 adds cancellation to the real API chat routes.
 */
const REAL_API_ROUTES = [
  "/api/v1/workbenches/:workbenchId/files",
  "/api/v1/workbenches/:workbenchId/shared",
  "/api/v1/workbenches/:workbenchId/search",
  "/api/v1/folders", "/api/v1/folders/:folderId",
  "/api/v1/files/:fileId", "/api/v1/files/:fileId/content",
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
];

const nextConfig: NextConfig = {
  // The Next.js menu has its own theme preference, unrelated to the application.
  devIndicators: false,
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  transpilePackages: ["@arp/shared-types"],
  async rewrites() {
    // Rewrites are tried in order; the first match wins.
    const real = PLATFORM_API_URL ? REAL_API_ROUTES.map((source) => ({ source, destination: `${PLATFORM_API_URL}${source}` })) : [];
    return [...real, { source: "/api/:path*", destination: `${MOCK_API_URL}/api/:path*` }];
  },
  async headers() {
    // App CSP (security-boundaries §5.3): previews may only be framed or loaded from the content origin.
    const isDev = process.env.NODE_ENV !== "production";
    const scriptSrc = isDev ? "'self' 'unsafe-eval' 'unsafe-inline'" : "'self' 'unsafe-inline'";
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              `script-src ${scriptSrc}`,
              "style-src 'self' 'unsafe-inline'",
              `img-src 'self' data: blob: ${CONTENT_ORIGIN}`,
              `frame-src ${CONTENT_ORIGIN}`,
              "connect-src 'self'",
              "object-src 'none'",
              "base-uri 'none'",
            ].join("; "),
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
};

export default nextConfig;
