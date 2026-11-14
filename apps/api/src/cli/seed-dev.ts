import { assertSyntheticDataAllowed } from "../config.ts";
import { seedDev } from "../db/dev-seed.ts";
import { createPool } from "../db/pool.ts";

/** Loads the synthetic dev seed. Refuses unless DEPLOYMENT_ENV is local or ci. */
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(78);
}
const pool = createPool(url);
try {
  assertSyntheticDataAllowed();
  await seedDev(pool);
  console.log("dev seed loaded");
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
