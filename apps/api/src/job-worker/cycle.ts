import type { Storage } from "../storage/storage.ts";

export type Log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

/** At most this many packs per workbench per cycle, so one large backlog can't starve the others. */
const PACKS_PER_WORKBENCH = 20;

/**
 * One storage pass (AR-6.6 `storage_pack` and `storage_gc`). Stateless: everything it needs is derived from
 * PostgreSQL, so a restarted worker simply runs the next pass (AC-07).
 */
/** Inventory reconciliation lists the whole bucket, so it runs every this many passes (and on the first). */
const RECONCILE_EVERY = 60;
let passes = 0;

export async function runStorageCycle(storage: Storage, log: Log, shouldStop: () => boolean = () => false) {
  let packs = 0;
  for (const workbenchId of await storage.workbenchesWithBacklog()) {
    for (let i = 0; i < PACKS_PER_WORKBENCH && !shouldStop(); i++) {
      try {
        const result = await storage.runPackJobNow(workbenchId);
        if (result.status !== "packed") break;
        packs++;
      } catch (e) {
        log("error", "storage pack failed", { workbench_id: workbenchId, error: (e as Error).message });
        break;
      }
    }
    if (shouldStop()) break;
  }
  const cleaned = await storage.cleanupStagedBytes();
  // Packs still holding bytes of versions the Trash purge removed are rewritten without them (HC-06).
  const compacted = shouldStop() ? 0 : await storage.compactPacks();
  const scrubbed = await storage.scrubStaged();
  const orphaned = await storage.detectOrphans();
  const collected = await storage.collectGarbage();
  const released = await storage.releaseStaleReservations();
  const reconciled = passes++ % RECONCILE_EVERY === 0 ? await storage.reconcile() : undefined;
  const metrics = await storage.metrics();
  // A drifted staging counter is alerted in this pass's metrics line, then recomputed (ticket 48).
  const repaired = metrics.staging_counter_mismatches ? await storage.repairStagingCounters() : 0;
  // Structured metrics for the log pipeline (AR-14.1); alerts are warn-level so they can page (story 69).
  log(metrics.alerts.length ? "warn" : "info", "storage metrics", { ...metrics, packs, packs_compacted: compacted, cleaned_staged_blobs: cleaned, staged_versions_scrubbed: scrubbed, orphans_detected: orphaned.length, objects_collected: collected, staging_reservations_released: released, staging_counters_repaired: repaired, ...(reconciled ? { late_objects_removed: reconciled.removed.length, unknown_object_keys: reconciled.unknown } : {}) });
  return { packs, compacted, cleaned, orphaned: orphaned.length, collected, metrics };
}
