import { t, tf, tfPlural } from "../i18n";
import { isImeKey, topLayer } from "../layers";
import { Menu } from "./Menu";
import { inEditor, updateSettings, useSettings } from "../settings";
import type { MenuAction } from "../useAppMenu";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useFeedbackDialog } from "./FeedbackDialog";
import { api, ENV_LABEL, ENVS, errText, type ConnectionConfig } from "../api";
import { DbIcon } from "./DbIcon";
import { ResultEmpty } from "./DataGrid";
import { PromptDialog } from "./Dialogs";
import { useToast } from "./Toast";
import { TransferDialog } from "./TransferDialog";
import { ImportDialog } from "./ImportDialog";
import { SshHostsDialog } from "./SshHostsDialog";
import { HealthDialog } from "./HealthDialog";
import { clearAllHealth, clearHealth, healthSnapshot, latestHealth, subscribeHealth } from "../healthHistory";
import { Activity, AlertCircle, Check, CheckCircle2, ChevronDown, ChevronRight, Database, FileUp, Folder, FolderInput, FolderPlus, GripVertical, Inbox, ListChecks, MoreHorizontal, PenLine, Pencil, Plug, Plus, SquareCheck, SquareMinus, Trash2, X } from "lucide-react";

const SEP = " / ";
/** null = all connections, "" = ungrouped, otherwise a group path (includes subgroups). */
type GroupSel = string | null;
type DragItem = { kind: "group"; path: string } | { kind: "connections"; ids: string[] };

const within = (g: string, root: string) => g === root || g.startsWith(root + SEP);
const leaf = (g: string) => g.split(SEP).pop() ?? g;
const depth = (g: string) => g.split(SEP).length - 1;

// All connections is the root for folders. Ungrouped only accepts connections.
function dropPath(item: DragItem | null, target: GroupSel): string | null {
  if (!item) return null;
  if (item.kind === "connections") return target;
  if (target === "" || (target && within(target, item.path))) return null;
  const next = target ? target + SEP + leaf(item.path) : leaf(item.path);
  return next === item.path ? null : next;
}

export function EnvBadge({ env }: { env: string }) {
  if (!env) return null;
  return <span className={`env-badge env-${env}`}>{t(ENV_LABEL[env] ?? env.toUpperCase())}</span>;
}

function target(c: ConnectionConfig) {
  if (c.kind === "sqlite") return c.file;
  if (c.kind === "d1") return `D1 · ${c.database.slice(0, 8)}… · account ${c.cfAccountId.slice(0, 6)}…`;
  if (c.kind === "mongodb" && c.host.startsWith("mongodb")) return c.host.replace(/\/\/[^@/]*@/, "//");
  return `${c.user ? `${c.user}@` : ""}${c.host}:${c.port}${c.kind === "redis" ? `/${c.redisDb}` : c.database ? `/${c.database}` : ""}`;
}

type Dialog =
  | { kind: "new-group"; parent: string }
  | { kind: "rename-group"; path: string }
  | { kind: "delete-group"; path: string }
  | { kind: "move"; ids: string[] }
  | { kind: "export"; ids?: string[] }
  | { kind: "import" }
  | { kind: "ssh-hosts" }
  | { kind: "health"; connections: ConnectionConfig[]; sequence: number };

interface Props {
  active: boolean;
  initialLoad: "loading" | "ready" | { error: string };
  action?: MenuAction | null;
  onActionHandled: (action: MenuAction) => void;
  conns: ConnectionConfig[];
  groups: string[];
  reload: () => Promise<void>;
  connecting: string[];
  onConnect: (c: ConnectionConfig) => void;
  onEdit: (c: ConnectionConfig | { newInGroup: string }) => void;
}

