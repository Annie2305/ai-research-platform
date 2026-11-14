import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type pg from "pg";

/**
 * Versioned, forward-only SQL migrations (AR-9.1).
 *
 * - Files in `apps/api/migrations` named `NNNN_description.sql` run in version order, each in its own transaction.
 * - `schema_migrations` records each applied version with a SHA-256 of its file. An applied file that has
 *   since changed stops the run: migrations are immutable once applied; fix forward with a new file.
 * - A session advisory lock serialises concurrent runners (for example two API replicas starting together).
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const LOCK_KEY = 7_093_101; // arbitrary constant, unique to this runner
const FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;

export interface Migration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort();
  const out: Migration[] = [];
  for (const name of names) {
    const m = FILE_RE.exec(name);
    if (!m) throw new Error(`Migration file name must look like 0001_description.sql: ${name}`);
    const sql = await readFile(dir + name, "utf8");
    if (out.some((x) => x.version === m[1])) throw new Error(`Duplicate migration version ${m[1]}`);
    out.push({ version: m[1]!, name, sql, checksum: createHash("sha256").update(sql).digest("hex") });
  }
  return out;
}

/** Applies every pending migration. Returns the names applied by this call. */
export async function migrateUp(pool: pg.Pool, dir = MIGRATIONS_DIR): Promise<string[]> {
  const migrations = await loadMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text        PRIMARY KEY,
      name       text        NOT NULL,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = new Map(
      (await client.query<{ version: string; checksum: string; name: string }>("SELECT version, name, checksum FROM schema_migrations")).rows.map((r) => [r.version, r]),
    );
    for (const [version, row] of applied) {
      const file = migrations.find((m) => m.version === version);
      if (!file) throw new Error(`Applied migration ${row.name} is missing from ${dir}`);
      if (file.checksum !== row.checksum) throw new Error(`Applied migration ${row.name} was changed after it ran; add a new migration instead`);
    }
    const done: string[] = [];
    for (const m of migrations) {
      if (applied.has(m.version)) continue;
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [m.version, m.name, m.checksum]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${m.name} failed: ${(e as Error).message}`, { cause: e });
      }
      done.push(m.name);
    }
    return done;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

/** Drops everything in the `public` schema. Local and CI only (callers check `assertSyntheticDataAllowed`). */
export async function dropAll(pool: pg.Pool): Promise<void> {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
}
