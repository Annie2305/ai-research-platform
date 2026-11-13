"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef, type PanelImperativeHandle } from "react-resizable-panels";
import { FolderTree, Maximize2, MessageSquare, Minimize2, PanelLeftClose, PanelRightClose } from "lucide-react";
import { Button } from "@/components/ui/button";
import { safeStorage, storageKeys } from "@/lib/browser-storage";

/**
 * Three-column resizable layout (PR-6.1): File Explorer 20% · Result Viewer 45% · AI Chat 35%.
 * All panels resize; Explorer and Chat collapse; the Result Viewer has a fullscreen mode.
 * Layout is remembered per user in this browser (PR-6.2).
 * Sizes are strings: in react-resizable-panels v4 bare numbers mean pixels.
 */
interface Props {
  userId: string;
  topBar: ReactNode;
  explorer: ReactNode;
  viewer: ReactNode;
  chat: ReactNode;
}

const PANEL_IDS = ["explorer", "viewer", "chat"];

export function AppShell({ userId, topBar, explorer, viewer, chat }: Props) {
  const explorerRef = usePanelRef();
  const chatRef = usePanelRef();
  const [explorerCollapsed, setExplorerCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [viewerFullscreen, setViewerFullscreen] = useState(false);

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: storageKeys.layout(userId),
    panelIds: PANEL_IDS,
    storage: safeStorage,
  });

  useEffect(() => {
    if (!viewerFullscreen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setViewerFullscreen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewerFullscreen]);

  const toggle = (ref: React.RefObject<PanelImperativeHandle | null>) => {
    const p = ref.current;
    if (!p) return;
    if (p.isCollapsed()) p.expand();
    else p.collapse();
  };

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-3">
        {topBar}
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            aria-label={explorerCollapsed ? "Show File Explorer" : "Hide File Explorer"}
            aria-pressed={!explorerCollapsed}
            onClick={() => toggle(explorerRef)}
          >
            <FolderTree className="size-4" aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={chatCollapsed ? "Show AI Chat" : "Hide AI Chat"}
            aria-pressed={!chatCollapsed}
            onClick={() => toggle(chatRef)}
          >
            <MessageSquare className="size-4" aria-hidden />
          </Button>
        </div>
      </header>

      <Group
        id="main-layout"
        className="min-h-0 flex-1"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
      >
        <Panel
          id="explorer"
          panelRef={explorerRef}
          defaultSize="20%"
          minSize="12%"
          collapsible
          collapsedSize="0%"
          onResize={(size) => setExplorerCollapsed(size.asPercentage === 0)}
        >
          <PanelFrame title="File Explorer" testId="panel-explorer" onCollapse={() => explorerRef.current?.collapse()} collapseIcon="left">
            {explorer}
          </PanelFrame>
        </Panel>
        <Separator className="w-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize File Explorer" />
        <Panel id="viewer" defaultSize="45%" minSize="25%">
          <section
            data-testid="panel-viewer"
            aria-label="Result Viewer"
            className={
              viewerFullscreen
                ? "fixed inset-0 z-50 flex flex-col bg-background"
                : "flex h-full flex-col"
            }
          >
            <PanelHeader title="Result Viewer">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={viewerFullscreen ? "Exit fullscreen" : "Fullscreen"}
                aria-pressed={viewerFullscreen}
                onClick={() => setViewerFullscreen((f) => !f)}
              >
                {viewerFullscreen ? <Minimize2 className="size-4" aria-hidden /> : <Maximize2 className="size-4" aria-hidden />}
              </Button>
            </PanelHeader>
            <div className="min-h-0 flex-1 overflow-auto">{viewer}</div>
          </section>
        </Panel>
        <Separator className="w-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize AI Chat" />
        <Panel
          id="chat"
          panelRef={chatRef}
          defaultSize="35%"
          minSize="20%"
          collapsible
          collapsedSize="0%"
          onResize={(size) => setChatCollapsed(size.asPercentage === 0)}
        >
          <PanelFrame title="AI Chat" testId="panel-chat" onCollapse={() => chatRef.current?.collapse()} collapseIcon="right">
            {chat}
          </PanelFrame>
        </Panel>
      </Group>
    </div>
  );
}

function PanelHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center justify-between border-b px-3">
      <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h2>
      <div className="flex items-center gap-1">{children}</div>
    </div>
  );
}

function PanelFrame({
  title,
  testId,
  onCollapse,
  collapseIcon,
  children,
}: {
  title: string;
  testId: string;
  onCollapse: () => void;
  collapseIcon: "left" | "right";
  children: ReactNode;
}) {
  const Icon = collapseIcon === "left" ? PanelLeftClose : PanelRightClose;
  return (
    <section data-testid={testId} aria-label={title} className="flex h-full flex-col">
      <PanelHeader title={title}>
        <Button variant="ghost" size="icon-sm" aria-label={`Collapse ${title}`} onClick={onCollapse}>
          <Icon className="size-4" aria-hidden />
        </Button>
      </PanelHeader>
      <div className="min-h-0 flex-1 overflow-auto">{children}</div>
    </section>
  );
}
