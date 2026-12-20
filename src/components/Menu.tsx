import { useLayoutEffect, useRef, type ReactNode } from "react";
import { isImeKey, topLayer } from "../layers";

interface Props {
  anchor: HTMLElement;
  label: string;
  className?: string;
  point?: { x: number; y: number };
  onClose: () => void;
  children: ReactNode;
}

export function Menu({ anchor, label, className = "menu", point, onClose, children }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const menu = ref.current!;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const x = point?.x ?? rect.right - menu.offsetWidth;
      const y = point?.y ?? rect.bottom + 4;
      menu.style.left = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8)) + "px";
    };
    const dismiss = () => close.current();
    const outside = (event: Event) => {
      if (topLayer() !== menu || !(event.target instanceof Node)) return;
      if (!menu.contains(event.target) && !anchor.contains(event.target)) dismiss();
    };
    const key = (event: KeyboardEvent) => {
      if (topLayer() !== menu || isImeKey(event) || event.defaultPrevented) return;
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        event.stopImmediatePropagation();
        dismiss();
        return;
      }
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const index = items.findIndex(item => item === document.activeElement);
      const last = items.length - 1;
      const next = event.key === "Home" ? 0 : event.key === "End" ? last
        : event.key === "ArrowUp" ? (index <= 0 ? last : index - 1)
        : event.key === "ArrowDown" ? (index === last ? 0 : index + 1) : undefined;
      if (next !== undefined) {
        event.preventDefault();
        event.stopImmediatePropagation();
        items[next]?.focus();
      }
    };
    place();
    menu.querySelector<HTMLButtonElement>("button:enabled")?.focus();
    menu.addEventListener("dbdock:dismiss-menu", dismiss);
    window.addEventListener("resize", place);
    window.addEventListener("keydown", key);
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("click", outside, true);
    return () => {
      menu.removeEventListener("dbdock:dismiss-menu", dismiss);
      window.removeEventListener("resize", place);
      window.removeEventListener("keydown", key);
      document.removeEventListener("mousedown", outside, true);
      document.removeEventListener("click", outside, true);
      if (menu.contains(document.activeElement) || document.activeElement === document.body) anchor.focus({ preventScroll: true });
    };
  }, [anchor, point]);

  return <div ref={ref} className={className} role="menu" aria-label={label}
    onClick={event => event.stopPropagation()}>{children}</div>;
}
