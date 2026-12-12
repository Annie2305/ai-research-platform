import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The Python Mock Simulator (ticket 21) as a test subprocess on loopback, holding only the SHA-256 verifier of
 * `token`. Python comes from `MOCK_SIMULATOR_PYTHON`, else `apps/mock-simulator/.venv` (README › Mock Simulator), else
 * `python3`; it needs `tests/simulator-contract/requirements.txt`.
 */
export const SIMULATOR_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../mock-simulator");
const VENV_PYTHON = join(SIMULATOR_DIR, ".venv/bin/python");
export const PYTHON = process.env.MOCK_SIMULATOR_PYTHON ?? (existsSync(VENV_PYTHON) ? VENV_PYTHON : "python3");

export interface MockSimulatorProcess { base: string; stop: () => Promise<void> }

export async function startMockSimulator(port: number, token: string): Promise<MockSimulatorProcess> {
  const child: ChildProcess = spawn(PYTHON, ["-m", "mock_simulator"], {
    cwd: SIMULATOR_DIR,
    // Only what the mock needs: never the test process's own environment (credentials, keys).
    env: { PATH: process.env.PATH ?? "", SIMULATOR_TOKEN_SHA256: createHash("sha256").update(token).digest("hex"), MOCK_SIMULATOR_PORT: String(port), PYTHONDONTWRITEBYTECODE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += String(d); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`mock simulator did not start: ${stderr}`)), 15_000);
    child.stdout!.on("data", (d) => { if (String(d).includes("listening on")) { clearTimeout(timer); resolve(); } });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`mock simulator exited ${code}: ${stderr}`)); });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    stop: () => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
    }),
  };
}
