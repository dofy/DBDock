import { Fragment, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { isImeKey, topLayer } from "../layers";

export interface GridContextMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
}

export interface GridContextMenuGroup {
  id: string;
  items: readonly GridContextMenuItem[];
}

interface Props {
  x: number;
  y: number;
  label: string;
  groups: readonly GridContextMenuGroup[];
  placement?: "below" | "above";
  triggerRef?: RefObject<HTMLElement | null>;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  onClose: (restoreFocus: boolean) => void;
}

export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
  placement: "below" | "above" = "below",
): { left: number; top: number } {
  const safeW = Number.isFinite(menuWidth) && menuWidth > 0 ? menuWidth : 0;
  const safeH = Number.isFinite(menuHeight) && menuHeight > 0 ? menuHeight : 0;
  const maxLeft = Math.max(margin, viewportWidth - safeW - margin);
  const maxTop = Math.max(margin, viewportHeight - safeH - margin);
  const rawTop = placement === "above" ? y - safeH : y;
  return {
    left: Math.round(Math.max(margin, Math.min(x, maxLeft))),
    top: Math.round(Math.max(margin, Math.min(rawTop, maxTop))),
  };
}

export function GridContextMenu({ x, y, label, groups, placement = "below", triggerRef, scrollContainerRef, onClose }: Props) {
  const menuRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [focusedId, setFocusedId] = useState<string | null>(null);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;

    const place = () => {
      const rect = menu.getBoundingClientRect();
      const pos = clampMenuPosition(
        x,
        y,
        rect.width || menu.offsetWidth,
        rect.height || menu.offsetHeight,
        window.innerWidth,
        window.innerHeight,
        8,
        placement,
      );
      menu.style.left = `${pos.left}px`;
      menu.style.top = `${pos.top}px`;
    };

    place();
    const firstEnabled = menu.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
    if (firstEnabled) {
      firstEnabled.focus({ preventScroll: true });
      setFocusedId(firstEnabled.dataset.itemId ?? null);
    } else {
      menu.focus({ preventScroll: true });
      setFocusedId(null);
    }

    const enabledItems = () =>
      Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));

    const onKeyDown = (event: KeyboardEvent) => {
      if (topLayer() !== menu || isImeKey(event) || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeRef.current(true);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeRef.current(true);
        return;
      }
      const items = enabledItems();
      if (!items.length) return;
      const index = items.findIndex((item) => item === document.activeElement);
      const last = items.length - 1;
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : event.key === "ArrowUp"
                ? (index <= 0 ? last : index - 1)
                : (index < 0 || index === last ? 0 : index + 1);
        const nextEl = items[next];
        nextEl?.focus({ preventScroll: true });
        setFocusedId(nextEl?.dataset.itemId ?? null);
        return;
      }
      if ((event.key === "Enter" || event.key === " ") && index >= 0) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        items[index]?.click();
      }
    };

    const onOutside = (event: Event) => {
      if (topLayer() !== menu || !(event.target instanceof Node)) return;
      if (triggerRef?.current?.contains(event.target)) return;
      if (!menu.contains(event.target)) {
        closeRef.current(false);
      }
    };

    const scrollContainer = scrollContainerRef?.current ?? null;
    const initialScrollTop = scrollContainer?.scrollTop ?? 0;
    const initialScrollLeft = scrollContainer?.scrollLeft ?? 0;
    const initialWindowX = window.scrollX;
    const initialWindowY = window.scrollY;
    const onScroll = () => {
      const containerMoved =
        !!scrollContainer &&
        (Math.abs(scrollContainer.scrollTop - initialScrollTop) > 0.5 ||
          Math.abs(scrollContainer.scrollLeft - initialScrollLeft) > 0.5);
      const windowMoved =
        Math.abs(window.scrollX - initialWindowX) > 0.5 ||
        Math.abs(window.scrollY - initialWindowY) > 0.5;
      if (containerMoved || windowMoved) {
        closeRef.current(false);
      }
    };

    const onResize = () => closeRef.current(false);
    const onBlur = () => closeRef.current(false);
    const onDismiss = () => closeRef.current(false);

    const tabPane = menu.closest(".tab-pane");
    let tabObserver: MutationObserver | null = null;
    if (tabPane && typeof MutationObserver !== "undefined") {
      tabObserver = new MutationObserver(() => {
        if (tabPane.hasAttribute("hidden")) closeRef.current(false);
      });
      tabObserver.observe(tabPane, { attributes: true, attributeFilter: ["hidden"] });
    }

    menu.addEventListener("dbdock:dismiss-menu", onDismiss);
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onOutside, true);
    document.addEventListener("click", onOutside, true);
    scrollContainer?.addEventListener("scroll", onScroll);
    window.addEventListener("scroll", onScroll);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);

    return () => {
      tabObserver?.disconnect();
      menu.removeEventListener("dbdock:dismiss-menu", onDismiss);
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onOutside, true);
      document.removeEventListener("click", onOutside, true);
      scrollContainer?.removeEventListener("scroll", onScroll);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
    };
  }, [x, y, placement, triggerRef, scrollContainerRef]);

  const visibleGroups = groups.filter((group) => group.items.length > 0);

  return (
    <div
      ref={menuRef}
      className="menu grid-context-menu"
      role="menu"
      tabIndex={-1}
      aria-label={label}
      style={{ left: `${x}px`, top: `${y}px` }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {visibleGroups.map((group, groupIndex) => (
        <Fragment key={group.id}>
          {groupIndex > 0 && <hr className="grid-menu-sep" role="separator" />}
          {group.items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              data-item-id={item.id}
              data-focused={focusedId === item.id && !item.disabled ? "true" : undefined}
              className={item.danger ? "grid-menu-item danger" : "grid-menu-item"}
              disabled={item.disabled}
              aria-disabled={item.disabled ? "true" : undefined}
              onFocus={() => setFocusedId(item.id)}
              onBlur={(e) => {
                if (!(e.relatedTarget instanceof Node) || !menuRef.current?.contains(e.relatedTarget)) {
                  setFocusedId(null);
                }
              }}
              onClick={() => {
                if (item.disabled) return;
                item.onSelect();
              }}
            >
              {item.icon && <span className="grid-menu-icon" aria-hidden="true">{item.icon}</span>}
              <span className="grid-menu-label">{item.label}</span>
            </button>
          ))}
        </Fragment>
      ))}
    </div>
  );
}
