import path from "node:path";
import type { NextConfig } from "next";

/**
 * The app talks to the platform API through a same-origin /api proxy (AR-11.5). Since ticket 44 that proxy is the
 * route handler `app/api/[...path]/route.ts` and the CSP is set by `proxy.ts`, both reading PLATFORM_API_URL,
 * MOCK_API_URL and NEXT_PUBLIC_CONTENT_ORIGIN per request (`lib/api-backend.ts`). Rewrites and headers here would be
 * evaluated at build time and frozen into the image, which company CI builds once for every environment.
 */
const repoRoot = path.resolve(process.cwd(), "../..");

const nextConfig: NextConfig = {
  // The Next.js menu has its own theme preference, unrelated to the application.
  devIndicators: false,
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  transpilePackages: ["@arp/shared-types"],
  // Production image (apps/web/Dockerfile): a self-contained server.js with only the traced files. The tracing root
  // is the monorepo root so the workspace packages and hoisted node_modules are included (Turbopack's root must match).
  output: "standalone",
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot },
  // Nothing uses next/image. Its optimizer (/_next/image?url=…) would fetch same-origin URLs, including single-use
  // download links, and serve them with a public cache lifetime; `unoptimized` makes that endpoint 404 (ticket 44).
  images: { unoptimized: true },
  // `next dev` would log every request's raw path, and paths can carry download tokens (security-boundaries §7).
  logging: { incomingRequests: false },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
};

export default nextConfig;
