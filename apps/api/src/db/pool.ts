import pg from "pg";
import { safeFailureLog } from "./unavailable.ts";

/** Every process (api, agent-worker, job-worker, migrate and seed CLIs) builds its pool here. */
export function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // An idle client losing its connection must not crash the process; the next query reconnects.
  // Logged by allowlisted code and a fixed description only: an error message could carry connection details.
  pool.on("error", (e) => console.error(JSON.stringify({ level: "error", msg: "postgres pool error", ...safeFailureLog(e) })));
  // pg-pool drops its own `error` listener while a client is checked out, and a client whose socket dies emits `error`:
  // with no listener that is an uncaught exception that kills the process (ticket 6-09). The query in flight (or the
  // next one) rejects anyway, so the request still fails, with 503; here it is only logged.
  pool.on("connect", (client) => {
    client.on("error", (e) => console.warn(JSON.stringify({ level: "warn", msg: "postgres client lost its connection", ...safeFailureLog(e) })));
  });
  return pool;
}

/** Runs `fn` in one transaction on one connection. */
export async function inTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
