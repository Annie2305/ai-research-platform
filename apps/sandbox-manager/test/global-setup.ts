// Prints why the container suites will be skipped (vitest hides console output from skipped files).
import { runtimeUnavailable } from "./harness.ts";

export default function setup() {
  const reason = runtimeUnavailable();
  if (reason && process.env.SANDBOX_TESTS_REQUIRED !== "1") {
    console.warn(`\n[sandbox-manager] AC-13 and Compose topology suites SKIPPED: ${reason}. Set SANDBOX_TESTS_REQUIRED=1 to fail instead.\n`);
  }
}
