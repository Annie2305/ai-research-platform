"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef, type PanelImperativeHandle } from "react-resizable-panels";
import { ChevronDown, ChevronUp, FolderTree, Maximize2, MessageSquare, Minimize2, MoreHorizontal, PanelLeftClose, PanelRightClose } from "lucide-react";
import { ThemeSwitch, useDarkMode } from "@/components/shell/theme-switch";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { safeStorage, storageKeys } from "@/lib/browser-storage";
import { useCompactLayout } from "@/lib/compact-layout";
import { cn } from "@/lib/utils";

/**
 * Three-column resizable layout (PR-6.1): File Explorer 20% · Result Viewer 45% · Chat 35%.
 * All panels resize; Explorer and Chat collapse; the Result Viewer has a fullscreen mode.
 * The left column stacks the file tree over the chat thread list (resizable; the thread list collapses to its header).
 * Layout is remembered per user in this browser (PR-6.2).
 * Sizes are strings: in react-resizable-panels v4 bare numbers mean pixels.
 *
 * Below COMPACT_BREAKPOINT_PX (HC-02) the same content shows one pane at a time behind Files/Results/Chat tabs,
 * and secondary header actions move into a "More actions" menu. Pane content is rendered once through portals
 * into stable nodes that are moved between layouts, so crossing the breakpoint never remounts open files,
 * unsaved edits or chat drafts.
 */
export interface HeaderAction {
  label: string;
  onSelect: () => void;
}

interface Props {
  userId: string;
  topBar: ReactNode;
  /** Secondary actions: header buttons on desktop, "More actions" menu items in the compact layout. */
  actions?: HeaderAction[];
  explorer: ReactNode;
  /** Chat thread list, shown under the file tree in the left column. */
  threads: ReactNode;
  viewer: ReactNode;
  chat: ReactNode;
  /** The compact layout switches to Results whenever this count increases (a file was opened). */
  revealViewer?: number;
}

const PANEL_IDS = ["explorer", "viewer", "chat"];
const SIDEBAR_PANEL_IDS = ["files", "threads"];
/** Height of a panel header (h-9); the thread list collapses to exactly this. Numbers are pixels in v4. */
const HEADER_PX = 36;

type PaneId = "explorer" | "viewer" | "chat";
const PANES: Array<{ id: PaneId; label: string }> = [
  { id: "explorer", label: "Files" },
  { id: "viewer", label: "Results" },
  { id: "chat", label: "Chat" },
];

type Slots = Record<"explorer" | "threads" | "viewer" | "chat", HTMLDivElement>;

function createSlots(): Slots | null {
  if (typeof document === "undefined") return null;
  const make = () => {
    const node = document.createElement("div");
    node.style.display = "contents";
    return node;
  };
  return { explorer: make(), threads: make(), viewer: make(), chat: make() };
}

/** Mounts a stable content node wherever the current layout puts it. */
function Slot({ node }: { node: HTMLDivElement | undefined }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current && node && node.parentElement !== ref.current) ref.current.appendChild(node);
  });
  return <div ref={ref} className="contents" />;
}

