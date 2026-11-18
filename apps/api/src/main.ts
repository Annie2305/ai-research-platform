import { createAgentRunQueue, createRedis } from "./agent/redis.ts";
import { buildApp, buildContentApp } from "./app.ts";
import { syncBuiltinTools } from "./catalog/builtin-tools.ts";
import { loadModelPolicy } from "./catalog/model-policy.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createPool } from "./db/pool.ts";
import { createDevAuthenticator } from "./identity/dev-auth.ts";
import { configureStorage, storageSetupFromEnv } from "./storage/default.ts";

/** API entry point. Configuration is checked before anything connects or listens (dev auth kill switch, AR-13.2). */
async function main() {
  let config;
  let modelPolicy;
  try {
    config = loadConfig();
    modelPolicy = loadModelPolicy();
    configureStorage(storageSetupFromEnv()); // object store and staging policy (ADR-003)
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`api: ${e.message}`);
      process.exit(78); // EX_CONFIG
    }
    throw e;
  }

  const pool = createPool(config.databaseUrl);
  await syncBuiltinTools(pool); // builtin tool definitions are published from code on deploy (AR-4.4)
  const redis = createRedis(config.redisUrl, "api");
  const agentQueue = createAgentRunQueue(createRedis(config.redisUrl, "api-queue"));
  const app = buildApp({
    pool,
    redis,
    agentQueue,
    authenticate: createDevAuthenticator(pool, config.devAuthDefaultSubject),
    modelPolicy,
    logger: { level: process.env.LOG_LEVEL ?? "info" },
    content: { contentOrigin: config.contentOrigin, appOrigin: config.appOrigin },
    lineageRedactionKey: config.lineageRedactionKey,
  });
  const contentApp = buildContentApp({ pool, content: { contentOrigin: config.contentOrigin, appOrigin: config.appOrigin }, logger: { level: process.env.LOG_LEVEL ?? "info" } });

  const shutdown = async (signal: string) => {
    app.log.info(`${signal}: shutting down`);
    await app.close();
    await contentApp.close();
    await agentQueue.close();
    redis.disconnect();
    await pool.end();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  app.log.info({ deployment_env: config.deploymentEnv, auth_mode: config.authMode }, "starting");
  await app.listen({ host: config.host, port: config.port });
  await contentApp.listen({ host: config.host, port: config.contentPort });
  app.log.info({ content_origin: config.contentOrigin, app_origin: config.appOrigin }, "content origin listening");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
