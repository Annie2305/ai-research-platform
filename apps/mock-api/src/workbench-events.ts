import type { WorkbenchEvent } from "@arp/shared-types";

/**
 * The mock's workbench event stream (streamWorkbenchEvents, ticket 22). Events are kept in memory per workbench; the
 * cursor is the event's 1-based index. Like the real API: no cursor starts at the newest event, a known cursor resumes
 * after it, an unknown one gets `cursor_expired` and the response ends. Only mock simulations publish.
 */
export interface WorkbenchSubscriber {
  send: (cursor: number, event: WorkbenchEvent) => void;
}

export class MockWorkbenchEvents {
  private events = new Map<string, WorkbenchEvent[]>();
  private subscribers = new Map<string, Set<WorkbenchSubscriber>>();

  publish(workbenchId: string, type: NonNullable<WorkbenchEvent["type"]>, data: Record<string, unknown>) {
    const list = this.events.get(workbenchId) ?? [];
    this.events.set(workbenchId, list);
    const event: WorkbenchEvent = { type, workbench_id: workbenchId, data };
    list.push(event);
    for (const s of this.subscribers.get(workbenchId) ?? []) s.send(list.length, event);
  }

  /** Replays after `lastEventId` and subscribes; `expired` when that cursor is unknown. Returns an unsubscribe. */
  subscribe(workbenchId: string, lastEventId: string | undefined, sub: WorkbenchSubscriber): { expired: true } | { expired: false; unsubscribe: () => void } {
    const list = this.events.get(workbenchId) ?? [];
    if (lastEventId !== undefined) {
      const cursor = Number(lastEventId);
      if (!Number.isSafeInteger(cursor) || cursor < 1 || cursor > list.length) return { expired: true };
      list.slice(cursor).forEach((e, i) => sub.send(cursor + i + 1, e));
    }
    const set = this.subscribers.get(workbenchId) ?? new Set();
    this.subscribers.set(workbenchId, set);
    set.add(sub);
    return { expired: false, unsubscribe: () => set.delete(sub) };
  }
}
