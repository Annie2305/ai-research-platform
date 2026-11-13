"use client";

import { useCallback, useEffect, useState } from "react";
import type { FileVersion } from "@arp/shared-types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ApiRequestError, api } from "@/lib/api";
import { formatBytes, formatDateTime, provenanceLabel } from "@/lib/format";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fileId: string;
  name: string;
  canRestore: boolean;
  /** Called after a restore created a new version. */
  onRestored: (version: FileVersion, from: FileVersion) => void;
}

type State = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; versions: FileVersion[] };

/** Version history (PR-5.1): every version with number, size, time and provenance; restore creates version N+1. */
export function VersionHistoryDialog({ open, onOpenChange, fileId, name, canRestore, onRestored }: Props) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [restoring, setRestoring] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "status" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setState({ kind: "ready", versions: await api.listVersions(fileId) });
    } catch (e) {
      setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [fileId]);

  useEffect(() => {
    if (!open) return;
    setState({ kind: "loading" });
    setNotice(null);
    void load();
  }, [open, load]);

  async function restore(v: FileVersion) {
    setRestoring(v.id ?? null);
    setNotice(null);
    try {
      const created = await api.restoreVersion(fileId, v.id!);
      setNotice({ kind: "status", text: `Restored v${v.version} as v${created.version}.` });
      onRestored(created, v);
      await load();
    } catch (e) {
      setNotice({ kind: "error", text: `Couldn't restore v${v.version}: ${e instanceof ApiRequestError ? e.message : String(e)}. Try again.` });
    } finally {
      setRestoring(null);
    }
  }

  const versions = state.kind === "ready" ? state.versions : [];
  const latest = versions[0]?.version;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="break-words">Version history</DialogTitle>
          <DialogDescription className="break-words">
            {name}. Restoring an older version saves it as a new version; nothing is overwritten.
          </DialogDescription>
        </DialogHeader>
        <div aria-live="polite">
          {notice && (
            <p role={notice.kind === "error" ? "alert" : "status"} className={notice.kind === "error" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
              {notice.text}
            </p>
          )}
        </div>
        {state.kind === "loading" && <p className="text-sm text-muted-foreground">Loading versions…</p>}
        {state.kind === "error" && (
          <p role="alert" className="text-sm text-destructive">
            Couldn't load versions: {state.message}. Close and try again.
          </p>
        )}
        {state.kind === "ready" && (
          <div className="max-h-80 overflow-auto rounded-md border">
            <table className="w-full text-sm">
              <caption className="sr-only">Versions of {name}, newest first</caption>
              <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-1.5 font-medium">Version</th>
                  <th scope="col" className="px-3 py-1.5 text-right font-medium">Size</th>
                  <th scope="col" className="px-3 py-1.5 font-medium">Saved</th>
                  <th scope="col" className="px-3 py-1.5 font-medium">Source</th>
                  {canRestore && <th scope="col" className="px-3 py-1.5"><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.id} className="border-t" data-testid="version-row">
                    <td className="px-3 py-1.5 tabular-nums">
                      v{v.version}
                      {v.version === latest && <span className="ml-1.5 text-xs text-muted-foreground">latest</span>}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatBytes(v.size ?? 0)}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap tabular-nums">{v.created_at ? formatDateTime(v.created_at) : "—"}</td>
                    <td className="px-3 py-1.5">{provenanceLabel(v, versions)}</td>
                    {canRestore && (
                      <td className="px-3 py-1 text-right">
                        {v.version !== latest && (
                          <Button size="xs" variant="outline" disabled={restoring !== null} onClick={() => void restore(v)}>
                            {restoring === v.id ? "Restoring…" : `Restore v${v.version}`}
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
