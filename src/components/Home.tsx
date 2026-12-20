import { t, tf } from "../i18n";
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
import { ImportDialog, type ImportReport } from "./ImportDialog";
import { SshHostsDialog } from "./SshHostsDialog";
import { HealthDialog } from "./HealthDialog";
import { clearAllHealth, clearHealth, healthSnapshot, latestHealth, subscribeHealth } from "../healthHistory";
import { Activity, AlertCircle, Check, CheckCircle2, Database, FileUp, Folder, FolderInput, FolderPlus, GripVertical, Inbox, ListChecks, MoreHorizontal, PenLine, Pencil, Plug, Plus, SquareCheck, SquareMinus, Trash2, X } from "lucide-react";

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
  action?: MenuAction | null;
  onActionHandled: (action: MenuAction) => void;
  conns: ConnectionConfig[];
  groups: string[];
  reload: () => Promise<void>;
  connecting: string[];
  onConnect: (c: ConnectionConfig) => void;
  onEdit: (c: ConnectionConfig | { newInGroup: string }) => void;
}

export function Home({ conns, groups, reload, connecting, onConnect, onEdit, action, onActionHandled }: Props) {
  const toast = useToast();
  const { groupDragTipDismissed } = useSettings();
  const { ask } = useFeedbackDialog();
  const health = useSyncExternalStore(subscribeHealth, healthSnapshot);
  const [query, setQuery] = useState("");
  const [envFilter, setEnvFilter] = useState<string | null>(null);
  const [sel, setSel] = useState<GroupSel>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Set<string>>(new Set());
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
    if (!action) return;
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
  }, [action, onActionHandled]);

  // Forget a selected group that no longer exists.
  useEffect(() => {
    if (sel && !groups.includes(sel)) setSel(null);
  }, [groups, sel]);

  useEffect(() => {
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
  }, [query]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast("ok", ok);
      await reload();
    } catch (e) {
      toast("error", errText(e));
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

  const sections = useMemo(() => {
    const m = new Map<string, ConnectionConfig[]>();
    for (const c of [...shown].sort((a, b) => (a.group || "￿").localeCompare(b.group || "￿") || a.name.localeCompare(b.name)))
      m.set(c.group || "", [...(m.get(c.group || "") ?? []), c]);
    return [...m.entries()];
  }, [shown]);

  // Tree rows: hide children of collapsed groups.
  const treeRows = groups.filter((g) => !groups.some((p) => p !== g && within(g, p) && collapsed.has(p)));
  const hasChildren = (g: string) => groups.some((x) => x !== g && within(x, g));

  const togglePick = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const deleteConnections = async (ids: string[]) => {
    const names = conns.filter((c) => ids.includes(c.id)).map((c) => c.name);
    const msg = ids.length === 1 ? tf('Delete connection "{name}" and its saved passwords?', { name: names[0] }) : `${tf("Delete {count} connections and their saved passwords?", { count: ids.length })}\n\n${names.join(", ")}`;
    if (!(await ask(msg, { title: t("Delete"), kind: "danger", okLabel: t("Delete") }))) return;
    await run(async () => { await api.deleteConnections(ids); clearHealth(ids); }, ids.length === 1 ? tf("Deleted {name}", { name: names[0] }) : tf("Deleted {count} connections", { count: ids.length }));
    setPicked(new Set());
  };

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

  const moveItem = async (item: DragItem, path: string) => {
    if (item.kind === "group") {
      await relocateGroup(item.path, path);
      toast("ok", tf("Moved group to {path}", { path }));
    } else {
      const moved = await api.moveConnections(item.ids, path);
      await reload();
      setPicked(new Set());
      toast("ok", tf("Moved {count} to {group}", { count: moved, group: path || t("Ungrouped") }));
    }
  };

  const dropProps = (target: GroupSel) => {
    const path = dropPath(dragging, target);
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
        void moveItem(dragging, path).catch(error => toast("error", errText(error)));
      },
    };
  };

  const imported = (r: ImportReport) => {
    setDialog(null);
    clearAllHealth();
    const parts = [tf("{count} new", { count: r.added }), tf("{count} updated", { count: r.updated })];
    if (r.withSecrets) parts.push(tf("{count} with passwords", { count: r.withSecrets }));
    let msg = tf("Imported from {source}: {details}", { source: r.source.split(" · ")[0], details: parts.join(", ") });
    if (r.skipped.length) msg += `. ${tf("Skipped: {details}", { details: r.skipped.join(", ") })}`;
    if (r.passwordsNotImported) msg += `. ${t("Passwords are not readable from that app; enter each once.")}`;
    toast(r.skipped.length ? "info" : "ok", msg);
    void reload();
  };

  const title = sel === null ? t("All connections") : sel === "" ? t("Ungrouped") : sel;
  const pickedIds = [...picked];
  // Keep selection order, including connections hidden by the current filter.
  const previewConnections = pickedIds.slice(0, 3)
    .map(id => conns.find(c => c.id === id))
    .filter(c => c !== undefined);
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
    <div className={`home-view ${dragging ? "drag-active" : ""} ${dragCount > 1 ? "drag-multiple" : ""}`}>
      {/* WebKit needs a rendered element before dragstart takes its snapshot. */}
      {picked.size > 1 && (
        <div ref={dragPreview} className="connection-drag-preview" aria-hidden="true">
          <div className="drag-stack" data-more={picked.size > 2}>
            <div className="drag-stack-heading">{t("Connections")}<b>{picked.size}</b></div>
            {previewConnections.map(c => (
              <div className="drag-stack-item" key={c.id}>
                <DbIcon kind={c.kind} size={18} />
                <span className="drag-stack-name" dir="auto">{c.name}</span>
              </div>
            ))}
            {remaining > 0 && <div className="drag-stack-more">{tf("and {count} more", { count: remaining })}</div>}
          </div>
        </div>
      )}
      <aside className="home-side">
        <div className="search-box">
          <input ref={searchRef} className="search" placeholder={t("Search  ⌘F")} value={query} onChange={(e) => setQuery(e.target.value)} aria-label={t("Search connections")} />
          {query && (
            <button className="clear" onClick={() => setQuery("")} aria-label={t("Clear search")}>
              <X size={12} />
            </button>
          )}
        </div>
        <ul className="tree">
          <li {...dropProps(null)} onClick={() => setSel(null)}>
            <span className="tree-icon"><Database size={14} aria-hidden="true" /></span>
            <span className="tree-name">{t("All connections")}</span>
            <span className="count">{conns.length}</span>
            {dropMark(null)}
          </li>
          <li className="tree-head">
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
              style={{ paddingLeft: 8 + depth(g) * 14 }}
              onClick={() => setSel(g)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ group: g, anchor: e.currentTarget.querySelector("button.more")!, x: e.clientX, y: e.clientY });
              }}
              {...dropProps(g)}
            >
              <button
                className={`caret ${hasChildren(g) ? "" : "none"}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setCollapsed((c) => {
                    const n = new Set(c);
                    if (n.has(g)) n.delete(g);
                    else n.add(g);
                    return n;
                  });
                }}
              >
                {collapsed.has(g) ? "▸" : "▾"}
              </button>
              <span className="tree-icon"><Folder size={14} aria-hidden="true" /></span>
              <span className="tree-name" title={g}>
                {leaf(g)}
              </span>
              <span className="count">{groupCount(g)}</span>
              {dropMark(g)}
              <button
                className="icon-btn more"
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
          <li onClick={() => setSel("")} {...dropProps("")}>
            <span className="caret none" />
            <span className="tree-icon"><Inbox size={14} aria-hidden="true" /></span>
            <span className="tree-name muted">{t("Ungrouped")}</span>
            <span className="count">{ungrouped}</span>
            {dropMark("")}
          </li>
        </ul>
        <span className="drag-announcement" role="status">{dragStatus}</span>
        {groups.length > 0 && !groupDragTipDismissed && (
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
        {shown.length > 0 && <p className="drag-instruction"><GripVertical size={14} aria-hidden="true" />{t("Hover over a connection card, then drag its handle to a group on the left.")}</p>}
        <div className="env-filter">
          <button className={`chip env-all ${envFilter === null ? "on" : ""}`} aria-pressed={envFilter === null} onClick={() => setEnvFilter(null)}>
             {t("All")} {inGroup.length}
          </button>
          {[...ENVS, ""]
            .filter((e) => envCounts.has(e))
            .map((e) => (
              <button key={e || "none"} className={`chip env-chip env-${e || "none"} ${envFilter === e ? "on" : ""}`} aria-pressed={envFilter === e} onClick={() => setEnvFilter(envFilter === e ? null : e)}>
                {e ? t(ENV_LABEL[e]) : t("untagged")} {envCounts.get(e)}
              </button>
            ))}
        </div>

        {picked.size > 0 && (
          <div className="bulk-bar">
            <button className="icon-btn bulk-clear" onClick={() => setPicked(new Set())} title={t("Clear selection (Esc)")} aria-label={t("Clear selection")}>
              <X size={14} />
            </button>
            <b>{picked.size}  {t("selected")}</b>
            {picked.size < shown.length ? (
              <button className="link" onClick={() => setPicked(new Set(shown.map((c) => c.id)))}>
                 {t("Select all")} {shown.length}
              </button>
            ) : (
              <button className="link" onClick={() => setPicked(new Set())}>
                 {t("Select none")} </button>
            )}
            <span className="spacer" />
            <button onClick={e => { e.currentTarget.focus(); openHealth(conns.filter((c) => picked.has(c.id))); }}><Activity size={14} />{tf("Check selected ({count})", { count: picked.size })}</button>
            <button onClick={e => { e.currentTarget.focus(); setDialog({ kind: "move", ids: pickedIds }); }}><FolderInput size={14} />{t("Move to group…")}</button>
            <button onClick={e => { e.currentTarget.focus(); setDialog({ kind: "export", ids: pickedIds }); }}><FileUp size={14} />{t("Export…")}</button>
            <button className="danger" onClick={() => void deleteConnections(pickedIds)}>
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
            if (picked.size && !(e.target as HTMLElement).closest(".card, .section-title")) setPicked(new Set());
          }}
        >
          {sections.map(([group, items]) => (
            <section key={group || "-"} className="conn-group">
              {(sections.length > 1 || group !== sel) && (
                <h3 className="section-title" onClick={() => setSel(group)}>
                  {group || t("Ungrouped")}
                </h3>
              )}
              <div className="card-grid">
                {items.map((c) => (
                  <div
                    key={c.id}
                    className={`card ${c.env === "production" ? "is-prod" : ""} ${picked.has(c.id) ? "picked" : ""} ${picked.size ? "picking" : ""}`}
                    draggable
                    onDragStart={(e) => startDrag(e, { kind: "connections", ids: picked.has(c.id) ? pickedIds : [c.id] })}
                    onDragEnd={endDrag}
                    onClick={() => togglePick(c.id)}
                    onDoubleClick={() => !picked.size && onConnect(c)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ id: c.id, anchor: e.currentTarget.querySelector('button[aria-haspopup="menu"]')!, x: e.clientX, y: e.clientY });
                    }}
                  >
                    <span className="card-icon-slot">
                      <DbIcon kind={c.kind} size={36} />
                      <span className="card-drag-handle" title={t("Drag this connection to a group")} aria-label={t("Drag this connection to a group")} role="img"><GripVertical size={16} aria-hidden="true" /></span>
                    </span>
                    <div className="card-text">
                      <div className="card-title">
                        <b title={c.name}>{c.name}</b>
                        <EnvBadge env={c.env} />
                      </div>
                      <div className="card-sub mono" title={target(c)}>
                        {target(c)}
                      </div>
                      {c.ssh.enabled && (
                        <div className="card-sub mono" title={`SSH ${c.ssh.user}@${c.ssh.host}`}>
                          <span className="ssh-tag">SSH</span>
                          {c.ssh.user ? `${c.ssh.user}@` : ""}
                          {c.ssh.host}
                        </div>
                      )}
                      {(() => { const last = latestHealth(c, health); if (!last) return null; const date = new Date(last.checkedAt); const locale = document.documentElement.lang || undefined; const checked = date.toLocaleString(locale); const shortTime = date.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }); const label = `${t(last.status === "ok" ? "Connected" : "Failed")} · ${tf("Last checked: {time}", { time: checked })}`; return (
                        <div className={`card-health ${last.status}`} role="img" title={label} aria-label={label}>
                          {last.status === "ok" ? <CheckCircle2 size={12} aria-hidden="true" /> : <AlertCircle size={12} aria-hidden="true" />}
                          <span className="card-health-time" aria-hidden="true">{shortTime}</span>
                        </div>
                      ); })()}
                    </div>
                    <div className="card-actions" role="group" onDoubleClick={(e) => {
                      if ((e.target as Element).closest("button")) e.stopPropagation();
                    }}>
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
                          <MoreHorizontal size={15} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="pick"
                          role="checkbox"
                          aria-checked={picked.has(c.id)}
                          aria-label={`Select ${c.name}`}
                          title={picked.has(c.id) ? t("Deselect") : t("Select (⌘-click also works)")}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePick(c.id);
                          }}
                        >
                          <Check size={12} strokeWidth={3} aria-hidden="true" />
                        </button>
                      </div>
                      <button type="button" className="card-connect" disabled={connecting.includes(c.id)}
                        onClick={(e) => { e.stopPropagation(); onConnect(c); }}>
                        <Plug size={13} aria-hidden="true" />
                        {connecting.includes(c.id) ? t("Connecting…") : t("Connect")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
          {!conns.length ? (
            <ResultEmpty illustrated title={t("No connections yet")} detail={t("Create a database connection or import your saved connections.")} />
          ) : !shown.length && (
            <div className="empty">
              {t("No connections match.")}{" "}
              {(query || envFilter !== null) && (
                <button className="link" onClick={() => {
                  setQuery("");
                  setEnvFilter(null);
                }}>
                  {t("Clear filters")}
                </button>
              )}
            </div>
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
                    <button role="menuitem" tabIndex={-1} onClick={() => (close(), onConnect(c))}><Plug size={14} />{t("Connect")}</button>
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
          hint={<>{t("Subgroups and")} {groupCount(dialog.path)}  {t("connection(s) move along. Put a parent in front to nest it, e.g. Work /")} {leaf(dialog.path)}.</>}
          confirm={t("Rename")}
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const path = v.split("/").map(s => s.trim()).filter(Boolean).join(SEP);
            const n = await relocateGroup(dialog.path, path);
            setDialog(null);
            toast("ok", tf("Renamed to {name} ({count} connections)", { name: path, count: n }));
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
          hint={t("Subgroups are removed too. Connections are kept and moved; nothing is deleted from the databases.")}
          confirm={t("Delete group")}
          danger
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const n = await api.deleteGroup(dialog.path, v);
            setDialog(null);
            await reload();
            setSel(v || null);
            toast("ok", tf("Deleted group; moved {count} connections to {group}", { count: n, group: v || t("Ungrouped") }));
          }}
        />
      )}
      {dialog?.kind === "move" && (
        <PromptDialog
          title={tf("Move {count} connection(s)", { count: dialog.ids.length })}
          label={t("To group")}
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
      {dialog?.kind === "import" && <ImportDialog onClose={() => setDialog(null)} onDone={imported} />}
      {dialog?.kind === "export" && (
        <TransferDialog
          mode={{ kind: "export", ids: dialog.ids }}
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
