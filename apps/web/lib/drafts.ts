/**
 * In-memory drafts for unsaved research and configuration text (HC-03) and unsent chat messages (HC-04).
 *
 * Drafts live in this module only: never in browser storage (`browser-storage.ts` is for
 * preferences), so a reload clears them. Keys always start with the workbench ID, and item drafts
 * add the edited item, so a draft can't surface in another workbench or for another item.
 */
const drafts = new Map<string, unknown>();

export const draftKey = (workbenchId: string, ...parts: string[]) => [workbenchId, ...parts].join(":");

/** An unsent chat message (HC-04): one draft per workbench and chat session. */
export const chatDraftKey = (workbenchId: string, sessionId: string) => draftKey(workbenchId, "chat", sessionId);

export function readDraft<T>(key: string): T | undefined {
  return drafts.get(key) as T | undefined;
}

export function writeDraft<T>(key: string, value: T) {
  drafts.set(key, value);
}

export function clearDraft(key: string) {
  drafts.delete(key);
}
