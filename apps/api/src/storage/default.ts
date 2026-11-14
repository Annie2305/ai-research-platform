import type pg from "pg";
import { loadObjectStore, loadStoragePolicy, type StoragePolicy } from "./config.ts";
import type { ObjectStore } from "./object-store.ts";
import { Storage, type StorageOptions } from "./storage.ts";

interface StorageSetup { store: ObjectStore; policy: StoragePolicy; options?: StorageOptions }
let configured: StorageSetup | undefined;

/** Entry points (API, agent-worker, job-worker, tests) configure storage once; otherwise it comes from the environment. */
export function configureStorage(setup: StorageSetup): void { configured = setup; }

export function storageSetupFromEnv(env: NodeJS.ProcessEnv = process.env): StorageSetup {
  return { store: loadObjectStore(env), policy: loadStoragePolicy(env) };
}

export function defaultStorage(pool: pg.Pool): Storage {
  configured ??= storageSetupFromEnv();
  return new Storage(pool, configured.store, configured.policy, configured.options);
}
