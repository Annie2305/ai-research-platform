import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { migrateUp } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { createDatabase, dropDatabase, freePort, startLocalPostgres } from "../scripts/local-postgres.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** A fresh, migrated database for this test run. */
    databaseUrl: string;
  }
}

/**
 * HTTP-seam tests run against real PostgreSQL (ADR-006 seam 1).
 * TEST_DATABASE_URL (a server URL, no database name; e.g. the Compose postgres) is used when set.
 * Otherwise a throwaway server is started from the local PostgreSQL binaries and removed afterwards.
 * Either way the run gets its own database, created and migrated here and dropped at the end.
 */
export default async function setup(project: TestProject) {
  let serverUrl = process.env.TEST_DATABASE_URL?.replace(/\/+$/, "");
  let stopServer = () => {};
  if (!serverUrl) {
    const dataDir = mkdtempSync(join(tmpdir(), "arp-api-test-pg-"));
    const local = startLocalPostgres(dataDir, await freePort());
    serverUrl = local.serverUrl;
    stopServer = () => {
      local.stop();
      rmSync(dataDir, { recursive: true, force: true });
    };
  }
  const dbName = `arp_test_${process.pid}_${Date.now().toString(36)}`;
  try {
    const databaseUrl = await createDatabase(serverUrl, dbName);
    const pool = createPool(databaseUrl);
    try {
      await migrateUp(pool);
    } finally {
      await pool.end();
    }
    project.provide("databaseUrl", databaseUrl);
  } catch (e) {
    stopServer(); // never leave a throwaway server running
    throw e;
  }

  return async () => {
    await dropDatabase(serverUrl!, dbName).catch((e) => console.error("drop test database:", e));
    stopServer();
  };
}
