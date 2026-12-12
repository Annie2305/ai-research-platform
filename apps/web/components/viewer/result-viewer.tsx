"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { File as ApiFile } from "@arp/shared-types";
import { FileText, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { FilePanel } from "./file-panel";

interface Tab {
  fileId: string;
  name: string;
  dirty: boolean;
  /** Bumped to open the tab's version picker. */
  versionsSignal: number;
}

/** Open tabs for one workbench. Opening an already open file switches to its tab. */
export function useViewerTabs(workbenchId: string) {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    setTabs([]);
    setActiveId(null);
  }, [workbenchId]);

  const open = useCallback((file: ApiFile) => {
    if (!file.id) return;
    const id = file.id;
    setTabs((prev) => (prev.some((t) => t.fileId === id) ? prev : [...prev, { fileId: id, name: file.name ?? "Untitled", dirty: false, versionsSignal: 0 }]));
    setActiveId(id);
  }, []);

  /** Opens the file (if needed) and its version picker. */
  const openVersions = useCallback(
    (file: ApiFile) => {
      open(file);
      setTabs((prev) => prev.map((t) => (t.fileId === file.id ? { ...t, versionsSignal: t.versionsSignal + 1 } : t)));
    },
    [open],
  );

  const update = useCallback((fileId: string, patch: Partial<Tab>) => {
    setTabs((prev) => prev.map((t) => (t.fileId === fileId ? { ...t, ...patch } : t)));
  }, []);

  const close = useCallback((fileId: string) => {
    setTabs((prev) => {
      const i = prev.findIndex((t) => t.fileId === fileId);
      const next = prev.filter((t) => t.fileId !== fileId);
      setActiveId((current) => (current === fileId ? (next[Math.min(i, next.length - 1)]?.fileId ?? null) : current));
      return next;
    });
  }, []);

  return { tabs, activeId, setActiveId, open, openVersions, update, close };
}

type ViewerTabs = ReturnType<typeof useViewerTabs>;

interface Props {
  workbenchId: string;
  canWrite: boolean;
  tabs: ViewerTabs;
  onSaved: () => void;
}

/** Result Viewer (PR-4.2): one tab per open file. Inactive tabs stay mounted, so unsaved edits survive tab switches. */
export function ResultViewer({ workbenchId, canWrite, tabs: t, onSaved }: Props) {
  const [confirmClose, setConfirmClose] = useState<Tab | null>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());

  // Warn before leaving the page with unsaved edits.
  const anyDirty = t.tabs.some((tab) => tab.dirty);
  useEffect(() => {
    if (!anyDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [anyDirty]);

  // After closing, focus moves to the newly active tab instead of dropping to <body>.
  const focusActiveSoon = () => requestAnimationFrame(() => document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus());
  const closeNow = (fileId: string) => {
    t.close(fileId);
    focusActiveSoon();
  };
  const requestClose = (tab: Tab) => (tab.dirty ? setConfirmClose(tab) : closeNow(tab.fileId));

  // Arrow keys move between tabs (ARIA tabs pattern, automatic activation).
  const onTabKeyDown = (e: KeyboardEvent, index: number) => {
    if (e.key === "Delete") {
      e.preventDefault();
      requestClose(t.tabs[index]!);
      return;
    }
    const delta = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = t.tabs[(index + delta + t.tabs.length) % t.tabs.length];
    if (!next) return;
    t.setActiveId(next.fileId);
    tabRefs.current.get(next.fileId)?.focus();
  };

  if (t.tabs.length === 0) {
    return (
      <div className="grid h-full place-content-center justify-items-center gap-2 p-6 text-center text-sm text-muted-foreground">
        <FileText className="size-5" aria-hidden />
        <p className="font-semibold text-foreground">No file open</p>
        <p className="max-w-72 text-pretty">Double-click a file in the File Explorer, or select it and press Enter, to open it here.</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div role="tablist" aria-label="Open files" className="flex shrink-0 overflow-x-auto border-b bg-muted/30">
        {t.tabs.map((tab, i) => {
          const active = tab.fileId === t.activeId;
          return (
            <div
              key={tab.fileId}
              role="presentation"
              className={cn(
                "group flex max-w-56 shrink-0 items-center border-r text-sm",
                active ? "bg-background text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <button
                ref={(el) => {
                  if (el) tabRefs.current.set(tab.fileId, el);
                  else tabRefs.current.delete(tab.fileId);
                }}
                role="tab"
                id={`tab-${tab.fileId}`}
                aria-selected={active}
                aria-controls={`tabpanel-${tab.fileId}`}
                tabIndex={active ? 0 : -1}
                onClick={() => t.setActiveId(tab.fileId)}
                onKeyDown={(e) => onTabKeyDown(e, i)}
                onAuxClick={(e) => e.button === 1 && requestClose(tab)}
                className="flex min-w-0 items-center gap-1.5 py-1.5 pr-1 pl-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
              >
                <span className="truncate" title={tab.name}>
                  {tab.name}
                </span>
                {tab.dirty && (
                  <span className="size-1.5 shrink-0 rounded-full bg-foreground/70" aria-label="unsaved changes" role="img" />
                )}
              </button>
              <Button variant="ghost" size="icon-xs" className="mr-1 shrink-0" tabIndex={-1} aria-label={`Close ${tab.name}`} title="Close (Delete)" onClick={() => requestClose(tab)}>
                <X aria-hidden />
              </Button>
            </div>
          );
        })}
      </div>
      {t.tabs.map((tab) => (
        <div
          key={tab.fileId}
          role="tabpanel"
          id={`tabpanel-${tab.fileId}`}
          aria-labelledby={`tab-${tab.fileId}`}
          hidden={tab.fileId !== t.activeId}
          className="min-h-0 flex-1"
        >
          <FilePanel
            fileId={tab.fileId}
            workbenchId={workbenchId}
            canWrite={canWrite}
            active={tab.fileId === t.activeId}
            versionsSignal={tab.versionsSignal}
            onDirtyChange={(dirty) => t.update(tab.fileId, { dirty })}
            onSaved={onSaved}
            onOpenFile={t.open}
            onMeta={(file) => file.name && file.name !== tab.name && t.update(tab.fileId, { name: file.name })}
          />
        </div>
      ))}

      <Dialog open={!!confirmClose} onOpenChange={(o) => !o && setConfirmClose(null)}>
        <DialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusActiveSoon();
        }}>
          <DialogHeader>
            <DialogTitle>Discard unsaved changes?</DialogTitle>
            <DialogDescription className="break-words">
              Closing “{confirmClose?.name}” discards the edits you haven't saved.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmClose(null)}>
              Keep editing
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (confirmClose) closeNow(confirmClose.fileId);
                setConfirmClose(null);
              }}
            >
              Discard changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
