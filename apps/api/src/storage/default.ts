import type pg from "pg";
import { ConfigError, DEV_AUTH_ENVIRONMENTS } from "../config.ts";
import { loadObjectStore, loadStoragePolicy, type StoragePolicy } from "./config.ts";
import type { ObjectStore } from "./object-store.ts";
import { FAULT_POINTS, InjectedFault, Storage, type FaultHook, type FaultPoint, type StorageOptions } from "./storage.ts";

interface StorageSetup { store: ObjectStore; policy: StoragePolicy; options?: StorageOptions }
let configured: StorageSetup | undefined;

/** Entry points (API, agent-worker, job-worker, tests) configure storage once; otherwise it comes from the environment. */
export function configureStorage(setup: StorageSetup): void { configured = setup; }

export function storageSetupFromEnv(env: NodeJS.ProcessEnv = process.env): StorageSetup {
  return { store: loadObjectStore(env), policy: loadStoragePolicy(env) };
}

/** `STORAGE_TEST_FAULT=<point>:<hang|crash>` (R-24 storage fault point). Refused outside local and ci. */
export function faultFromEnv(env: NodeJS.ProcessEnv, log: (msg: string, fields: Record<string, unknown>) => void): FaultHook | undefined {
  const raw = env.STORAGE_TEST_FAULT?.trim();
  if (!raw) return undefined;
  if (!(DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(env.DEPLOYMENT_ENV?.trim() ?? "")) throw new ConfigError("STORAGE_TEST_FAULT is a test hook and is allowed only when DEPLOYMENT_ENV is local or ci.");
  const [point, mode] = raw.split(":");
  if (!(FAULT_POINTS as readonly string[]).includes(point!) || !["hang", "crash"].includes(mode!)) throw new ConfigError(`STORAGE_TEST_FAULT must be <fault point>:<hang|crash> (got ${JSON.stringify(raw)}).`);
  return async (p) => {
    if (p !== point) return;
    log("storage test fault reached", { point: p, mode });
    if (mode === "crash") throw new InjectedFault(p as FaultPoint);
    await new Promise(() => {}); // hang until killed
  };
}

export function defaultStorage(pool: pg.Pool): Storage {
  configured ??= storageSetupFromEnv();
  return new Storage(pool, configured.store, configured.policy, configured.options);
}
