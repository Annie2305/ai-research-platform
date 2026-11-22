/**
 * Liveness of the web server (Kubernetes probes, compose healthcheck; ticket 44). It checks this process only: the
 * API has its own `/healthz`, so a down API doesn't restart every web pod.
 */
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok" });
}
