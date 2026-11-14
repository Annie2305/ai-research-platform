import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRedisBin, startLocalRedis, stopLocalRedis } from "./local-redis.ts";

/**
 * `npm run redis:local -w @arp/api -- start|stop|status`: a local Redis without Docker.
 * Env: ARP_REDIS_DIR (default <tmpdir>/arp-local-redis), ARP_REDIS_PORT (default 56379), REDIS_BIN.
 */
const dir = process.env.ARP_REDIS_DIR ?? join(tmpdir(), "arp-local-redis");
const port = Number(process.env.ARP_REDIS_PORT ?? 56379);
const command = process.argv[2];

if (command === "start") {
  const { url } = startLocalRedis(dir, port);
  console.log(`Redis running (dir: ${dir}).\nREDIS_URL=${url}`);
} else if (command === "stop") {
  stopLocalRedis(port);
  console.log("Redis stopped.");
} else if (command === "status") {
  const ping = spawnSync(join(findRedisBin(), "redis-cli"), ["-p", String(port), "ping"], { encoding: "utf8" });
  console.log(ping.stdout.trim() === "PONG" ? `Running on port ${port}.` : `Not running on port ${port}.`);
} else {
  console.error("usage: redis-local.ts start|stop|status");
  process.exitCode = 64;
}
