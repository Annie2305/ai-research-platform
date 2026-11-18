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
  /** Content-origin listener (ADR-017): its port, its public origin, and the app origin allowed to frame previews. */
  contentPort: number;
  contentOrigin: string;
  appOrigin: string;
  /** HMAC key for redacted lineage references (ADR-020); required outside local and ci. */
  lineageRedactionKey: string;
}

/** Development-only redaction key: fine for synthetic data, refused outside local and ci. */
export const DEV_LINEAGE_REDACTION_KEY = "arp-local-only-lineage-redaction-key";

function origin(name: string, raw: string | undefined, fallback: string): string {
  const value = raw?.trim() || fallback;
  let url: URL;
  try { url = new URL(value); } catch { throw new ConfigError(`${name} must be an origin such as http://localhost:8081 (got ${JSON.stringify(value)}).`); }
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== value.replace(/\/+$/, "")) throw new ConfigError(`${name} must be a bare origin (scheme, host, optional port), got ${JSON.stringify(value)}.`);
  return url.origin;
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

  const contentPort = Number(env.CONTENT_PORT ?? 8081);
  if (!Number.isInteger(contentPort) || contentPort < 0 || contentPort > 65535 || (contentPort === port && port !== 0)) throw new ConfigError(`CONTENT_PORT must be a port number different from API_PORT (got ${env.CONTENT_PORT}).`);
  const contentOrigin = origin("CONTENT_ORIGIN", env.CONTENT_ORIGIN, `http://localhost:${contentPort}`);
  const appOrigin = origin("APP_ORIGIN", env.APP_ORIGIN, "http://localhost:3000");
  // security-boundaries §5.1: the content origin must differ from the app origin (and in production be a separate
  // registrable domain, which is a deployment review item, not something a URL check can prove).
  if (contentOrigin === appOrigin) throw new ConfigError("CONTENT_ORIGIN must differ from APP_ORIGIN (ADR-017).");

  const lineageKey = env.LINEAGE_REDACTION_KEY?.trim();
  if (lineageKey !== undefined && lineageKey.length < 32) throw new ConfigError("LINEAGE_REDACTION_KEY must be at least 32 characters.");
  if (!lineageKey && !(DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(deploymentEnv)) throw new ConfigError("LINEAGE_REDACTION_KEY is required outside local and ci (ADR-020).");

  const subject = env.DEV_AUTH_DEFAULT_USER?.trim() || undefined;
  return {
    deploymentEnv,
    authMode: "dev",
    devAuthDefaultSubject: subject,
    databaseUrl,
    redisUrl,
    host: env.API_HOST?.trim() || "0.0.0.0",
    port,
    contentPort,
    contentOrigin,
    appOrigin,
    lineageRedactionKey: lineageKey || DEV_LINEAGE_REDACTION_KEY,
  };
}

/** Seeding synthetic data or wiping the database is allowed only where dev auth is. */
export function assertSyntheticDataAllowed(action = "seed synthetic data", env: NodeJS.ProcessEnv = process.env): void {
  const deploymentEnv = env.DEPLOYMENT_ENV?.trim() ?? "";
  if (!(DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(deploymentEnv)) {
    throw new ConfigError(`Refusing to ${action}: DEPLOYMENT_ENV must be local or ci (got ${JSON.stringify(deploymentEnv || "<unset>")}).`);
  }
}
