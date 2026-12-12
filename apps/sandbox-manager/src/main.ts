/**
 * Sandbox Manager entry point (ticket 26, ADR-016, RA-01 C1–C6). A dedicated container: the only holder of the
 * container runtime socket, with no DB, S3, Redis, LLM or application credentials (`loadConfig` refuses them).
 */
import { ConfigError, loadConfig } from "./config.ts";
import { SandboxManager } from "./manager.ts";
import { buildServer } from "./server.ts";

const log = (msg: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }));

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`sandbox-manager: ${e.message}`);
      process.exit(2);
    }
    throw e;
  }
  const manager = new SandboxManager(config, undefined, log);
  await manager.start();
  const server = buildServer(manager, config.tokenSha256, log);
  server.listen(config.port, config.host, () => log("sandbox-manager started", { host: config.host, port: config.port, limits: config.limits }));

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log("sandbox-manager stopping", { signal });
    server.close();
    await manager.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(`sandbox-manager: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
