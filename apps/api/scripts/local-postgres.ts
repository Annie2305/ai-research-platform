import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

/**
 * A throwaway PostgreSQL server for machines without Docker: the API tests use it when TEST_DATABASE_URL isn't
 * set, and `npm run db:local -w @arp/api -- start|stop|status` runs one for local development and E2E.
 *
 * The CLI is `scripts/db-local.ts`. Needs the PostgreSQL server binaries (initdb, pg_ctl). Found via PG_BIN, then `pg_config --bindir`, then the
 * usual Homebrew and Debian locations. TCP on 127.0.0.1 only, trust auth, no Unix socket: local use only.
 */

const CANDIDATE_BIN_DIRS = [
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
  "/opt/homebrew/opt/postgresql@16/bin",
  "/usr/lib/postgresql/16/bin",
];

export function findPgBin(): string {
  const fromEnv = process.env.PG_BIN;
  if (fromEnv) return fromEnv;
  try {
    const dir = execFileSync("pg_config", ["--bindir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (existsSync(join(dir, "pg_ctl"))) return dir;
  } catch {
    // not on PATH
  }
  const dir = CANDIDATE_BIN_DIRS.find((d) => existsSync(join(d, "pg_ctl")));
  if (dir) return dir;
  throw new Error(
    "PostgreSQL server binaries not found. Install PostgreSQL 17 (for example `brew install postgresql@17`) and set PG_BIN, " +
      "or point TEST_DATABASE_URL / DATABASE_URL at a running server (for example the Compose stack).",
  );
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

export interface LocalPostgres {
  /** Server URL without a database name. */
  serverUrl: string;
  stop: () => void;
}

export function startLocalPostgres(dataDir: string, port: number): LocalPostgres {
  const bin = findPgBin();
  const run = (cmd: string, args: string[]) => execFileSync(join(bin, cmd), args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  if (!existsSync(join(dataDir, "PG_VERSION"))) {
    run("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-locale"]);
  }
  run("pg_ctl", [
    "-D", dataDir,
    "-l", join(dataDir, "server.log"),
    "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=''`,
    "-w", "start",
  ]);
  return {
    serverUrl: `postgres://postgres@127.0.0.1:${port}`,
    stop: () => stopLocalPostgres(dataDir),
  };
}

export function stopLocalPostgres(dataDir: string): void {
  execFileSync(join(findPgBin(), "pg_ctl"), ["-D", dataDir, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
}

export async function createDatabase(serverUrl: string, name: string): Promise<string> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`invalid database name ${name}`);
  const client = new pg.Client({ connectionString: `${serverUrl}/postgres` });
  await client.connect();
  try {
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!exists.rowCount) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
  return `${serverUrl}/${name}`;
}

export async function dropDatabase(serverUrl: string, name: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`invalid database name ${name}`);
  const client = new pg.Client({ connectionString: `${serverUrl}/postgres` });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await client.end();
  }
}
