/**
 * Per-user browser preferences (PR-6.2): panel layout, last workbench.
 * localStorage may be unavailable (private mode, blocked site data), so every access is guarded
 * and the UI must work without it. Never use this for state that must persist reliably.
 */
export const safeStorage = {
  getItem(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // ignore: preferences are best-effort
    }
  },
};

export const storageKeys = {
  theme: "arp:theme",
  layout: (userId: string) => `arp:layout:${userId}`,
  sidebarLayout: (userId: string) => `arp:layout-sidebar:${userId}`,
  explorerLayout: (userId: string) => `arp:layout-explorer:${userId}`,
  lastWorkbench: (userId: string) => `arp:last-workbench:${userId}`,
};
