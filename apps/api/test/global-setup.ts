import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { migrateUp } from "../src/db/migrate.ts";
import { syncBuiltinTools } from "../src/catalog/builtin-tools.ts";
import { createPool } from "../src/db/pool.ts";
import { createDatabase, dropDatabase, freePort, startLocalPostgres } from "../scripts/local-postgres.ts";
import { startLocalRedis } from "../scripts/local-redis.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** A fresh, migrated database for this test run. */
    databaseUrl: string;
    /** A Redis for this test run (agent queue and run event streams). */
    redisUrl: string;
    /** The run's object store: a throwaway directory, or a fresh prefix-free bucket on TEST_S3_ENDPOINT (MinIO). */
    objectStore: { kind: "filesystem"; root: string } | { kind: "s3"; endpoint: string; bucket: string; region: string };
  }
}

/**
 * HTTP-seam tests run against real PostgreSQL (ADR-006 seam 1).
 * TEST_DATABASE_URL (a server URL, no database name; e.g. the Compose postgres) is used when set.
 * Otherwise a throwaway server is started from the local PostgreSQL binaries and removed afterwards.
 * Either way the run gets its own database, created and migrated here and dropped at the end.
 * Redis likewise: TEST_REDIS_URL when set (tests use unique keys per run ID), otherwise a throwaway local server.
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
  let redisUrl = process.env.TEST_REDIS_URL;
  let stopRedis = () => {};
  if (!redisUrl) {
    const redisDir = mkdtempSync(join(tmpdir(), "arp-api-test-redis-"));
    try {
      const local = startLocalRedis(redisDir, await freePort());
      redisUrl = local.url;
      stopRedis = () => {
        local.stop();
        rmSync(redisDir, { recursive: true, force: true });
      };
    } catch (e) {
      stopServer();
      throw e;
    }
  }
  project.provide("redisUrl", redisUrl);

  // TEST_S3_ENDPOINT (+ AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY) runs storage against S3-compatible MinIO, in a bucket
  // created for this run. Otherwise objects go to a throwaway directory.
  let removeObjects = async () => {};
  const s3Endpoint = process.env.TEST_S3_ENDPOINT?.trim();
  if (s3Endpoint) {
    const { CreateBucketCommand, S3Client } = await import("@aws-sdk/client-s3");
    const bucket = `arp-test-${process.pid}-${Date.now().toString(36)}`;
    const client = new S3Client({ endpoint: s3Endpoint, region: "us-east-1", forcePathStyle: true });
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    client.destroy();
    project.provide("objectStore", { kind: "s3", endpoint: s3Endpoint, bucket, region: "us-east-1" });
  } else {
    const root = mkdtempSync(join(tmpdir(), "arp-api-test-objects-"));
    project.provide("objectStore", { kind: "filesystem", root });
    removeObjects = async () => rmSync(root, { recursive: true, force: true });
  }

  const dbName = `arp_test_${process.pid}_${Date.now().toString(36)}`;
  try {
    const databaseUrl = await createDatabase(serverUrl, dbName);
    const pool = createPool(databaseUrl);
    try {
      await migrateUp(pool);
      await syncBuiltinTools(pool);
    } finally {
      await pool.end();
    }
    project.provide("databaseUrl", databaseUrl);
  } catch (e) {
    stopServer(); // never leave a throwaway server running
    stopRedis();
    throw e;
  }

  return async () => {
    await dropDatabase(serverUrl!, dbName).catch((e) => console.error("drop test database:", e));
    stopServer();
    stopRedis();
    await removeObjects();
  };
}
