"use client";

import { useEffect, useRef } from "react";
import type { WorkbenchEvent } from "@arp/shared-types";
import { api } from "@/lib/api";

/**
 * The workbench event stream (`streamWorkbenchEvents`, PR-5.7; ticket 22): one EventSource per open workbench, shared
 * by every component that listens (the Explorer refresh, the chat's cancel notices). EventSource reconnects on its own
 * with `Last-Event-ID`; a `cursor_expired` answer means events were missed, so it is passed on and the stream is
 * reopened from now. `stream_open` is sent on every (re)connect, because events published while disconnected (or lost
 * by a failed publish) are not replayed: listeners re-list then. Events carry IDs and statuses, never content. Only
 * the job-worker publishes so far (simulation status and outputs); other writes refresh the Explorer themselves.
 */
export type WorkbenchSignal = WorkbenchEvent | { type: "stream_open"; workbench_id: string };
type Listener = (signal: WorkbenchSignal) => void;

interface Hub { source: EventSource | null; listeners: Set<Listener>; closed: boolean }
const hubs = new Map<string, Hub>();

function open(workbenchId: string, hub: Hub) {
  const source = new EventSource(api.workbenchEventsUrl(workbenchId));
  hub.source = source;
  const emit = (signal: WorkbenchSignal) => hub.listeners.forEach((l) => l(signal));
  source.onopen = () => emit({ type: "stream_open", workbench_id: workbenchId });
  source.onmessage = (message) => {
    let event: WorkbenchEvent;
    try { event = JSON.parse(message.data) as WorkbenchEvent; } catch { return; }
    if (event.workbench_id !== undefined && event.workbench_id !== workbenchId) return;
    emit(event);
    if (event.type === "cursor_expired") {
      source.close();
      if (!hub.closed) open(workbenchId, hub);
    }
  };
}

export function useWorkbenchEvents(workbenchId: string | undefined, onSignal: Listener) {
  const handler = useRef(onSignal);
  useEffect(() => { handler.current = onSignal; });
  useEffect(() => {
    if (!workbenchId || typeof EventSource === "undefined") return;
    let hub = hubs.get(workbenchId);
    if (!hub) {
      hub = { source: null, listeners: new Set(), closed: false };
      hubs.set(workbenchId, hub);
      open(workbenchId, hub);
    }
    const listener: Listener = (signal) => handler.current(signal);
    hub.listeners.add(listener);
    const current = hub;
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        current.closed = true;
        current.source?.close();
        hubs.delete(workbenchId);
      }
    };
  }, [workbenchId]);
}

/** Explorer refresh: a new version, a terminal job (its outputs may have been published while we weren't listening), or a (re)connect. */
export function refreshesExplorer(signal: WorkbenchSignal): boolean {
  if (signal.type === "file_version_created" || signal.type === "cursor_expired" || signal.type === "stream_open") return true;
  const status = (signal.data as { status?: unknown } | undefined)?.status;
  return signal.type === "job_status_changed" && (status === "succeeded" || status === "failed" || status === "cancelled");
}