export function AppShell({ userId, topBar, actions = [], explorer, threads, viewer, chat, revealViewer }: Props) {
  const compact = useCompactLayout();
  const theme = useDarkMode();
  const [slots] = useState(createSlots);
  const explorerRef = usePanelRef();
  const chatRef = usePanelRef();
  const threadsRef = usePanelRef();
  const [threadsCollapsed, setThreadsCollapsed] = useState(false);
  const [explorerCollapsed, setExplorerCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [viewerFullscreen, setViewerFullscreen] = useState(false);
  const [pane, setPane] = useState<PaneId>("explorer");
  const shellRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLElement>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement>(null);
  const paneTabRefs = useRef<Partial<Record<PaneId, HTMLButtonElement | null>>>({});
  const pendingMenuAction = useRef<(() => void) | null>(null);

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

  // Opening a file shows the viewer. In the compact layout that hides the pane the open came from; if focus was in it
  // (or is nowhere), it moves to the opened file's tab in the viewer, or its Fullscreen button. Focus on a control that
  // is still visible (a header button, say) stays where it is. An open chosen from a menu (the Explorer's item menu)
  // waits until that menu has closed, since focus is still in it during its exit animation.
  const focusViewerAfterReveal = useRef(false);
  useEffect(() => {
    if (!revealViewer) return;
    setPane("viewer");
    focusViewerAfterReveal.current = compact;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reveal on each bump only, not on layout changes
  }, [revealViewer]);
  useEffect(() => {
    if (pane !== "viewer" || !focusViewerAfterReveal.current) return;
    focusViewerAfterReveal.current = false;
    const deadline = performance.now() + 1000;
    let frame = 0;
    const attempt = () => {
      const viewer = viewerRef.current;
      const focused = document.activeElement as HTMLElement | null;
      // A menu that is closing (data-state="closed" during its exit animation); an open one, such as the viewer's
      // version picker that Version history opens, is where focus belongs.
      const closing = focused?.closest('[role="menu"][data-state="closed"]');
      if (closing && !viewer?.contains(closing) && performance.now() < deadline) {
        frame = requestAnimationFrame(attempt);
        return;
      }
      const lost = !focused || focused === document.body || !focused.checkVisibility();
      if (!viewer || viewer.contains(focused) || !lost) return;
      (viewer.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? fullscreenButtonRef.current)?.focus();
    };
    frame = requestAnimationFrame(attempt);
    return () => cancelAnimationFrame(frame);
  }, [pane, revealViewer]);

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
    // Re-run on a layout change: the viewer then sits in a different subtree.
  }, [viewerFullscreen, compact]);

  const toggle = (ref: React.RefObject<PanelImperativeHandle | null>) => {
    const p = ref.current;
    if (!p) return;
    if (p.isCollapsed()) p.expand();
    else p.collapse();
  };

  const selectPane = (id: PaneId, focus = false) => {
    setPane(id);
    if (focus) paneTabRefs.current[id]?.focus();
  };
  const onPaneKey = (e: ReactKeyboardEvent) => {
    const index = PANES.findIndex((p) => p.id === pane);
    const keys: Record<string, number> = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: PANES.length - 1 };
    const next = e.key in keys ? PANES[(keys[e.key]! + PANES.length) % PANES.length] : undefined;
    if (!next) return;
    e.preventDefault();
    selectPane(next.id, true);
  };

  const viewerSection = (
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
  );

  const threadsSection = (
    <section aria-label="Threads" data-testid="panel-threads" className="flex h-full flex-col">
      <PanelHeader title="Threads">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={threadsCollapsed ? "Expand Threads" : "Collapse Threads"}
          aria-expanded={!threadsCollapsed}
          onClick={() => (compact ? setThreadsCollapsed((c) => !c) : toggle(threadsRef))}
        >
          {threadsCollapsed ? <ChevronUp className="size-4" aria-hidden /> : <ChevronDown className="size-4" aria-hidden />}
        </Button>
      </PanelHeader>
      {!threadsCollapsed && <div className="min-h-0 flex-1 overflow-auto"><Slot node={slots?.threads} /></div>}
    </section>
  );

  // One header tree for both layouts, so topBar (switcher, dialogs and their state) never remounts.
  const header = (
    <header className={cn("flex h-12 shrink-0 items-center border-b px-3", compact ? "gap-2" : "gap-3")}>
      {!compact && <span className="shrink-0 text-sm font-semibold">AI Research Platform</span>}
      <div className={compact ? "flex min-w-0 items-center gap-2 [&_button]:min-w-0" : "contents"}>{topBar}</div>
      {!compact && actions.map((action) => (
        <Button key={action.label} variant="ghost" data-shell-action={action.label} onClick={action.onSelect}>{action.label}</Button>
      ))}
      <div className={cn("ml-auto flex items-center", compact ? "shrink-0" : "gap-1")}>
        {compact ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="More actions" data-shell-action-menu="">
                <MoreHorizontal className="size-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={() => {
                // Open a dialog only after focus is back on the trigger, so closing the dialog returns there.
                const run = pendingMenuAction.current;
                pendingMenuAction.current = null;
                if (run) setTimeout(run, 0);
              }}
            >
              {actions.map((action) => (
                <DropdownMenuItem key={action.label} onSelect={() => { pendingMenuAction.current = action.onSelect; }}>
                  {action.label}
                </DropdownMenuItem>
              ))}
              {actions.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuCheckboxItem checked={theme.dark} onCheckedChange={theme.toggle}>Dark mode</DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <>
            <ThemeSwitch dark={theme.dark} onToggle={theme.toggle} />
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
              aria-label={chatCollapsed ? "Show Chat" : "Hide Chat"}
              aria-pressed={!chatCollapsed}
              onClick={() => toggle(chatRef)}
            >
              <MessageSquare className="size-4" aria-hidden />
            </Button>
          </>
        )}
      </div>
    </header>
  );

  return (
    <div ref={shellRef} className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      {header}

      {compact ? (
        <>
          <div role="tablist" aria-label="Workspace panes" className="flex shrink-0 border-b" onKeyDown={onPaneKey}>
            {PANES.map((p) => (
              <button
                key={p.id}
                ref={(el) => { paneTabRefs.current[p.id] = el; }}
                type="button"
                role="tab"
                id={`pane-tab-${p.id}`}
                aria-controls={`pane-${p.id}`}
                aria-selected={pane === p.id}
                tabIndex={pane === p.id ? 0 : -1}
                onClick={() => selectPane(p.id)}
                className={cn(
                  "flex-1 border-b-2 px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  // HC-11: the active pane is a surface and underline, not a heavier weight.
                  pane === p.id ? "border-primary bg-secondary text-secondary-foreground" : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="relative min-h-0 flex-1">
            <div role="tabpanel" id="pane-explorer" aria-labelledby="pane-tab-explorer" hidden={pane !== "explorer"} className="h-full">
              <PanelFrame title="File Explorer" testId="panel-explorer"><Slot node={slots?.explorer} /></PanelFrame>
            </div>
            <div role="tabpanel" id="pane-viewer" aria-labelledby="pane-tab-viewer" hidden={pane !== "viewer"} className="h-full">
              <Slot node={slots?.viewer} />
            </div>
            <div role="tabpanel" id="pane-chat" aria-labelledby="pane-tab-chat" hidden={pane !== "chat"} className="h-full">
              <div className="flex h-full flex-col">
                <div className={cn("shrink-0 border-b", threadsCollapsed ? "" : "h-[35%]")}>{threadsSection}</div>
                <div className="min-h-0 flex-1">
                  <PanelFrame title="Chat" testId="panel-chat"><Slot node={slots?.chat} /></PanelFrame>
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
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
            minSize={180}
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
                    <Slot node={slots?.explorer} />
                  </PanelFrame>
                </Panel>
                <Separator className="h-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize Threads" />
                <Panel
                  id="threads"
                  panelRef={threadsRef}
                  defaultSize="38%"
                  minSize="15%"
                  collapsible
                  collapsedSize={HEADER_PX}
                  onResize={(size) => setThreadsCollapsed(size.inPixels <= HEADER_PX + 1)}
                >
                  {threadsSection}
                </Panel>
              </Group>
            </div>
          </Panel>
          <Separator className="w-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize File Explorer" />
          <Panel id="viewer" defaultSize="45%" minSize={320}>
            <Slot node={slots?.viewer} />
          </Panel>
          <Separator className="w-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize Chat" />
          <Panel
            id="chat"
            panelRef={chatRef}
            defaultSize="35%"
            minSize={280}
            collapsible
            collapsedSize="0%"
            onResize={(size) => setChatCollapsed(size.asPercentage === 0)}
          >
            <PanelFrame title="Chat" testId="panel-chat" onCollapse={() => chatRef.current?.collapse()} collapseIcon="right">
              <Slot node={slots?.chat} />
            </PanelFrame>
          </Panel>
        </Group>
      )}

      {slots && (
        <>
          {createPortal(explorer, slots.explorer)}
          {createPortal(threads, slots.threads)}
          {/* The whole viewer section moves, so its FocusScope stays a React ancestor of the content (portal events bubble by React tree). */}
          {createPortal(viewerSection, slots.viewer)}
          {createPortal(chat, slots.chat)}
        </>
      )}
    </div>
  );
}

function PanelHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center justify-between border-b bg-muted/50 px-3">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
      <div className="flex items-center gap-1">{children}</div>
    </div>
  );
}

function PanelFrame({
  title,
  testId,
  onCollapse,
  collapseIcon = "left",
  children,
}: {
  title: string;
  testId?: string;
  /** Omitted in the compact layout, where pane tabs replace collapsing. */
  onCollapse?: () => void;
  collapseIcon?: "left" | "right";
  children: ReactNode;
}) {
  const Icon = collapseIcon === "left" ? PanelLeftClose : PanelRightClose;
  return (
    <section data-testid={testId} aria-label={title} className="flex h-full flex-col">
      <PanelHeader title={title}>
        {onCollapse && (
          <Button variant="ghost" size="icon-sm" aria-label={`Collapse ${title}`} onClick={onCollapse}>
            <Icon className="size-4" aria-hidden />
          </Button>
        )}
      </PanelHeader>
      <div className="min-h-0 flex-1 overflow-auto">{children}</div>
    </section>
  );
}
