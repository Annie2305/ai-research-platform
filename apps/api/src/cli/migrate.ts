import { assertSyntheticDataAllowed } from "../config.ts";
import { dropAll, migrateUp } from "../db/migrate.ts";
import { createPool } from "../db/pool.ts";
import { syncBuiltinTools } from "../catalog/builtin-tools.ts";

/**
 * `up`: apply pending migrations (any environment).
 * `reset`: drop the public schema, then apply every migration. Local and CI only.
 */
const command = process.argv[2] ?? "up";
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(78);
}
if (command !== "up" && command !== "reset") {
  console.error(`usage: migrate.ts up|reset (got ${command})`);
  process.exit(64);
}

const pool = createPool(url);
try {
  if (command === "reset") {
    assertSyntheticDataAllowed("reset the database");
    await dropAll(pool);
  }
  const applied = await migrateUp(pool);
  await syncBuiltinTools(pool);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "migrations: up to date");
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
