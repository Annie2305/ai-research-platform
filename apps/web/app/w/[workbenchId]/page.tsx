"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { User, Workbench } from "@arp/shared-types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SettingsDialog } from "@/components/workbench/settings-dialog";
import { LibraryDialog } from "@/components/workbench/library-dialog";
import { ChatPanel } from "@/components/chat/chat-panel";
import { ChatThreads } from "@/components/chat/chat-threads";
import { FileExplorer } from "@/components/explorer/file-explorer";
import { AppShell } from "@/components/shell/app-shell";
import { ResultViewer, useViewerTabs } from "@/components/viewer/result-viewer";
import { WorkbenchSwitcher } from "@/components/workbench/workbench-switcher";
import { ApiRequestError, api } from "@/lib/api";
import { safeStorage, storageKeys } from "@/lib/browser-storage";
import { refreshesExplorer, useWorkbenchEvents } from "@/lib/workbench-events";

type State =
  | { kind: "loading" }
  | { kind: "not-found" }
  | { kind: "error"; message: string }
  | { kind: "ready"; me: User; workbenches: Workbench[]; current: Workbench };

export default function WorkbenchPage() {
  const { workbenchId } = useParams<{ workbenchId: string }>();
  const router = useRouter();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [configurationView, setConfigurationView] = useState<"settings" | "library" | null>(null);
  // Settings and Library have no DialogTrigger (the shell renders their buttons or menu items), so remember the opener.
  const configurationOpener = useRef<HTMLElement | null>(null);
  const openConfiguration = (view: "settings" | "library") => {
    if (!configurationView) {
      configurationOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      configurationOpenedFrom.current = view === "settings" ? "Settings" : "Library";
    }
    setConfigurationView(view);
  };
  const configurationOpenedFrom = useRef<"Settings" | "Library">("Settings");
  const restoreConfigurationFocus = (event: Event) => {
    // The opener is gone if the layout crossed the compact breakpoint meanwhile; use the same action in the new layout.
    const opener = configurationOpener.current?.isConnected ? configurationOpener.current
      : document.querySelector<HTMLElement>(`[data-shell-action="${configurationOpenedFrom.current}"], [data-shell-action-menu]`);
    if (!opener) return;
    event.preventDefault();
    opener.focus();
  };
  const viewerTabs = useViewerTabs(workbenchId);
  const [confirmLeave, setConfirmLeave] = useState<((discard: boolean) => void) | null>(null);
  const confirmNavigation = () => {
    if (!viewerTabs.tabs.some((tab) => tab.dirty)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => setConfirmLeave(() => resolve));
  };
  const finishConfirmation = (discard: boolean) => {
    confirmLeave?.(discard);
    setConfirmLeave(null);
  };
  const [filesChanged, setFilesChanged] = useState(0);
  const bumpFiles = useCallback(() => setFilesChanged((n) => n + 1), []);
  // Simulation outputs arrive without a user action: the workbench event stream refreshes the Explorer (ticket 22).
  useWorkbenchEvents(workbenchId, (signal) => { if (refreshesExplorer(signal)) bumpFiles(); });
  /** Counts files opened from the explorer; the compact layout then shows Results (HC-02). */
  const [viewerReveals, setViewerReveals] = useState(0);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessionsChanged, setSessionsChanged] = useState(0);
  const bumpSessions = useCallback(() => setSessionsChanged((n) => n + 1), []);

  useEffect(() => setActiveSessionId(null), [workbenchId]);

  const load = useCallback(async () => {
    try {
      const [me, page, current] = await Promise.all([api.me(), api.listWorkbenches(), api.getWorkbench(workbenchId)]);
      setState({ kind: "ready", me, workbenches: page.items ?? [], current });
      safeStorage.setItem(storageKeys.lastWorkbench(me.id ?? ""), current.id);
    } catch (e) {
      // Inaccessible and non-existent workbenches are indistinguishable by design (AR-11.3).
      if (e instanceof ApiRequestError && e.status === 404) setState({ kind: "not-found" });
      else setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [workbenchId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state.kind === "loading") {
    return <Centered><p role="status">Loading workbench…</p></Centered>;
  }
  if (state.kind === "not-found") {
    return (
      <Centered>
        <h1 className="text-base font-semibold text-foreground">Workbench not found</h1>
        <p>It doesn't exist, or you don't have access to it.</p>
        <Link href="/" className="underline underline-offset-4">Go to your workbenches</Link>
      </Centered>
    );
  }
  if (state.kind === "error") {
    return <Centered><p role="alert">Couldn't load the workbench: {state.message}</p></Centered>;
  }

  const { me, workbenches, current } = state;
  const canWrite = current.my_role === "owner" || current.my_role === "editor";
  const createChat = async () => {
    const session = await api.createSession(current.id);
    setActiveSessionId(session.id ?? null);
    bumpSessions();
  };
  return (
    <AppShell
      userId={me.id ?? "anonymous"}
      actions={[
        { label: "Settings", onSelect: () => openConfiguration("settings") },
        { label: "Library", onSelect: () => openConfiguration("library") },
      ]}
      revealViewer={viewerReveals}
      topBar={
        <>
          <WorkbenchSwitcher
            workbenches={workbenches}
            current={current}
            onSwitch={async (id) => {
              if (id !== current.id && await confirmNavigation()) router.push(`/w/${id}`);
            }}
            onCreate={async (name) => {
              if (!await confirmNavigation()) return;
              const created = await api.createWorkbench(name);
              router.push(`/w/${created.id}`);
            }}
            onRename={async (name) => {
              await api.renameWorkbench(current.id, name);
              await load();
            }}
            onDelete={async () => {
              if (!await confirmNavigation()) return false;
              await api.deleteWorkbench(current.id);
              safeStorage.setItem(storageKeys.lastWorkbench(me.id ?? ""), "");
              router.replace("/");
              return true;
            }}
          />
          <Dialog open={!!confirmLeave} onOpenChange={(open) => !open && finishConfirmation(false)}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Discard unsaved changes?</DialogTitle>
                <DialogDescription>Leaving this workbench discards the edits you haven't saved.</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => finishConfirmation(false)}>Keep editing</Button>
                <Button variant="destructive" onClick={() => finishConfirmation(true)}>Discard changes</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <span className="shrink-0 text-xs text-muted-foreground" data-testid="current-role">{current.my_role}</span>
          <SettingsDialog key={current.id} workbenchId={current.id} owner={current.my_role === "owner"} open={configurationView === "settings"} onOpenChange={open => setConfigurationView(open ? "settings" : null)} onCloseAutoFocus={restoreConfigurationFocus} />
          <LibraryDialog key={`library:${current.id}`} workbenchId={current.id} role={current.my_role} onSaved={bumpSessions} open={configurationView === "library"} onOpenChange={open => setConfigurationView(open ? "library" : null)} onCloseAutoFocus={restoreConfigurationFocus} />
        </>
      }
      explorer={(
        <FileExplorer
          workbenchId={current.id}
          workbenchName={current.name}
          canWrite={canWrite}
          onOpenFile={(file) => { viewerTabs.open(file); setViewerReveals((n) => n + 1); }}
          onOpenVersions={(file) => { viewerTabs.openVersions(file); setViewerReveals((n) => n + 1); }}
          layoutStorageKey={storageKeys.explorerLayout(me.id ?? "anonymous")}
          refreshSignal={filesChanged}
        />
      )}
      threads={
        <ChatThreads
          workbenchId={current.id}
          canWrite={canWrite}
          activeSessionId={activeSessionId}
          onSelect={setActiveSessionId}
          onCreate={() => void createChat()}
          onDeleted={(id) => setActiveSessionId((current) => (current === id ? null : current))}
          onRenamed={bumpSessions}
          refreshSignal={sessionsChanged}
        />
      }
      viewer={<ResultViewer workbenchId={current.id} canWrite={canWrite} tabs={viewerTabs} onSaved={() => setFilesChanged((n) => n + 1)} />}
      chat={<ChatPanel workbenchId={current.id} workbenchName={current.name} onFilesChanged={bumpFiles} sessionId={activeSessionId} canWrite={canWrite} refreshSignal={sessionsChanged} onCreate={() => void createChat()} onSessionChanged={bumpSessions} />}
    />
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="grid h-screen place-content-center gap-2 text-center text-sm text-muted-foreground">{children}</main>;
}
