import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, FileDown } from "lucide-react";
import { t } from "../i18n";
import { isImeKey } from "../layers";
import type { ExportFormat } from "../sqlResultExport";
import { GridContextMenu, type GridContextMenuGroup } from "./GridContextMenu";

interface Props {
  disabled?: boolean;
  exporting?: boolean;
  onExport: (format: ExportFormat) => void;
}

export function SelectionExportButton({ disabled, exporting, onExport }: Props) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const pendingFocusReturnRef = useRef(false);
  const prevExportingRef = useRef(!!exporting);
  const isDisabled = !!disabled || !!exporting;
  const open = menuPos !== null && !isDisabled;

  useEffect(() => {
    if (isDisabled && menuPos !== null) setMenuPos(null);
  }, [isDisabled, menuPos]);

  useLayoutEffect(() => {
    const wasExporting = prevExportingRef.current;
    prevExportingRef.current = !!exporting;
    if (wasExporting && !exporting && pendingFocusReturnRef.current) {
      pendingFocusReturnRef.current = false;
      const active = document.activeElement;
      const focusLostOrSelf =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        active === triggerRef.current;
      if (focusLostOrSelf && !disabled) {
        triggerRef.current?.focus({ preventScroll: true });
      }
    } else if (!wasExporting && !exporting && pendingFocusReturnRef.current) {
      pendingFocusReturnRef.current = false;
    }
  }, [exporting, disabled]);

  const openMenu = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    pendingFocusReturnRef.current = false;
    const rect = btn.getBoundingClientRect();
    setMenuPos({ x: Math.round(rect.left), y: Math.round(rect.top - 4) });
  }, []);

  const handleClose = useCallback((restoreFocus: boolean) => {
    setMenuPos(null);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const triggerExport = useCallback(
    (format: ExportFormat) => {
      setMenuPos(null);
      pendingFocusReturnRef.current = true;
      triggerRef.current?.focus({ preventScroll: true });
      onExport(format);
    },
    [onExport],
  );

  const groups = useMemo<GridContextMenuGroup[]>(
    () => [
      {
        id: "export",
        items: [
          {
            id: "export-selection-csv",
            label: t("Export selection as CSV…"),
            icon: <FileDown size={14} />,
            disabled: isDisabled,
            onSelect: () => triggerExport("csv"),
          },
          {
            id: "export-selection-json",
            label: t("Export selection as JSON…"),
            icon: <FileDown size={14} />,
            disabled: isDisabled,
            onSelect: () => triggerExport("json"),
          },
        ],
      },
    ],
    [isDisabled, triggerExport],
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="grid-export-sel-btn"
        disabled={isDisabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("Export selection")}
        title={t("Export selection")}
        onClick={() => {
          if (isDisabled) return;
          if (open) {
            setMenuPos(null);
          } else {
            openMenu();
          }
        }}
        onKeyDown={(e) => {
          if (isDisabled || isImeKey(e.nativeEvent)) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) openMenu();
          }
        }}
      >
        {exporting ? (
          <span className="loading-spinner grid-export-sel-spinner" aria-hidden="true" />
        ) : (
          <FileDown size={13} className="grid-export-sel-icon" aria-hidden="true" />
        )}
        <span className="grid-export-sel-label">{t("Export selection")}</span>
        <ChevronDown size={12} className="grid-export-sel-chevron" aria-hidden="true" />
      </button>
      {open && menuPos && (
        <GridContextMenu
          x={menuPos.x}
          y={menuPos.y}
          placement="above"
          triggerRef={triggerRef}
          label={t("Export selection")}
          groups={groups}
          onClose={handleClose}
        />
      )}
    </>
  );
}
