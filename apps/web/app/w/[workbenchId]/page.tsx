"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { User, Workbench } from "@arp/shared-types";
import { ChatThreads } from "@/components/chat/chat-threads";
import { FileExplorer } from "@/components/explorer/file-explorer";
import { AppShell } from "@/components/shell/app-shell";
import { ResultViewer, useViewerTabs } from "@/components/viewer/result-viewer";
import { WorkbenchSwitcher } from "@/components/workbench/workbench-switcher";
import { ApiRequestError, api } from "@/lib/api";
import { safeStorage, storageKeys } from "@/lib/browser-storage";

type State =
  | { kind: "loading" }
  | { kind: "not-found" }
  | { kind: "error"; message: string }
  | { kind: "ready"; me: User; workbenches: Workbench[]; current: Workbench };

export default function WorkbenchPage() {
  const { workbenchId } = useParams<{ workbenchId: string }>();
  const router = useRouter();
  const [state, setState] = useState<State>({ kind: "loading" });
  const viewerTabs = useViewerTabs(workbenchId);
  const [filesChanged, setFilesChanged] = useState(0);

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
        <h1 className="text-base font-medium text-foreground">Workbench not found</h1>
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
  return (
    <AppShell
      userId={me.id ?? "anonymous"}
      topBar={
        <>
          <span className="text-sm font-semibold">AI Research Platform</span>
          <WorkbenchSwitcher
            workbenches={workbenches}
            current={current}
            onSwitch={(id) => router.push(`/w/${id}`)}
            onCreate={async (name) => {
              const created = await api.createWorkbench(name);
              router.push(`/w/${created.id}`);
            }}
            onRename={async (name) => {
              await api.renameWorkbench(current.id, name);
              await load();
            }}
          />
          <span className="text-xs text-muted-foreground" data-testid="current-role">{current.my_role}</span>
        </>
      }
      explorer={<FileExplorer workbenchId={current.id} canWrite={canWrite} onOpenFile={viewerTabs.open} refreshSignal={filesChanged} />}
      threads={<ChatThreads />}
      viewer={<ResultViewer workbenchId={current.id} canWrite={canWrite} tabs={viewerTabs} onSaved={() => setFilesChanged((n) => n + 1)} />}
      chat={<Placeholder>Chat with the agent here (slice 5).</Placeholder>}
    />
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="grid h-screen place-content-center gap-2 text-center text-sm text-muted-foreground">{children}</main>;
}

function Placeholder({ children }: { children: React.ReactNode }) {
  return <p className="p-4 text-sm text-muted-foreground">{children}</p>;
}
