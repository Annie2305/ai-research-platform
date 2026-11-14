"use client";

import { useSyncExternalStore } from "react";

/**
 * Below this viewport width the workspace shows one pane at a time (HC-02).
 * Desktop pane minimums (explorer 180 px, viewer 320 px, chat 280 px) fit the
 * default 20/45/35 split from 900 px up, so the split view starts there.
 */
export const COMPACT_BREAKPOINT_PX = 900;
const QUERY = `(max-width: ${COMPACT_BREAKPOINT_PX - 0.02}px)`;

function subscribe(onChange: () => void) {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True while the viewport is narrower than the three-pane split view needs. */
export function useCompactLayout(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => false);
}
