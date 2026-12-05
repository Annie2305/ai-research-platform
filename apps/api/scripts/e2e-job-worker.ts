/**
 * The real-backend E2E's job-worker (ticket 27): when a container engine is available it first starts a Sandbox
 * Manager as Compose configures it (ticket 26's harness, limits reduced for a development VM), then runs the job-worker
 * as its only client. Without an engine it runs the job-worker alone (the Python spec skips with the reason). Removes
 * the manager and everything it created when it stops (SIGTERM/SIGINT from Playwright, or the job-worker exiting).
 */
import { spawn } from "node:child_process";
import { ensureImages, SKIP_REASON, startManager, TEST_LIMITS, type Manager } from "../../sandbox-manager/test/harness.ts";

let manager: Manager | undefined;
const env: NodeJS.ProcessEnv = { ...process.env };
if (SKIP_REASON) {
  console.log(`e2e-job-worker: no Sandbox Manager (${SKIP_REASON})`);
} else {
  manager = await startManager(ensureImages(), TEST_LIMITS);
  Object.assign(env, { SANDBOX_MANAGER_URL: manager.url, SANDBOX_MANAGER_TOKEN: manager.token, PYTHON_POLL_INTERVAL_MS: "250" });
  console.log(`e2e-job-worker: Sandbox Manager ${manager.container} at ${manager.url}`);
}

const child = spawn(process.execPath, ["--import", "tsx", "src/job-worker/main.ts"], { env, stdio: "inherit" });
let stopped = false;
const stop = (code: number) => {
  if (stopped) return;
  stopped = true;
  manager?.stop();
  process.exit(code);
};
// Removal starts at once (Playwright allows `gracefulShutdown.timeout` before it kills the process group); the
// job-worker gets the same signal and is stateless between passes (AC-07).
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    child.kill(signal);
    stop(0);
  });
}
child.on("exit", (code) => stop(code ?? 0));
