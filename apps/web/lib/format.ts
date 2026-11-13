import type { FileVersion } from "@arp/shared-types";

/** Display formatting through Intl, never hand-rolled formats. */

const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${sizeFormat.format(bytes)} B`;
  if (bytes < 1024 * 1024) return `${sizeFormat.format(bytes / 1024)} KB`;
  return `${sizeFormat.format(bytes / (1024 * 1024))} MB`;
}

const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function formatDateTime(iso: string): string {
  return dateTimeFormat.format(new Date(iso));
}

/** Where a version came from, in user terms. `history` resolves version references to version numbers. */
export function provenanceLabel(v: FileVersion, history: readonly FileVersion[] = []): string {
  const ref = v.provenance?.ref;
  const refNumber = ref ? history.find((h) => h.id === ref)?.version : undefined;
  switch (v.provenance?.kind) {
    case "restore":
      return refNumber ? `Restored from v${refNumber}` : "Restored";
    case "copy":
      return "Copied from another file";
    case "agent_run":
      return "AI agent";
    case "simulation_run":
      return "Simulation";
    case "sandbox_execution":
      return "Python execution";
    default:
      return "Uploaded or edited";
  }
}
