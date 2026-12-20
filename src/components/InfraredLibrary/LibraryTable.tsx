import { useCallback, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { confirm } from "@tauri-apps/plugin-dialog";
import {
  ArrowUp,
  ArrowDown,
  Copy,
  Pencil,
  Trash2,
  Check,
  X,
} from "lucide-react";
import { useFlipperStore } from "../../store/useFlipperStore";
import { useExportDrag } from "../../hooks/useExportDrag";
import { relativeDir, parentDir, nextDuplicateName } from "../../lib/path";
import { formatMtime } from "../../lib/format";
import { storageRead, storageRename, storageWrite, storageDelete } from "../../lib/tauri";
import { saveInfraredCache } from "../../lib/infraredCache";
import { ContextMenu, type MenuItem } from "../ui/ContextMenu";
import type { IrEntry } from "../../types/infrared";

const ROW_HEIGHT = 46;
const IR_ROOT = "/ext/infrared";

type SortKey = "name" | "signals" | "protocols" | "mtime";
type SortDir = "asc" | "desc";

interface Props {
  entries: IrEntry[];
}

export function LibraryTable({ entries }: Props) {
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [contextMenu, setContextMenu] = useState<
    { x: number; y: number; items: MenuItem[] } | null
  >(null);

  const sorted = useMemo(
    () => sortEntries(entries, sortKey, sortDir),
    [entries, sortKey, sortDir],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: sorted.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  const openMenu = useCallback((e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  }, []);

  const onHeaderClick = (key: SortKey) => {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  if (sorted.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-dim">
        No .ir files found.
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <HeaderRow
        sortKey={sortKey}
        sortDir={sortDir}
        onHeaderClick={onHeaderClick}
      />
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            position: "relative",
          }}
        >
          {virtualizer.getVirtualItems().map((vi) => {
            const entry = sorted[vi.index];
            return (
              <div
                key={entry.path}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  height: `${vi.size}px`,
                  transform: `translateY(${vi.start}px)`,
                }}
              >
                <Row entry={entry} allEntries={entries} onContextMenu={openMenu} />
              </div>
            );
          })}
        </div>
      </div>
      {contextMenu && (
        <ContextMenu {...contextMenu} onClose={() => setContextMenu(null)} />
      )}
    </div>
  );
}

const GRID_COLS = "grid-cols-[1fr_80px_200px_100px_130px]";

function HeaderRow({
  sortKey,
  sortDir,
  onHeaderClick,
}: {
  sortKey: SortKey;
  sortDir: SortDir;
  onHeaderClick: (k: SortKey) => void;
}) {
  return (
    <div
      className={`grid ${GRID_COLS} gap-2 px-3 py-1.5 text-[10px] uppercase tracking-wide text-muted border-b border-border-subtle bg-panel/60 sticky top-0 z-10`}
    >
      <HeaderCell label="Remote / Folder" col="name" sortKey={sortKey} sortDir={sortDir} onClick={onHeaderClick} />
      <HeaderCell label="Signals" col="signals" sortKey={sortKey} sortDir={sortDir} onClick={onHeaderClick} align="right" />
      <HeaderCell label="Protocols" col="protocols" sortKey={sortKey} sortDir={sortDir} onClick={onHeaderClick} />
      <HeaderCell label="Modified" col="mtime" sortKey={sortKey} sortDir={sortDir} onClick={onHeaderClick} align="right" />
      <span className="text-right">Actions</span>
    </div>
  );
}

