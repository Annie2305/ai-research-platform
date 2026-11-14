import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, findPgBin, startLocalPostgres, stopLocalPostgres } from "./local-postgres.ts";

/**
 * `npm run db:local -w @arp/api -- start|stop|status`: a local PostgreSQL without Docker.
 * Env: ARP_PG_DATA (data directory, default <tmpdir>/arp-local-pg), ARP_PG_PORT (default 55432), PG_BIN.
 */
const dataDir = process.env.ARP_PG_DATA ?? join(tmpdir(), "arp-local-pg");
const port = Number(process.env.ARP_PG_PORT ?? 55432);
const command = process.argv[2];

if (command === "start") {
  const { serverUrl } = startLocalPostgres(dataDir, port);
  const url = await createDatabase(serverUrl, "arp");
  console.log(`PostgreSQL running (data: ${dataDir}).\nDATABASE_URL=${url}`);
} else if (command === "stop") {
  stopLocalPostgres(dataDir);
  console.log("PostgreSQL stopped.");
} else if (command === "status") {
  try {
    console.log(execFileSync(join(findPgBin(), "pg_ctl"), ["-D", dataDir, "status"], { encoding: "utf8" }));
  } catch {
    console.log(`Not running (data: ${dataDir}).`);
  }
} else {
  console.error("usage: db-local.ts start|stop|status");
  process.exitCode = 64;
}
