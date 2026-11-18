import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.ts";
import { loadObjectStore } from "../src/storage/config.ts";
import { faultFromEnv } from "../src/storage/default.ts";
import { FilesystemObjectStore } from "../src/storage/object-store.ts";

/**
 * Audit #11 (2026-11-16): the two storage safety switches. Outside local and ci, the filesystem object store (a pod's
 * temporary disk) and the `STORAGE_TEST_FAULT` crash/hang hook must both be refused at startup.
 */

const NOT_DEV = [{ DEPLOYMENT_ENV: "production" }, { DEPLOYMENT_ENV: "staging" }, { DEPLOYMENT_ENV: " " }, {}];
const noLog = () => {};

describe("filesystem object store", () => {
  it.each(NOT_DEV)("is refused outside local and ci (%o), whether chosen explicitly or by default", (env) => {
    expect(() => loadObjectStore({ ...env })).toThrow(ConfigError);
    expect(() => loadObjectStore({ ...env, STORAGE_BACKEND: "filesystem" })).toThrow(ConfigError);
    expect(() => loadObjectStore({ ...env, STORAGE_BACKEND: "filesystem", STORAGE_FS_ROOT: "/tmp/arp-synthetic" })).toThrow(/Refusing to use the filesystem object store/);
  });

  it.each(["local", "ci"])("is allowed in %s", (DEPLOYMENT_ENV) => {
    expect(loadObjectStore({ DEPLOYMENT_ENV, STORAGE_FS_ROOT: "/tmp/arp-synthetic" })).toBeInstanceOf(FilesystemObjectStore);
  });

  it("still lets production use S3", () => {
    expect(loadObjectStore({ DEPLOYMENT_ENV: "production", STORAGE_BACKEND: "s3", S3_BUCKET: "synthetic-bucket" })).not.toBeInstanceOf(FilesystemObjectStore);
  });
});

describe("STORAGE_TEST_FAULT", () => {
  it.each(NOT_DEV)("is refused outside local and ci (%o)", (env) => {
    expect(() => faultFromEnv({ ...env, STORAGE_TEST_FAULT: "pack.after_upload:hang" }, noLog)).toThrow(ConfigError);
    expect(() => faultFromEnv({ ...env, STORAGE_TEST_FAULT: "pack.after_upload:crash" }, noLog)).toThrow(/allowed only when DEPLOYMENT_ENV is local or ci/);
  });

  it.each(["local", "ci"])("is accepted in %s and only fires at its point", async (DEPLOYMENT_ENV) => {
    const hook = faultFromEnv({ DEPLOYMENT_ENV, STORAGE_TEST_FAULT: "pack.after_upload:crash" }, noLog);
    expect(hook).toBeTypeOf("function");
    await expect(hook!("pack.after_select", { workbenchId: "synthetic" })).resolves.toBeUndefined();
    await expect(hook!("pack.after_upload", { workbenchId: "synthetic" })).rejects.toThrow();
  });

  it("is off when unset, in every environment", () => {
    expect(faultFromEnv({ DEPLOYMENT_ENV: "production" }, noLog)).toBeUndefined();
    expect(faultFromEnv({ DEPLOYMENT_ENV: "production", STORAGE_TEST_FAULT: "  " }, noLog)).toBeUndefined();
  });

  it("rejects an unknown point or mode", () => {
    expect(() => faultFromEnv({ DEPLOYMENT_ENV: "ci", STORAGE_TEST_FAULT: "pack.nowhere:crash" }, noLog)).toThrow(ConfigError);
    expect(() => faultFromEnv({ DEPLOYMENT_ENV: "ci", STORAGE_TEST_FAULT: "pack.after_upload:explode" }, noLog)).toThrow(ConfigError);
  });
});
