import type { NextConfig } from "next";

/** Phase 1: the app talks to the mock API through a same-origin /api proxy (AR-11.5). */
const MOCK_API_URL = process.env.MOCK_API_URL ?? "http://localhost:8080";
const CONTENT_ORIGIN = process.env.NEXT_PUBLIC_CONTENT_ORIGIN ?? "http://localhost:8081";

const nextConfig: NextConfig = {
  transpilePackages: ["@arp/shared-types"],
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${MOCK_API_URL}/api/:path*` }];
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
