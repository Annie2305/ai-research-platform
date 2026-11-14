import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * A throwaway Redis for machines without Docker, the counterpart of `local-postgres.ts`. The API tests use it when
 * TEST_REDIS_URL isn't set, and `npm run redis:local -w @arp/api -- start|stop|status` runs one for local
 * development and E2E. 127.0.0.1 only, no persistence (Redis is never the system of record, ADR-008).
 * Binaries: REDIS_BIN (directory), then PATH, then the usual Homebrew and Debian locations.
 */

const CANDIDATE_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

export function findRedisBin(): string {
  if (process.env.REDIS_BIN) return process.env.REDIS_BIN;
  const which = spawnSync("which", ["redis-server"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) return join(which.stdout.trim(), "..");
  const dir = CANDIDATE_BIN_DIRS.find((d) => existsSync(join(d, "redis-server")));
  if (dir) return dir;
  throw new Error("redis-server not found. Install Redis (for example `brew install redis`) and set REDIS_BIN, or point TEST_REDIS_URL / REDIS_URL at a running server.");
}

export interface LocalRedis {
  url: string;
  stop: () => void;
}

/** Starts a daemonised redis-server on `port` with its pid file and log in `dir`. */
export function startLocalRedis(dir: string, port: number): LocalRedis {
  mkdirSync(dir, { recursive: true });
  const bin = findRedisBin();
  execFileSync(join(bin, "redis-server"), [
    "--port", String(port),
    "--bind", "127.0.0.1",
    "--protected-mode", "yes",
    "--save", "",
    "--appendonly", "no",
    "--dir", dir,
    "--pidfile", join(dir, "redis.pid"),
    "--logfile", join(dir, "redis.log"),
    "--daemonize", "yes",
  ], { stdio: "ignore" });
  // Wait until it answers.
  for (let i = 0; i < 50; i++) {
    const ping = spawnSync(join(bin, "redis-cli"), ["-p", String(port), "ping"], { encoding: "utf8" });
    if (ping.stdout.trim() === "PONG") return { url: `redis://127.0.0.1:${port}`, stop: () => stopLocalRedis(port) };
    spawnSync("sleep", ["0.1"]);
  }
  throw new Error(`redis-server did not start on port ${port}; see ${join(dir, "redis.log")}`);
}

export function stopLocalRedis(port: number): void {
  spawnSync(join(findRedisBin(), "redis-cli"), ["-p", String(port), "shutdown", "nosave"], { stdio: "ignore" });
}