export function Home({ active, initialLoad, conns, groups, reload, connecting, onConnect, onEdit, action, onActionHandled }: Props) {
  const toast = useToast();
  const { groupDragTipDismissed } = useSettings();
  const { ask } = useFeedbackDialog();
  const health = useSyncExternalStore(subscribeHealth, healthSnapshot);
  const [query, setQuery] = useState("");
  const [envFilter, setEnvFilter] = useState<string | null>(null);
  const [sel, setSel] = useState<GroupSel>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selection, setPicked] = useState<Set<string>>(new Set());
  const byId = new Map(conns.map(c => [c.id, c]));
  const picked = new Set([...selection].filter(id => byId.has(id)));
  const [treeFocus, setTreeFocus] = useState<GroupSel>(null);
  const retry = useRef<{ id: string; button: HTMLElement } | null>(null);
  const connect = (c: ConnectionConfig, button: HTMLElement) => {
    retry.current = { id: c.id, button };
    onConnect(c);
  };
  useEffect(() => {
    const source = retry.current;
    if (!source || connecting.includes(source.id)) return;
    retry.current = null;
    if (active && !topLayer() && !document.activeElement?.closest(".session-tabs")) source.button.focus();
  }, [active, connecting]);
  const [menu, setMenu] = useState<({ id: string } | { group: string }) & { anchor: HTMLElement; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [hover, setHover] = useState<{ target: GroupSel; conflict: boolean }>();
  const [dragging, setDragging] = useState<DragItem | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const dragPreview = useRef<HTMLDivElement>(null);
  const healthSequence = useRef(0);
  const openHealth = (connections: ConnectionConfig[]) => setDialog({ kind: "health", connections, sequence: ++healthSequence.current });

  // Native menu actions that belong to the home screen.
  useEffect(() => {
    if (!active || !action) return;
    onActionHandled(action);
    switch (action.id) {
      case "import":
        return setDialog({ kind: "import" });
      case "export":
        return setDialog({ kind: "export", ids: picked.size ? [...picked] : undefined });
      case "ssh-hosts":
        return setDialog({ kind: "ssh-hosts" });
      case "new-group":
        return setDialog({ kind: "new-group", parent: sel && sel !== "" ? sel : "" });
      case "find":
        return searchRef.current?.focus();
      case "reload":
        void reload();
        return;
    }
    // Only react to new actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, action, onActionHandled]);

  // Forget a selected group that no longer exists.
  useEffect(() => {
    if (sel && !groups.includes(sel)) setSel(null);
  }, [groups, sel]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && e.key !== "f") return;
      if (e.defaultPrevented || isImeKey(e) || inEditor(e) || topLayer()) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === "f") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape" && !e.repeat) {
        if (query) setQuery("");
        else setPicked(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, query]);

  // Keep drag and delete requests mutually exclusive through the list refresh.
  const changing = useRef(false);
  const [mutating, setMutating] = useState(false);
  const mutate = async (fn: () => Promise<void>) => {
    if (changing.current) return;
    changing.current = true;
    setMutating(true);
    try {
      await fn();
    } catch (e) {
      toast("error", errText(e));
    } finally {
      changing.current = false;
      setMutating(false);
    }
  };

  const groupCount = (g: string) => conns.filter((c) => within(c.group, g)).length;
  const ungrouped = conns.filter((c) => !c.group).length;

  const inGroup = conns.filter((c) => (sel === null ? true : sel === "" ? !c.group : within(c.group, sel)));
  const envCounts = new Map<string, number>();
  for (const c of inGroup) envCounts.set(c.env || "", (envCounts.get(c.env || "") ?? 0) + 1);
  const q = query.trim().toLowerCase();
  const shown = inGroup.filter(
    (c) => (envFilter === null || (c.env || "") === envFilter) && (!q || `${c.group} ${c.name} ${c.env} ${c.kind} ${target(c)} ${c.ssh.enabled ? c.ssh.host : ""}`.toLowerCase().includes(q)),
  );

  const visible = new Set(shown.map(c => c.id));
  const visiblePicked = [...picked].filter(id => visible.has(id));
  const hidden = picked.size - visiblePicked.length;
  const scope = (ids: string[]) => tf("{count} connection(s) · {hidden} hidden · {prod} PROD", {
    count: ids.length, hidden: ids.filter(id => !visible.has(id)).length,
    prod: ids.filter(id => byId.get(id)?.env === "production").length,
  });
  const groupScope = (group: string) => scope(conns.filter(c => within(c.group, group)).map(c => c.id));
  const allIds = conns.map(c => c.id);
  const sections = useMemo(() => {
    const m = new Map<string, ConnectionConfig[]>();
    for (const c of [...shown].sort((a, b) => (a.group || "￿").localeCompare(b.group || "￿") || a.name.localeCompare(b.name)))
      m.set(c.group || "", [...(m.get(c.group || "") ?? []), c]);
    return [...m.entries()];
  }, [shown]);

  // Tree rows: hide children of collapsed groups.
  const treeRows = groups.filter((g) => !groups.some((p) => p !== g && within(g, p) && collapsed.has(p)));
  const hasChildren = (g: string) => groups.some((x) => x !== g && within(x, g));

  const rows = [null, ...treeRows, ""];
  const stop = rows.includes(treeFocus) ? treeFocus : null;
  const toggleGroup = (group: string) => setCollapsed(current => {
    const next = new Set(current);
    if (next.has(group)) next.delete(group);
    else next.add(group);
    return next;
  });
  const treeItem = (group: GroupSel) => ({
    className: "tree-target",
    role: "treeitem",
    "aria-keyshortcuts": group ? "Shift+F10" : undefined,
    "aria-level": group ? depth(group) + 1 : 1,
    "aria-selected": sel === group,
    "aria-expanded": group && hasChildren(group) ? !collapsed.has(group) : undefined,
    tabIndex: stop === group ? 0 : -1,
    onFocus: () => setTreeFocus(group),
    onClick: () => { setTreeFocus(group); setSel(group); },
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.target !== e.currentTarget || isImeKey(e.nativeEvent)) return;
      const index = rows.indexOf(group);
      let next = index;
      if (e.key === "ArrowUp") next--;
      else if (e.key === "ArrowDown") next++;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = rows.length - 1;
      else if (e.key === "Enter" || e.key === " ") setSel(group);
      else if (group && e.key === "ArrowRight") {
        if (collapsed.has(group)) toggleGroup(group);
        else if (hasChildren(group)) next++;
      } else if (group && e.key === "ArrowLeft") {
        if (hasChildren(group) && !collapsed.has(group)) toggleGroup(group);
        else if (group.includes(SEP)) next = rows.indexOf(group.slice(0, group.lastIndexOf(SEP)));
      } else if (group && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
        e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".more")?.click();
      } else return;
      e.preventDefault();
      if (index !== next) e.currentTarget.closest(".tree")?.querySelectorAll<HTMLElement>('[role="treeitem"]')[next]?.focus();
    },
  });

  const togglePick = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const deleteConnections = (ids: string[]) => mutate(async () => {
    const names = conns.filter((c) => ids.includes(c.id)).map((c) => c.name);
    const msg = ids.length === 1 ? tf('Delete connection "{name}" and its saved passwords?', { name: names[0] }) : `${tf("Delete {count} connections and their saved passwords?", { count: ids.length })}\n\n${names.join(", ")}`;
    if (!(await ask(msg, { target: scope(ids), title: t("Delete"), kind: "danger", okLabel: t("Delete") }))) return;
    await api.deleteConnections(ids);
    clearHealth(ids);
    toast("ok", ids.length === 1 ? tf("Deleted {name}", { name: names[0] }) : tf("Deleted {count} connections", { count: ids.length }));
    setPicked(current => new Set([...current].filter(id => !ids.includes(id))));
    await reload();
  });

  const startDrag = (e: React.DragEvent, item: DragItem) => {
    // Keep names, paths and connection IDs out of the system drag payload.
    e.dataTransfer.setData("text/plain", item.kind === "group" ? "DBDock group" : "DBDock connections");
    e.dataTransfer.effectAllowed = "move";
    if (item.kind === "connections" && item.ids.length > 1 && dragPreview.current) {
      e.dataTransfer.setDragImage(dragPreview.current, 0, 0);
    }
    setMenu(null);
    setDragging(item);
  };

  const endDrag = () => {
    setDragging(null);
    setHover(undefined);
  };

  const relocateGroup = async (from: string, to: string) => {
    const count = await api.renameGroup(from, to);
    const remap = (path: string) => within(path, from) ? to + path.slice(from.length) : path;
    const selected = sel && within(sel, from) ? remap(sel) : to;
    await reload();
    setCollapsed(current => new Set([...current].map(remap).filter(path => path === selected || !within(selected, path))));
    setSel(selected);
    return count;
  };

  const moveItem = (item: DragItem, path: string) => mutate(async () => {
    const target = item.kind === "group" ? groupScope(item.path) : scope(item.ids);
    if (!await ask(tf("Move to {group}?", { group: path || t("Ungrouped") }), {
      target, title: t("Move"), okLabel: t("Move"),
    })) return;
    if (item.kind === "group") {
      await relocateGroup(item.path, path);
      toast("ok", tf("Moved group to {path}", { path }));
    } else {
      const moved = await api.moveConnections(item.ids, path);
      await reload();
      setPicked(new Set());
      toast("ok", tf("Moved {count} to {group}", { count: moved, group: path || t("Ungrouped") }));
    }
  });

  const dropProps = (target: GroupSel) => {
    const path = mutating ? null : dropPath(dragging, target);
    const conflict = dragging?.kind === "group" && path !== null && groups.includes(path);
    const highlight = hover?.target === target ? (conflict ? "drop-conflict" : "drop") : "";
    return {
      className: `tree-row ${sel === target ? "on" : ""} ${highlight}`,
      onDragOver: (e: React.DragEvent) => {
        if (path === null) return;
        if (hover?.target !== target) setHover({ target, conflict });
        if (conflict) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
      },
      onDragLeave: (e: React.DragEvent) => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
        setHover(current => current?.target === target ? undefined : current);
      },
      onDrop: (e: React.DragEvent) => {
        if (!dragging || path === null || conflict) return;
        e.preventDefault();
        e.stopPropagation();
        endDrag();
        void moveItem(dragging, path);
      },
    };
  };

  const title = sel === null ? t("All connections") : sel === "" ? t("Ungrouped") : sel;
  const pickedIds = [...picked];
  const showTip = groups.length > 0 && !groupDragTipDismissed;
  // Keep selection order, including connections hidden by the current filter.
  const previewConnections = pickedIds.slice(0, 3).map(id => byId.get(id)!);
  const remaining = picked.size - previewConnections.length;
  const dragCount = dragging?.kind === "connections" ? dragging.ids.length : 0;
  const dropLabel = dragCount > 1 ? tf("Move {count} here", { count: dragCount }) : t("Drop here");
  const dropMark = (target: GroupSel) => (
    <span className="drop-mark" aria-hidden="true">
      {hover?.target === target && hover.conflict ? t("Name taken") : target === null ? t("Top level") : dropLabel}
    </span>
  );
  const dragStatus = !hover
    ? dragCount > 1 ? tf("Move {count} connection(s)", { count: dragCount }) : ""
    : hover.conflict && dragging?.kind === "group"
      ? tf("A group named “{name}” already exists here.", { name: leaf(dragging.path) })
      : tf("Release to move to {group}", { group: hover.target === null ? t("Top level") : hover.target || t("Ungrouped") });

  return (
    <div aria-busy={mutating || initialLoad === "loading"} className={`home-view ${dragging ? "drag-active" : ""} ${dragCount > 1 ? "drag-multiple" : ""}`}>
      {/* WebKit needs a rendered element before dragstart takes its snapshot. */}
      {picked.size > 1 && (
        <div ref={dragPreview} className="connection-drag-preview" aria-hidden="true">
          <div className="drag-stack" data-more={picked.size > 2}>
            <div className="drag-stack-heading">{t("Connections")}<b>{picked.size}</b></div>
            {previewConnections.map(c => (
              <div className="drag-stack-item" key={c.id}>
                <DbIcon kind={c.kind} size={16} />
                <span className="drag-stack-name" dir="auto">{c.name}</span>
              </div>
            ))}
            {remaining > 0 && <div className="drag-stack-more">{tf("and {count} more", { count: remaining })}</div>}
          </div>
        </div>
      )}
      <aside className="home-side">
        <div className="search-box">
          <label className="connection-label" htmlFor="home-search">{t("Search connections")}</label>
          <input ref={searchRef} className="search" id="home-search" placeholder={t("Search  ⌘F")} value={query} onChange={(e) => setQuery(e.target.value)} aria-label={t("Search connections")} />
          {query && (
            <button className="clear" onClick={() => setQuery("")} aria-label={t("Clear search")}>
              <X size={12} />
            </button>
          )}
        </div>
        <ul className="tree" role="tree" aria-label={t("Groups")}>
          <li role="presentation" {...dropProps(null)}>
            <button {...treeItem(null)}>
              <span className="tree-icon"><Database size={14} aria-hidden="true" /></span>
              <span className="tree-name">{t("All connections")}</span>
              <span className="count">{conns.length}</span>
              {dropMark(null)}
            </button>
          </li>
          <li className="tree-head" role="presentation">
            <span>{t("Groups")}</span>
            <button className="icon-btn" title={t("New group")} onClick={e => { e.currentTarget.focus(); setDialog({ kind: "new-group", parent: sel && sel !== "" ? sel : "" }); }}>
              <FolderPlus size={14} />
            </button>
          </li>
          {treeRows.map((g) => (
            <li
              key={g}
              draggable
              onDragStart={(e) => startDrag(e, { kind: "group", path: g })}
              onDragEnd={endDrag}
              style={{ paddingLeft: 8 + Math.min(depth(g), 5) * 14 }}
              role="presentation"
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ group: g, anchor: e.currentTarget.querySelector("button.more")!, x: e.clientX, y: e.clientY });
              }}
              {...dropProps(g)}
            >
              <button
                className={`caret ${hasChildren(g) ? "" : "none"}`}
                aria-label={g} aria-expanded={!collapsed.has(g)} tabIndex={-1}
                onClick={e => { e.stopPropagation(); setTreeFocus(g); toggleGroup(g); }}
              >
                {collapsed.has(g) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              </button>
              <button {...treeItem(g)}>
                <span className="tree-icon"><Folder size={14} aria-hidden="true" /></span>
                <span className="tree-name" title={g}>
                  {leaf(g)}
                </span>
                <span className="count">{groupCount(g)}</span>
                {dropMark(g)}
              </button>
              <button
                className="icon-btn more" tabIndex={stop === g ? 0 : -1}
                aria-label={t("Group actions") + " · " + g}
                title={t("Group actions")} aria-haspopup="menu" aria-expanded={!!menu && "group" in menu && menu.group === g}
                onClick={(e) => {
                  e.stopPropagation();
                  const anchor = e.currentTarget;
                  const rect = anchor.getBoundingClientRect();
                  setMenu(menu?.anchor === anchor ? null : { group: g, anchor, x: rect.left, y: rect.bottom + 4 });
                }}
              >
                <MoreHorizontal size={14} />
              </button>
            </li>
          ))}
          <li role="presentation" {...dropProps("")}>
            <button {...treeItem("")}>
              <span className="caret none" />
              <span className="tree-icon"><Inbox size={14} aria-hidden="true" /></span>
              <span className="tree-name muted">{t("Ungrouped")}</span>
              <span className="count">{ungrouped}</span>
              {dropMark("")}
            </button>
          </li>
        </ul>
        <span className="drag-announcement" role="status">{dragStatus}</span>
        {showTip && (
          <div className="side-hint" role="note">
            <div className="side-hint-head">
              <FolderInput size={16} aria-hidden="true" />
              <strong>{t("Drag to organize")}</strong>
              <button type="button" className="icon-btn" aria-label={t("Don't show this tip again")} title={t("Don't show this tip again")}
                onClick={() => updateSettings({ groupDragTipDismissed: true })}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p>{t("Drag a card or group to a folder. Release when it highlights.")}</p>
          </div>
        )}
      </aside>

      <section className="home-main">
        <div className="home-head">
          <h1 title={title}>{title}</h1>
          <span className="muted">{shown.length}</span>
          <span className="spacer" />
          <button disabled={!shown.length} onClick={e => { e.currentTarget.focus(); openHealth([...shown]); }} title={tf("Batch check shown ({count})", { count: shown.length })}>
            <Activity size={14} />{tf("Batch check ({count})", { count: shown.length })}
          </button>
          <button className="primary" onClick={e => { e.currentTarget.focus(); onEdit({ newInGroup: sel ?? "" }); }}>
            <Plus size={14} />{t("New connection")} </button>
        </div>
        {!showTip && shown.length > 0 && <p className="drag-instruction"><GripVertical size={14} aria-hidden="true" />{t("Hover over a connection card, then drag its handle to a group on the left.")}</p>}
        <div className="env-filter" role="group" aria-label={t("Environment")}>
          <button className={`chip env-all ${envFilter === null ? "on" : ""}`} aria-pressed={envFilter === null} onClick={() => setEnvFilter(null)}>
             {t("All")} {inGroup.length}
          </button>
          {[...ENVS, ""]
            .filter((e) => envCounts.has(e) || envFilter === e)
            .map((e) => (
              <button key={e || "none"} className={`chip env-chip env-${e || "none"} ${envFilter === e ? "on" : ""}`} aria-pressed={envFilter === e} onClick={() => setEnvFilter(envFilter === e ? null : e)}>
                {e ? t(ENV_LABEL[e]) : t("untagged")} {envCounts.get(e) ?? 0}
              </button>
            ))}
        </div>

        {picked.size > 0 && (
          <div className="bulk-bar">
            <b role="status">{tf("{count} selected ({hidden} hidden)", { count: picked.size, hidden })}</b>
            {visiblePicked.length < shown.length && <button className="link" onClick={() => setPicked(new Set([...picked, ...visible]))}>
              {t("Select all visible")}
            </button>}
            {hidden > 0 && <button className="link" onClick={() => setPicked(new Set(visiblePicked))}>
              {t("Clear hidden")}
            </button>}
            <span className="spacer" />
            <button onClick={e => { e.currentTarget.focus(); openHealth(conns.filter((c) => picked.has(c.id))); }}><Activity size={14} />{tf("Check selected ({count})", { count: picked.size })}</button>
            <button disabled={mutating} onClick={e => { e.currentTarget.focus(); setDialog({ kind: "move", ids: pickedIds }); }}><FolderInput size={14} />{t("Move to group…")}</button>
            <button onClick={e => { e.currentTarget.focus(); setDialog({ kind: "export", ids: pickedIds }); }}><FileUp size={14} />{t("Export…")}</button>
            <button disabled={mutating} className="danger" onClick={() => void deleteConnections(pickedIds)}>
              <Trash2 size={14} />{t("Delete")} </button>
            <button onClick={() => setPicked(new Set())} title="Esc">
              <X size={14} />
               {t("Clear selection")} </button>
          </div>
        )}

        <div
          className="home-scroll"
          onClick={(e) => {
            // Clicks on the background (not on a card or a section title) clear the selection.
            if (picked.size && !(e.target as HTMLElement).closest(".card, .section-title, button")) setPicked(new Set());
          }}
        >
          {sections.map(([group, items]) => (
            <section key={group || "-"} className="conn-group">
              {(sections.length > 1 || group !== sel) && (
                <button className="section-title ghost" onClick={() => setSel(group)}>
                  {group || t("Ungrouped")}
                </button>
              )}
              <div className="card-grid">
                {items.map((c) => (
                  <article
                    key={c.id}
                    role="group" aria-label={c.name}
                    className={`card ${c.env === "production" ? "is-prod" : ""} ${picked.has(c.id) ? "picked" : ""} ${picked.size ? "picking" : ""}`}
                    draggable
                    onDragStart={(e) => startDrag(e, { kind: "connections", ids: picked.has(c.id) ? pickedIds : [c.id] })}
                    onDragEnd={endDrag}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ id: c.id, anchor: e.currentTarget.querySelector('button[aria-haspopup="menu"]')!, x: e.clientX, y: e.clientY });
                    }}
                  >
                    <button type="button" className="card-face" aria-pressed={picked.has(c.id)}
                      aria-label={tf("Select {name}", { name: c.name })}
                      onClick={() => togglePick(c.id)}
                      onDoubleClick={e => !picked.size && connect(c, e.currentTarget)}>
                      <span className="card-icon-slot">
                        <DbIcon kind={c.kind} size={34} />
                        <span className="card-drag-handle" title={t("Drag this connection to a group")} aria-label={t("Drag this connection to a group")} role="img"><GripVertical size={16} aria-hidden="true" /></span>
                      </span>
                      <span className="card-text">
                        <span className="card-title">
                          <b title={c.name}>{c.name}</b>
                          <EnvBadge env={c.env} />
                        </span>
                        <span className="card-sub mono" title={target(c)}>
                          {target(c)}
                        </span>
                        {c.ssh.enabled && (
                          <span className="card-sub mono" title={`SSH ${c.ssh.user}@${c.ssh.host}`}>
                            <span className="ssh-tag">SSH</span>
                            {c.ssh.user ? `${c.ssh.user}@` : ""}
                            {c.ssh.host}
                          </span>
                        )}
                        {(() => { const last = latestHealth(c, health); if (!last) return null; const date = new Date(last.checkedAt); const locale = document.documentElement.lang || undefined; const checked = date.toLocaleString(locale); const shortTime = date.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }); const label = `${t(last.status === "ok" ? "Connected" : "Failed")} · ${tf("Last checked: {time}", { time: checked })}`; return (
                          <span className={`card-health ${last.status}`} role="img" title={label} aria-label={label}>
                            {last.status === "ok" ? <CheckCircle2 size={12} aria-hidden="true" /> : <AlertCircle size={12} aria-hidden="true" />}
                            <span className="card-health-time" aria-hidden="true">{shortTime}</span>
                          </span>
                        ); })()}
                      </span>
                    </button>
                    <div className="card-actions" role="group">
                      <div className="card-secondary">
                        <button type="button" className="icon-btn" title={t("Edit")} aria-label={t("Edit")}
                          onClick={(e) => { e.stopPropagation(); e.currentTarget.focus(); onEdit(c); }}>
                          <Pencil size={14} aria-hidden="true" />
                        </button>
                        <button type="button" className="icon-btn" title={t("More")} aria-label={t("More")}
                          aria-haspopup="menu" aria-expanded={menu !== null && "id" in menu && menu.id === c.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            const anchor = e.currentTarget.getBoundingClientRect();
                            setMenu(menu?.anchor === e.currentTarget ? null : { id: c.id, anchor: e.currentTarget, x: anchor.right - 190, y: anchor.bottom + 4 });
                          }}>
                          <MoreHorizontal size={14} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="pick" tabIndex={-1}
                          role="checkbox"
                          aria-checked={picked.has(c.id)}
                          aria-label={tf("Select {name}", { name: c.name })}
                          title={picked.has(c.id) ? t("Deselect") : t("Select")}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePick(c.id);
                          }}
                        >
                          <Check size={12} strokeWidth={3} aria-hidden="true" />
                        </button>
                      </div>
                      <button type="button" className="card-connect" aria-label={tf("Connect to {name}", { name: c.name })} disabled={connecting.includes(c.id)}
                        onClick={(e) => { e.stopPropagation(); connect(c, e.currentTarget); }}>
                        <Plug size={14} aria-hidden="true" />
                        {connecting.includes(c.id) ? t("Connecting…") : t("Connect")}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ))}
          {initialLoad === "loading" ? (
            <div className="loading-grid" role="status" aria-label={t("Loading…")}>
              {Array.from({ length: 10 }, (_, i) => <div key={i} className="loading-grid-row" />)}
            </div>
          ) : typeof initialLoad === "object" ? (
            <div role="alert" className="status bad">{initialLoad.error} <button onClick={() => void reload()}>{t("Retry")}</button></div>
          ) : !conns.length && sel === null ? (
            <ResultEmpty illustrated title={t("No connections yet")} detail={t("Create a database connection or import your saved connections.")}
              action={<div className="row">
                <button className="primary" onClick={e => { e.currentTarget.focus(); onEdit({ newInGroup: "" }); }}>{t("New connection")}</button>
                <button onClick={e => { e.currentTarget.focus(); setDialog({ kind: "import" }); }}>{t("Import connections")}</button>
              </div>} />
          ) : !inGroup.length ? (
            <ResultEmpty title={t("This group is empty.")} action={<button onClick={e => { e.currentTarget.focus(); onEdit({ newInGroup: sel ?? "" }); }}>{t("New connection")}</button>} />
          ) : !shown.length && (
            <ResultEmpty title={t("No connections match.")} action={<button className="link" onClick={() => {
              setQuery("");
              setEnvFilter(null);
              searchRef.current?.focus();
            }}>{t("Clear filters")}</button>} />
          )}
        </div>
      </section>

      {menu && (
        <Menu point={menu} anchor={menu.anchor} label={t("id" in menu ? "More" : "Group actions")} onClose={() => setMenu(null)}>
          {"id" in menu
            ? (() => {
                const c = conns.find((x) => x.id === menu.id);
                if (!c) return null;
                const close = () => setMenu(null);
                return (
                  <>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), connect(c, menu.anchor))}><Plug size={14} />{t("Connect")}</button>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), onEdit(c))}><Pencil size={14} />{t("Edit…")}</button>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), setDialog({ kind: "move", ids: picked.has(c.id) ? pickedIds : [c.id] }))}><FolderInput size={14} />{t("Move to group…")}</button>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), togglePick(c.id))}>
                      {picked.has(c.id) ? <SquareMinus size={14} /> : <SquareCheck size={14} />}
                      {picked.has(c.id) ? t("Deselect") : t("Select")}
                    </button>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), setDialog({ kind: "export", ids: [c.id] }))}><FileUp size={14} />{t("Export…")}</button>
                    <hr />
                    <button role="menuitem" tabIndex={-1} className="danger" onClick={() => (close(), void deleteConnections(picked.has(c.id) ? pickedIds : [c.id]))}>
                      <Trash2 size={14} />{t("Delete")} </button>
                  </>
                );
              })()
            : (() => {
                const g = menu.group;
                const close = () => setMenu(null);
                return (
                  <>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), onEdit({ newInGroup: g }))}><Plus size={14} />{t("New connection here…")}</button>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), setDialog({ kind: "new-group", parent: g }))}><FolderPlus size={14} />{t("New subgroup…")}</button>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), setDialog({ kind: "rename-group", path: g }))}><PenLine size={14} />{t("Rename / move…")}</button>
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), setPicked(new Set(conns.filter((c) => within(c.group, g)).map((c) => c.id))))}><ListChecks size={14} />{t("Select its connections")}</button>
                    <hr />
                    <button role="menuitem" tabIndex={-1} className="danger" onClick={() => (close(), setDialog({ kind: "delete-group", path: g }))}>
                      <Trash2 size={14} />{t("Delete group…")} </button>
                  </>
                );
              })()}
        </Menu>
      )}

      {dialog?.kind === "new-group" && (
        <PromptDialog
          title={t("New group")}
          label={t("Group path")}
          initial={dialog.parent ? dialog.parent + SEP : ""}
          placeholder="Work / Staging"
          hint={<>{t("Use “ / ” to nest, e.g. Acme / AI.")}</>}
          confirm={t("Create")}
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const p = await api.createGroup(v);
            setDialog(null);
            await reload();
            setSel(p);
            toast("ok", tf("Created {name}", { name: p }));
          }}
        />
      )}
      {dialog?.kind === "rename-group" && (
        <PromptDialog
          title={t("Rename or move group")}
          label={t("New path")}
          initial={dialog.path}
          options={groups.filter((g) => !within(g, dialog.path))}
          hint={<>{groupScope(dialog.path)}<br />{t("Subgroups and")} {groupCount(dialog.path)}  {t("connection(s) move along. Put a parent in front to nest it, e.g. Work /")} {leaf(dialog.path)}.</>}
          confirm={t("Rename")}
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const path = v.split("/").map(s => s.trim()).filter(Boolean).join(SEP);
            const n = await relocateGroup(dialog.path, path);
            setDialog(null);
            toast("ok", tfPlural(n, "Renamed to {name} ({count} connection)", "Renamed to {name} ({count} connections)", { name: path, count: n }));
          }}
        />
      )}
      {dialog?.kind === "delete-group" && (
        <PromptDialog
          title={tf("Delete group “{name}”", { name: leaf(dialog.path) })}
          label={tf("Move its {count} connection(s) to", { count: groupCount(dialog.path) })}
          initial={dialog.path.includes(SEP) ? dialog.path.slice(0, dialog.path.lastIndexOf(SEP)) : ""}
          placeholder={t("empty = Ungrouped")}
          options={groups.filter((g) => !within(g, dialog.path))}
          allowEmpty
          hint={<>{groupScope(dialog.path)}<br />{t("Subgroups are removed too. Connections are kept and moved; nothing is deleted from the databases.")}</>}
          confirm={t("Delete group")}
          danger
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const n = await api.deleteGroup(dialog.path, v);
            setDialog(null);
            await reload();
            setSel(v || null);
            toast("ok", tfPlural(n, "Deleted group; moved {count} connection to {group}", "Deleted group; moved {count} connections to {group}", { count: n, group: v || t("Ungrouped") }));
          }}
        />
      )}
      {dialog?.kind === "move" && (
        <PromptDialog
          title={tf("Move {count} connection(s)", { count: dialog.ids.length })}
          label={t("To group")}
          hint={scope(dialog.ids)}
          initial={dialog.ids.length === 1 ? (conns.find((c) => c.id === dialog.ids[0])?.group ?? "") : sel ?? ""}
          placeholder={t("empty = Ungrouped; a new name creates the group")}
          options={groups}
          allowEmpty
          confirm={t("Move")}
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await api.moveConnections(dialog.ids, v);
            setDialog(null);
            setPicked(new Set());
            await reload();
            toast("ok", tf("Moved {count} to {group}", { count: dialog.ids.length, group: v || t("Ungrouped") }));
          }}
        />
      )}
      {dialog?.kind === "ssh-hosts" && <SshHostsDialog conns={conns} onClose={() => setDialog(null)} />}
      {dialog?.kind === "health" && <HealthDialog key={dialog.sequence} connections={dialog.connections} groups={groups} onClose={() => setDialog(null)} onSaved={(c) => {
        toast("ok", tf("Saved {name}", { name: c.name }));
        void reload();
      }} onDelete={async (c) => {
        await api.deleteConnections([c.id]);
        clearHealth([c.id]);
        setPicked((current) => { const next = new Set(current); next.delete(c.id); return next; });
        await reload();
        toast("ok", tf("Deleted {name}", { name: c.name }));
      }} />}
      {dialog?.kind === "import" && <ImportDialog onClose={() => setDialog(null)} onImported={() => { clearAllHealth(); void reload(); }} />}
      {dialog?.kind === "export" && (
        <TransferDialog
          ids={dialog.ids ?? allIds}
          scope={[t(dialog.ids ? "Export connections" : "All connections"), scope(dialog.ids ?? allIds)].join(" · ")}
          onClose={() => setDialog(null)}
          onDone={(msg) => {
            setDialog(null);
            toast("ok", msg);
            void reload();
          }}
        />
      )}
    </div>
  );
}
