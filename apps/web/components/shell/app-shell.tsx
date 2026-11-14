"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef, type PanelImperativeHandle } from "react-resizable-panels";
import { ChevronDown, ChevronUp, FolderTree, Maximize2, MessageSquare, Minimize2, PanelLeftClose, PanelRightClose } from "lucide-react";
import { ThemeSwitch } from "@/components/shell/theme-switch";
import { Button } from "@/components/ui/button";
import { safeStorage, storageKeys } from "@/lib/browser-storage";

/**
 * Three-column resizable layout (PR-6.1): File Explorer 20% · Result Viewer 45% · AI Chat 35%.
 * All panels resize; Explorer and Chat collapse; the Result Viewer has a fullscreen mode.
 * The left column stacks the file tree over the chat thread list (resizable; the thread list collapses to its header).
 * Layout is remembered per user in this browser (PR-6.2).
 * Sizes are strings: in react-resizable-panels v4 bare numbers mean pixels.
 */
interface Props {
  userId: string;
  topBar: ReactNode;
  explorer: ReactNode;
  /** Chat thread list, shown under the file tree in the left column. */
  threads: ReactNode;
  viewer: ReactNode;
  chat: ReactNode;
}

const PANEL_IDS = ["explorer", "viewer", "chat"];
const SIDEBAR_PANEL_IDS = ["files", "threads"];
/** Height of a panel header (h-9); the thread list collapses to exactly this. Numbers are pixels in v4. */
const HEADER_PX = 36;

export function AppShell({ userId, topBar, explorer, threads, viewer, chat }: Props) {
  const explorerRef = usePanelRef();
  const chatRef = usePanelRef();
  const threadsRef = usePanelRef();
  const [threadsCollapsed, setThreadsCollapsed] = useState(false);
  const [explorerCollapsed, setExplorerCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [viewerFullscreen, setViewerFullscreen] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLElement>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement>(null);

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: storageKeys.layout(userId),
    panelIds: PANEL_IDS,
    storage: safeStorage,
  });
  const sidebarLayout = useDefaultLayout({
    id: storageKeys.sidebarLayout(userId),
    panelIds: SIDEBAR_PANEL_IDS,
    storage: safeStorage,
  });

  useEffect(() => {
    if (!viewerFullscreen) return;
    fullscreenButtonRef.current?.focus();
    // Disable only siblings along the viewer's ancestor path. Body-level Radix
    // portals remain interactive, and their focus scopes pause this one.
    const background: Array<{ element: HTMLElement; inert: boolean; ariaHidden: string | null }> = [];
    let branch: HTMLElement | null = viewerRef.current;
    while (branch && branch !== shellRef.current) {
      const parent: HTMLElement | null = branch.parentElement;
      for (const sibling of parent?.children ?? []) {
        if (sibling !== branch && sibling instanceof HTMLElement) {
          background.push({ element: sibling, inert: sibling.inert, ariaHidden: sibling.getAttribute("aria-hidden") });
          sibling.inert = true;
          sibling.setAttribute("aria-hidden", "true");
        }
      }
      branch = parent;
    }
    // Leave Escape to dialogs and other handlers that already used it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[role="dialog"]:not([data-testid="panel-viewer"]), [role="menu"], [role="region"][aria-label="Move item"]')) return;
      setViewerFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      for (const { element, inert, ariaHidden } of background) {
        element.inert = inert;
        if (ariaHidden === null) element.removeAttribute("aria-hidden");
        else element.setAttribute("aria-hidden", ariaHidden);
      }
      fullscreenButtonRef.current?.focus();
    };
  }, [viewerFullscreen]);

  const toggle = (ref: React.RefObject<PanelImperativeHandle | null>) => {
    const p = ref.current;
    if (!p) return;
    if (p.isCollapsed()) p.expand();
    else p.collapse();
  };

  return (
    <div ref={shellRef} className="flex h-screen flex-col bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-3">
        {topBar}
        <div className="ml-auto flex items-center gap-1">
          <ThemeSwitch />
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
          <div data-testid="panel-explorer" className="h-full">
            <Group
              id="sidebar-layout"
              orientation="vertical"
              className="h-full"
              defaultLayout={sidebarLayout.defaultLayout}
              onLayoutChanged={sidebarLayout.onLayoutChanged}
            >
              <Panel id="files" defaultSize="62%" minSize="25%">
                <PanelFrame title="File Explorer" onCollapse={() => explorerRef.current?.collapse()} collapseIcon="left">
                  {explorer}
                </PanelFrame>
              </Panel>
              <Separator className="h-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize Chat threads" />
              <Panel
                id="threads"
                panelRef={threadsRef}
                defaultSize="38%"
                minSize="15%"
                collapsible
                collapsedSize={HEADER_PX}
                onResize={(size) => setThreadsCollapsed(size.inPixels <= HEADER_PX + 1)}
              >
                <section aria-label="Chat threads" data-testid="panel-threads" className="flex h-full flex-col">
                  <PanelHeader title="Chat threads">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={threadsCollapsed ? "Expand Chat threads" : "Collapse Chat threads"}
                      aria-expanded={!threadsCollapsed}
                      onClick={() => toggle(threadsRef)}
                    >
                      {threadsCollapsed ? <ChevronUp className="size-4" aria-hidden /> : <ChevronDown className="size-4" aria-hidden />}
                    </Button>
                  </PanelHeader>
                  {!threadsCollapsed && <div className="min-h-0 flex-1 overflow-auto">{threads}</div>}
                </section>
              </Panel>
            </Group>
          </div>
        </Panel>
        <Separator className="w-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize File Explorer" />
        <Panel id="viewer" defaultSize="45%" minSize="25%">
          <FocusScope asChild trapped={viewerFullscreen} loop={viewerFullscreen}
            onMountAutoFocus={(event) => event.preventDefault()}
            onUnmountAutoFocus={(event) => event.preventDefault()}
          >
            <section
              ref={viewerRef}
              role={viewerFullscreen ? "dialog" : "region"}
              aria-modal={viewerFullscreen ? true : undefined}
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
                  ref={fullscreenButtonRef}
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
          </FocusScope>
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
    <div className="flex h-9 shrink-0 items-center justify-between border-b bg-muted/50 px-3">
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
  testId?: string;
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
