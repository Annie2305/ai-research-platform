import type { KeyboardEvent } from "react";

/**
 * Opens an element's context menu from the keyboard (Shift+F10 or the context-menu key). Browsers usually do this
 * natively, but not everywhere, so the menu is opened explicitly at the element's position. Returns true if handled.
 */
export function openContextMenuFromKeyboard(e: KeyboardEvent<HTMLElement>): boolean {
  if (!((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu")) return false;
  e.preventDefault();
  const el = e.currentTarget;
  const row = (el.firstElementChild as HTMLElement | null) ?? el;
  const box = row.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 24, clientY: box.top + box.height / 2 }));
  return true;
}