function HeaderCell({
  label,
  col,
  sortKey,
  sortDir,
  onClick,
  align,
}: {
  label: string;
  col: SortKey;
  sortKey: SortKey;
  sortDir: SortDir;
  onClick: (k: SortKey) => void;
  align?: "right";
}) {
  const active = col === sortKey;
  return (
    <button
      onClick={() => onClick(col)}
      className={`flex items-center gap-1 hover:text-primary transition-colors ${
        align === "right" ? "justify-end" : ""
      } ${active ? "text-secondary" : ""}`}
    >
      <span>{label}</span>
      {active && (sortDir === "asc" ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
    </button>
  );
}

function Row({
  entry,
  allEntries,
  onContextMenu,
}: {
  entry: IrEntry;
  allEntries: IrEntry[];
  onContextMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}) {
  const setError = useFlipperStore((s) => s.setIrError);
  const setEntries = useFlipperStore((s) => s.setIrEntries);
  const isCurrent = useFlipperStore((s) => s.isCurrentSession);
  const deviceUid = useFlipperStore((s) => s.deviceInfo?.hardware_uid ?? null);

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [busy, setBusy] = useState<"rename" | "dup" | "delete" | null>(null);

  const relDir = relativeDir(entry.path, IR_ROOT);
  const protocolsLabel = summarizeProtocols(entry);
  const hasRaw = entry.signals.some((s) => s.kind === "raw");
  const handleDragStart = useExportDrag(entry.path, entry.name);

  const persistList = async (next: IrEntry[]) => {
    setEntries(next);
    if (deviceUid) await saveInfraredCache(deviceUid, next).catch(() => {});
  };

  const startRename = () => {
    setRenameValue(entry.name);
    setRenaming(true);
  };

  const cancelRename = () => {
    setRenaming(false);
    setRenameValue("");
  };

  const commitRename = async () => {
    const newName = renameValue.trim();
    if (!newName || newName === entry.name) {
      cancelRename();
      return;
    }
    if (!newName.toLowerCase().endsWith(".ir")) {
      setError("Filename must end with .ir");
      return;
    }
    const parent = parentDir(entry.path);
    const newPath = `${parent}/${newName}`;
    if (allEntries.some((e) => e.path === newPath)) {
      setError(`A file named "${newName}" already exists here.`);
      return;
    }
    setBusy("rename");
    try {
      await storageRename(entry.path, newPath);
      const next = allEntries.map((e) =>
        e.path === entry.path ? { ...e, path: newPath, name: newName } : e,
      );
      await persistList(next);
      setRenaming(false);
    } catch (e) {
      setError(`Rename failed: ${(e as Error).message || String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const onDuplicate = async () => {
    setBusy("dup");
    try {
      const parent = parentDir(entry.path);
      const existingNames = new Set(
        allEntries.filter((e) => parentDir(e.path) === parent).map((e) => e.name),
      );
      const newName = nextDuplicateName(entry.name, existingNames);
      const newPath = `${parent}/${newName}`;
      const b64 = await storageRead(entry.path);
      if (!isCurrent()) return;
      await storageWrite(newPath, b64);
      const duplicate: IrEntry = {
        ...entry,
        path: newPath,
        name: newName,
        signals: entry.signals.map((s) => ({ ...s })),
        mtime: null,
      };
      await persistList([...allEntries, duplicate]);
    } catch (e) {
      setError(`Duplicate failed: ${(e as Error).message || String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const onDelete = async () => {
    const ok = await confirm(`Delete ${entry.name}?\n\nThis can't be undone.`, {
      title: "Delete .ir file",
      kind: "warning",
      okLabel: "Delete",
      cancelLabel: "Cancel",
    });
    if (!ok || !isCurrent()) return;
    setBusy("delete");
    try {
      await storageDelete(entry.path, false);
      await persistList(allEntries.filter((e) => e.path !== entry.path));
    } catch (e) {
      setError(`Delete failed: ${(e as Error).message || String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (renaming) return;
    onContextMenu(e, [
      { label: "Rename", icon: <Pencil size={12} />, onClick: startRename },
      { label: "Duplicate", icon: <Copy size={12} />, onClick: onDuplicate },
      { type: "separator" },
      {
        label: "Delete",
        icon: <Trash2 size={12} />,
        onClick: onDelete,
        danger: true,
      },
    ]);
  };

  return (
    <div
      className={`grid ${GRID_COLS} gap-2 px-3 h-full items-center text-xs border-b border-border-subtle/50 hover:bg-surface/40 transition-colors`}
      draggable={!renaming}
      onDragStart={handleDragStart}
      onContextMenu={handleContextMenu}
    >
      <div className="flex flex-col min-w-0">
        {renaming ? (
          <div className="flex items-center gap-1">
            <input
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename();
                if (e.key === "Escape") cancelRename();
              }}
              disabled={busy === "rename"}
              className="flex-1 min-w-0 bg-surface border border-accent/60 rounded px-1.5 py-0.5 text-xs text-primary outline-none"
            />
            <button
              onClick={commitRename}
              disabled={busy === "rename"}
              aria-label="Confirm rename"
              className="p-0.5 text-success hover:text-success/80"
              title="Save (Enter)"
            >
              <Check size={12} />
            </button>
            <button
              onClick={cancelRename}
              disabled={busy === "rename"}
              aria-label="Cancel rename"
              className="p-0.5 text-muted hover:text-primary"
              title="Cancel (Esc)"
            >
              <X size={12} />
            </button>
          </div>
        ) : (
          <span className="truncate text-primary" title={entry.path}>
            {entry.name}
          </span>
        )}
        <span
          className="truncate text-[10px] text-dim"
          title={relDir ? `${IR_ROOT}/${relDir}` : IR_ROOT}
        >
          {relDir || "/"}
        </span>
      </div>
      <span className="text-right text-secondary tabular-nums">
        {entry.signals.length}
        {hasRaw && <span className="ml-1 text-[10px] text-dim">raw</span>}
      </span>
      <span className="text-secondary truncate" title={protocolsLabel}>
        {protocolsLabel}
      </span>
      <span
        className="text-right text-dim tabular-nums text-[11px]"
        title={entry.mtime ? new Date(entry.mtime * 1000).toLocaleString() : ""}
      >
        {formatMtime(entry.mtime)}
      </span>
      <div className="flex items-center justify-end gap-0.5">
        <button
          onClick={startRename}
          disabled={busy !== null || renaming}
          title="Rename"
          aria-label="Rename"
          className="p-1 text-muted hover:text-primary rounded transition-colors disabled:opacity-30"
        >
          <Pencil size={13} />
        </button>
        <button
          onClick={onDuplicate}
          disabled={busy !== null || renaming}
          title="Duplicate"
          aria-label="Duplicate"
          className="p-1 text-muted hover:text-primary rounded transition-colors disabled:opacity-30"
        >
          <Copy size={13} />
        </button>
        <button
          onClick={onDelete}
          disabled={busy !== null || renaming}
          title="Delete"
          aria-label="Delete"
          className="p-1 text-muted hover:text-danger rounded transition-colors disabled:opacity-30"
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

function summarizeProtocols(entry: IrEntry): string {
  const protocols = new Set<string>();
  let rawCount = 0;
  for (const s of entry.signals) {
    if (s.protocol) protocols.add(s.protocol);
    else if (s.kind === "raw") rawCount += 1;
  }
  const parts: string[] = [];
  if (protocols.size > 0) parts.push(Array.from(protocols).sort().join(", "));
  if (rawCount > 0) parts.push(`${rawCount} raw`);
  return parts.join(" · ") || "—";
}




function sortEntries(
  entries: IrEntry[],
  key: SortKey,
  dir: SortDir,
): IrEntry[] {
  const out = [...entries];
  out.sort((a, b) => {
    if (key === "mtime") {
      if (a.mtime == null && b.mtime == null) return 0;
      if (a.mtime == null) return 1;
      if (b.mtime == null) return -1;
      const c = a.mtime - b.mtime;
      return dir === "asc" ? c : -c;
    }
    let cmp = 0;
    switch (key) {
      case "name":
        cmp = a.name.localeCompare(b.name);
        break;
      case "signals":
        cmp = a.signals.length - b.signals.length;
        break;
      case "protocols":
        cmp = summarizeProtocols(a).localeCompare(summarizeProtocols(b));
        break;
    }
    return dir === "asc" ? cmp : -cmp;
  });
  return out;
}
