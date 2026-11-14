/**
 * API configuration, read once at startup. Invalid configuration stops the process before it listens.
 *
 * Dev auth kill switch (AR-13.2, security-boundaries §7, R-18): the API refuses to start when
 * `AUTH_MODE=dev` and `DEPLOYMENT_ENV` isn't `local` or `ci`. An unset `DEPLOYMENT_ENV` is not `local`.
 */

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Deployment environments in which the dev identity provider may run. */
export const DEV_AUTH_ENVIRONMENTS = ["local", "ci"] as const;

export interface ApiConfig {
  deploymentEnv: string;
  authMode: "dev";
  /** Subject used when a request carries no `x-dev-user` header; unauthenticated if unset. */
  devAuthDefaultSubject: string | undefined;
  databaseUrl: string;
  /** Agent queue and run event streams (ADR-001, ADR-008). */
  redisUrl: string;
  host: string;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const deploymentEnv = env.DEPLOYMENT_ENV?.trim() ?? "";
  const authMode = env.AUTH_MODE?.trim() ?? "";

  if (!authMode) throw new ConfigError("AUTH_MODE is required (the only mode implemented so far is `dev`).");
  if (authMode === "dev") {
    if (!(DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(deploymentEnv)) {
      throw new ConfigError(
        `Refusing to start: AUTH_MODE=dev is allowed only when DEPLOYMENT_ENV is local or ci (got ${JSON.stringify(deploymentEnv || "<unset>")}).`,
      );
    }
  } else {
    // SSO arrives with F-29. Until then, any other mode is a configuration error, never a silent fallback.
    throw new ConfigError(`AUTH_MODE=${JSON.stringify(authMode)} is not supported yet.`);
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is required.");

  const redisUrl = env.REDIS_URL?.trim();
  if (!redisUrl) throw new ConfigError("REDIS_URL is required.");

  const port = Number(env.API_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`API_PORT must be a port number (got ${env.API_PORT}).`);

  const subject = env.DEV_AUTH_DEFAULT_USER?.trim() || undefined;
  return {
    deploymentEnv,
    authMode: "dev",
    devAuthDefaultSubject: subject,
    databaseUrl,
    redisUrl,
    host: env.API_HOST?.trim() || "0.0.0.0",
    port,
  };
}

/** Seeding synthetic data or wiping the database is allowed only where dev auth is. */
export function assertSyntheticDataAllowed(action = "seed synthetic data", env: NodeJS.ProcessEnv = process.env): void {
  const deploymentEnv = env.DEPLOYMENT_ENV?.trim() ?? "";
  if (!(DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(deploymentEnv)) {
    throw new ConfigError(`Refusing to ${action}: DEPLOYMENT_ENV must be local or ci (got ${JSON.stringify(deploymentEnv || "<unset>")}).`);
  }
}
