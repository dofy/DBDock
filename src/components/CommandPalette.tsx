import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Search, Star } from "lucide-react";
import { isImeKey, useLayer } from "../layers";
import { EnvBadge } from "./Home";
import { DbIcon } from "./DbIcon";
import { t } from "../i18n";
import { filterCommands, type PaletteCommand } from "../commandPalette";

interface Props {
  commands: PaletteCommand[];
  onClose: () => void;
  onRun: (command: PaletteCommand) => void;
  label?: string;
  placeholder?: string;
  empty?: string;
  controls?: ReactNode;
  loading?: boolean;
  status?: ReactNode;
  onFavorite?: (command: PaletteCommand) => void;
  preview?: boolean;
}

export function CommandPalette({ commands, onClose, onRun, label = t("Command palette"), placeholder = t("Search commands"),
  empty = t("No matching commands"), controls, loading, status, onFavorite, preview }: Props) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const layer = useLayer(onClose, false);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const matches = filterCommands(commands, query);
  const selected = Math.max(0, matches.findIndex((command) => command.id === selectedId));
  const current = matches[selected];

  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [current?.id, selected]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKey(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); event.stopPropagation();
      input.current?.focus();
      if (matches.length) setSelectedId(matches[(selected + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length].id);
    } else if (event.key === "Enter" && event.target === input.current) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat && current) onRun(current);
    }
  };

  return <div ref={layer} className="palette-backdrop" onMouseDown={event => { event.preventDefault(); onClose(); }}>
    <div className="command-palette" role="dialog" aria-modal="true" aria-label={label} onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={onKeyDown}>
      <div className="palette-search"><Search size={16} aria-hidden="true"/><input ref={input} data-initial-focus role="combobox" aria-expanded="true" aria-controls={listId}
        aria-autocomplete="list" aria-activedescendant={current ? `${listId}-${selected}` : undefined} aria-label={placeholder} placeholder={placeholder}
        value={query} onChange={(event) => { setQuery(event.target.value); setSelectedId(undefined); }} spellCheck={false}/><kbd>Esc</kbd></div>
      {controls && <div className="palette-controls" onClick={() => { setSelectedId(undefined); input.current?.focus(); }}>{controls}</div>}
      {status && <div className="palette-status" role="status">{status}</div>}
      <div className="palette-results" id={listId} role="listbox" aria-busy={loading} aria-label={label} ref={list}>
        {matches.length ? matches.map((command, position) => <button key={command.id} type="button" className="palette-item" id={`${listId}-${position}`} role="option"
          aria-selected={position === selected} tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => onRun(command)}>
          {command.favorite && <Star size={13} className="palette-star" fill="currentColor" aria-hidden="true" />}
          {command.kind && <DbIcon kind={command.kind} size={16} />}
          {command.path ? <span className="palette-object">
            <span className="palette-title" title={command.label}>{command.label}</span>
            <span className="palette-path" title={command.path}>{command.path}</span>
          </span> : <span className="palette-title" title={command.detail ?? command.label}>{command.label}</span>}
          {command.env && <EnvBadge env={command.env} />}
          {command.category && <span className="palette-category" title={command.category}>{command.category}</span>}
          {!onFavorite && !preview && <span className="palette-shortcut" aria-hidden={!command.shortcut || undefined}>
            {command.shortcut && <kbd>{command.shortcut}</kbd>}
          </span>}
        </button>) : !loading && <div className="palette-empty">{empty}</div>}
      </div>
      {preview && current?.detail && <pre className="palette-preview">{current.detail}</pre>}
      <div className="palette-footer">
        {onFavorite ? <button className="palette-favorite" type="button" disabled={!current} aria-pressed={current?.favorite ?? false}
          onClick={() => { if (current) { setSelectedId(current.id); onFavorite(current); } input.current?.focus(); }}>
          <Star size={14} fill={current?.favorite ? "currentColor" : "none"} aria-hidden="true" />
          {t(current?.favorite ? "Remove favorite" : "Add favorite")}
        </button> : <span>{preview ? t("Load into editor") : t("Choose a command")}</span>}
        <span className="palette-navigation"><kbd>↑</kbd><kbd>↓</kbd><kbd>↵</kbd></span>
      </div>
    </div>
  </div>;
}
