import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, DEV_AUTH_ENVIRONMENTS } from "../config.ts";
import { FilesystemObjectStore, S3ObjectStore, type ObjectStore } from "./object-store.ts";

/**
 * Unified File Storage policy (AR-8.2, AR-8.7–8.9). Every value is an environment variable so the same image moves
 * to Kubernetes unchanged (story 75).
 */
export interface StoragePolicy {
  /** Company S3 rejects smaller objects (AR-8.2; assumed 256 KiB). */
  minObjectBytes: number;
  /** Packs and standalone objects are at least `minObjectBytes + marginBytes`. */
  marginBytes: number;
  /** Upper bound on one pack's size. */
  packMaxBytes: number;
  /** Staged bytes allowed in total and per workbench; beyond them a small write is `staging_capacity_exceeded`. */
  stagingMaxBytes: number;
  stagingWorkbenchMaxBytes: number;
  /** A staged version older than this breaches the retention SLA (AR-8.9; the fallback is F-05, still open). */
  retentionSlaSeconds: number;
  /** Days a deleted file or folder stays in the Trash, restorable, before the job-worker purges it (HC-06): at least
   * the Product Owner's 30. Applied once, at delete time, on the database's clock (`purge_after` = `trashed_at` + this
   * many 24-hour days), so changing it never moves an item already in the Trash. */
  trashRetentionDays: number;
  /** An `uploading` object older than this, with nothing committed against it, is an orphan. */
  orphanGraceSeconds: number;
}

/** The Product Owner's Trash policy (HC-06, 2026-12-12): deleted items stay restorable for at least 30 days. */
export const MIN_TRASH_RETENTION_DAYS = 30;

/** Files at or above this size skip staging and become standalone objects (ADR-003). */
export const standaloneThreshold = (p: StoragePolicy) => p.minObjectBytes + p.marginBytes;

export const DEFAULT_STORAGE_POLICY: StoragePolicy = {
  minObjectBytes: 256 * 1024,
  marginBytes: 32 * 1024,
  packMaxBytes: 64 * 1024 * 1024,
  stagingMaxBytes: 2 * 1024 * 1024 * 1024,
  stagingWorkbenchMaxBytes: 256 * 1024 * 1024,
  retentionSlaSeconds: 24 * 3600,
  orphanGraceSeconds: 3600,
  trashRetentionDays: 30,
};

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw new ConfigError(`${name} must be an integer ≥ ${min} (got ${JSON.stringify(raw)}).`);
  return n;
}

export function loadStoragePolicy(env: NodeJS.ProcessEnv = process.env): StoragePolicy {
  const d = DEFAULT_STORAGE_POLICY;
  const p: StoragePolicy = {
    minObjectBytes: int(env, "STORAGE_MIN_OBJECT_BYTES", d.minObjectBytes, 1),
    marginBytes: int(env, "STORAGE_OBJECT_MARGIN_BYTES", d.marginBytes),
    packMaxBytes: int(env, "STORAGE_PACK_MAX_BYTES", d.packMaxBytes, 1),
    stagingMaxBytes: int(env, "STORAGE_STAGING_MAX_BYTES", d.stagingMaxBytes, 1),
    stagingWorkbenchMaxBytes: int(env, "STORAGE_STAGING_WORKBENCH_MAX_BYTES", d.stagingWorkbenchMaxBytes, 1),
    retentionSlaSeconds: int(env, "STORAGE_RETENTION_SLA_SECONDS", d.retentionSlaSeconds, 1),
    orphanGraceSeconds: int(env, "STORAGE_ORPHAN_GRACE_SECONDS", d.orphanGraceSeconds),
    trashRetentionDays: int(env, "TRASH_RETENTION_DAYS", d.trashRetentionDays, MIN_TRASH_RETENTION_DAYS),
  };
  // Staged files are below the threshold, so 2× guarantees whole-file packs can always reach the target.
  if (p.packMaxBytes < 2 * standaloneThreshold(p)) throw new ConfigError("STORAGE_PACK_MAX_BYTES must be at least twice STORAGE_MIN_OBJECT_BYTES + STORAGE_OBJECT_MARGIN_BYTES.");
  return p;
}

/**
 * `STORAGE_BACKEND=s3` (S3_BUCKET, S3_REGION, optional S3_ENDPOINT and S3_FORCE_PATH_STYLE; credentials from the AWS
 * default chain) or `filesystem` (STORAGE_FS_ROOT). Unset means filesystem under the temp directory, and both
 * filesystem forms are allowed only where dev auth is (local, ci).
 */
export function loadObjectStore(env: NodeJS.ProcessEnv = process.env): ObjectStore {
  const backend = env.STORAGE_BACKEND?.trim() || "filesystem";
  const deploymentEnv = env.DEPLOYMENT_ENV?.trim() ?? "";
  if (backend === "s3") {
    const bucket = env.S3_BUCKET?.trim();
    if (!bucket) throw new ConfigError("S3_BUCKET is required when STORAGE_BACKEND=s3.");
    const endpoint = env.S3_ENDPOINT?.trim() || undefined;
    const pathStyle = env.S3_FORCE_PATH_STYLE?.trim();
    if (pathStyle && !["true", "false"].includes(pathStyle)) throw new ConfigError("S3_FORCE_PATH_STYLE must be true or false.");
    return new S3ObjectStore({ bucket, region: env.S3_REGION?.trim() || "us-east-1", endpoint, forcePathStyle: pathStyle === "true" });
  }
  if (backend === "filesystem") {
    if (!(DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(deploymentEnv)) {
      throw new ConfigError(`Refusing to use the filesystem object store: set STORAGE_BACKEND=s3, or DEPLOYMENT_ENV to local or ci (got ${JSON.stringify(deploymentEnv || "<unset>")}).`);
    }
    return new FilesystemObjectStore(env.STORAGE_FS_ROOT?.trim() || join(tmpdir(), "arp-object-store"));
  }
  throw new ConfigError(`STORAGE_BACKEND must be s3 or filesystem (got ${JSON.stringify(backend)}).`);
}
