import { createApiServer, createContentServer } from "./http.ts";
import { seed } from "./seed.ts";
import { Store } from "./store.ts";

const API_PORT = Number(process.env.MOCK_API_PORT ?? 8080);
const CONTENT_PORT = Number(process.env.MOCK_CONTENT_PORT ?? 8081);
const APP_ORIGIN = process.env.APP_ORIGIN ?? "http://localhost:3000";
const CONTENT_ORIGIN = process.env.CONTENT_ORIGIN ?? `http://localhost:${CONTENT_PORT}`;

const store = new Store({ runStepMs: Number(process.env.MOCK_RUN_STEP_MS ?? 120), trashRetentionDays: Number(process.env.TRASH_RETENTION_DAYS ?? 30) });
const ids = seed(store);
const config = { appOrigin: APP_ORIGIN, contentOrigin: CONTENT_ORIGIN, defaultUserId: ids.researcher };

createApiServer(store, config).listen(API_PORT, () => console.log(`mock API on http://localhost:${API_PORT}`));
createContentServer(store, config).listen(CONTENT_PORT, () => console.log(`mock content origin on ${CONTENT_ORIGIN}`));
console.log("seed:", ids);
