import { NextResponse } from "next/server";
import { appContentSecurityPolicy, contentOrigin } from "@/lib/api-backend";

/**
 * Sets the app CSP per request (security-boundaries §5.3), so `NEXT_PUBLIC_CONTENT_ORIGIN` is read when the server
 * runs, not frozen at build time like `next.config.ts` headers (ticket 44). `/api` is excluded: a proxy buffers
 * request bodies (10 MB by default), and `/api` carries 50 MiB uploads; its route handler sets the same CSP.
 */
export function proxy() {
  const response = NextResponse.next();
  response.headers.set("Content-Security-Policy", appContentSecurityPolicy(contentOrigin(), process.env.NODE_ENV !== "production"));
  return response;
}

export const config = {
  matcher: "/((?!api/).*)",
};
