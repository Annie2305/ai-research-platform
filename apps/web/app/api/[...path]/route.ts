import { apiBackendFor, appContentSecurityPolicy, contentOrigin } from "@/lib/api-backend";
import { downstreamResponseHeaders, loggableFetchError, loggablePath, upstreamRequestHeaders } from "@/lib/api-proxy";

/**
 * Same-origin `/api` proxy (AR-11.5). The backend is chosen per request from the environment (`lib/api-backend.ts`),
 * so the built image needs no rebuild per deployment (ticket 44). Bodies stream both ways: uploads up to 50 MiB are
 * never buffered here, and run event streams (SSE) and ranged downloads pass through as they arrive.
 * An unreachable backend gives 502 with the API's error envelope. Header rules and log redaction: `lib/api-proxy.ts`.
 */
export const dynamic = "force-dynamic";

const NO_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

async function forward(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const target = `${apiBackendFor(url.pathname)}${url.pathname}${url.search}`;

  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers: upstreamRequestHeaders(request.headers),
      body: hasBody ? request.body : undefined,
      // Streaming a request body requires half duplex (undici).
      ...(hasBody ? { duplex: "half" } : {}),
      redirect: "manual",
      cache: "no-store",
      signal: request.signal,
    } as RequestInit);
  } catch (e) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    // Never the raw path, URL or error message: each can carry a download token (security-boundaries §7).
    console.error(`api proxy: ${request.method} ${loggablePath(url.pathname)} failed: ${loggableFetchError(e)}`);
    return Response.json(
      { code: "internal", message: "The platform API is unreachable. Try again shortly.", request_id: "", retryable: true },
      { status: 502 },
    );
  }

  const out = downstreamResponseHeaders(upstream.headers);
  // As with the former rewrites: the backend's own CSP (sandboxed bytes) wins, otherwise the app's applies.
  if (!out.has("content-security-policy")) out.set("content-security-policy", appContentSecurityPolicy(contentOrigin(), process.env.NODE_ENV !== "production"));
  const body = NO_BODY_STATUS.has(upstream.status) || request.method === "HEAD" ? null : upstream.body;
  return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}

export const GET = forward;
export const HEAD = forward;
export const POST = forward;
export const PUT = forward;
export const PATCH = forward;
export const DELETE = forward;
export const OPTIONS = forward;
