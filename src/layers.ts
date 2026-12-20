import { useLayoutEffect, useRef } from "react";
import { inEditor } from "./settings";

// WebKit can end composition before the confirming keydown.
export const isImeKey = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

function lastVisible(selector: string, parent: ParentNode = document) {
  return Array.from(parent.querySelectorAll<HTMLElement>(selector)).reverse()
    .find(element => !element.closest("[hidden]"));
}

// Follow the CSS stacking order, including menus inside the frontmost dialog.
// A hidden session may still have a mounted workspace dialog.
export function topLayer() {
  const surface = lastVisible("dialog[open]") ?? lastVisible(".palette-backdrop") ?? lastVisible(".modal-backdrop");
  return lastVisible(".menu, .host-menu", surface ?? document) ?? surface;
}

function focusable(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>(
    'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]',
  )).filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden");
}

/** The backdrop owns the focus boundary. Palettes restore focus only on dismissal. */
export function useLayer(onClose: (() => void) | undefined, restore = true) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const enabled = !!onClose;
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;
    const previous = document.activeElement;
    const focusFirst = () => {
      const first = root.querySelector<HTMLElement>("[data-initial-focus]:not(:disabled)") ?? focusable(root)[0];
      (first ?? root.querySelector<HTMLElement>('[role="dialog"]'))?.focus();
    };
    const contain = (event: FocusEvent) => {
      if (event.target instanceof Node && !root.contains(event.target) && topLayer() === root) focusFirst();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      if (event.defaultPrevented || isImeKey(event) || inEditor(event) || topLayer() !== root) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) close.current?.();
      } else if (event.key === "Tab") {
        const items = focusable(root);
        const index = items.indexOf(document.activeElement as HTMLElement);
        if (index === -1 || index === (event.shiftKey ? 0 : items.length - 1)) {
          event.preventDefault();
          (event.shiftKey ? items[items.length - 1] : items[0])?.focus();
        }
      }
    };
    if (topLayer() === root && !root.contains(previous)) focusFirst();
    document.addEventListener("focusin", contain);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("focusin", contain);
      window.removeEventListener("keydown", key);
      if (restore && previous instanceof HTMLElement && previous.isConnected && topLayer() === root) previous.focus();
    };
  }, [enabled, restore]);
  return ref;
}
