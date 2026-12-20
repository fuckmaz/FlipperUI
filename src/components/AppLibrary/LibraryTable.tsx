import { useCallback, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { confirm, save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  Pencil,
  Play,
  Trash2,
  X,
} from "lucide-react";
import { useFlipperStore } from "../../store/useFlipperStore";
import {
  appsReadIcon,
  appStart,
  storageDelete,
  storageRead,
  storageRename,
} from "../../lib/tauri";
import { useVisibleIcons } from "./useVisibleIcons";
import { automaticIconLimit, matchesIcon } from "../../lib/iconQueue";
import { saveAppIcons, saveAppsCache } from "../../lib/appsCache";
import { useExportDrag } from "../../hooks/useExportDrag";
import { relativeDir, parentDir } from "../../lib/path";
import { formatMtime } from "../../lib/format";
import { base64ToUint8Array } from "../../lib/encoding";
import { FapIcon } from "./FapIcon";
import { ContextMenu, type MenuItem } from "../ui/ContextMenu";
import type { AppEntry } from "../../types/apps";

const ROW_HEIGHT = 46;

type SortKey = "name" | "category" | "size" | "mtime";
type SortDir = "asc" | "desc";

interface Props {
  iconsReady: boolean;
  entries: AppEntry[];
  allEntries: AppEntry[];
}

export function LibraryTable({ entries, allEntries, iconsReady }: Props) {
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

  const virtualRows = virtualizer.getVirtualItems();
  useVisibleIcons(sorted, virtualizer.range?.startIndex ?? -1, virtualizer.range?.endIndex ?? -1, iconsReady);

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
        No apps match the current filter.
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
          {virtualRows.map((vi) => {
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
                <Row entry={entry} allEntries={allEntries} onContextMenu={openMenu} />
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

const GRID_COLS = "grid-cols-[32px_1fr_140px_80px_100px_160px]";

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
      <span aria-hidden />
      <HeaderCell
        label="App / Path"
        col="name"
        sortKey={sortKey}
        sortDir={sortDir}
        onClick={onHeaderClick}
      />
      <HeaderCell
        label="Category"
        col="category"
        sortKey={sortKey}
        sortDir={sortDir}
        onClick={onHeaderClick}
      />
      <HeaderCell
        label="Size"
        col="size"
        sortKey={sortKey}
        sortDir={sortDir}
        onClick={onHeaderClick}
        align="right"
      />
      <HeaderCell
        label="Modified"
        col="mtime"
        sortKey={sortKey}
        sortDir={sortDir}
        onClick={onHeaderClick}
        align="right"
      />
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
      {active &&
        (sortDir === "asc" ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
    </button>
  );
}

function Row({
  entry,
  allEntries,
  onContextMenu,
}: {
  entry: AppEntry;
  allEntries: AppEntry[];
  onContextMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}) {
  const setError = useFlipperStore((s) => s.setAppsError);
  const setEntries = useFlipperStore((s) => s.setAppEntries);
  const launchingPath = useFlipperStore((s) => s.appsLaunchingPath);
  const setLaunchingPath = useFlipperStore((s) => s.setAppsLaunchingPath);
  const isCurrent = useFlipperStore((s) => s.isCurrentSession);
  const deviceUid = useFlipperStore((s) => s.deviceInfo?.hardware_uid ?? null);
  const ble = useFlipperStore((s) => s.connectionKind === "ble");
  const cached = useFlipperStore((s) => s.appIcons[entry.path]);
  const icon = matchesIcon(entry, cached) ? cached : undefined;
  const [loadingIcon, setLoadingIcon] = useState(false);
  const loadLargeIcon = async () => {
    if (!deviceUid || loadingIcon) return;
    setLoadingIcon(true);
    try {
      const bytes = await appsReadIcon(entry.path, entry.size);
      if (!isCurrent()) return;
      const next = { icon: bytes, mtime: entry.mtime, size: entry.size, md5: entry.md5 };
      useFlipperStore.getState().setAppIcon(entry.path, next);
      await saveAppIcons(deviceUid, { [entry.path]: next });
    } catch {
      setError("Could not load or save this icon. Try again after rescanning.");
    } finally {
      setLoadingIcon(false);
    }
  };

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [busy, setBusy] = useState<"rename" | "download" | "delete" | null>(
    null,
  );

  const relDir = relativeDir(entry.path, entry.root);
  const launching = launchingPath === entry.path;
  const anyLaunching = launchingPath !== null;
  const handleDragStart = useExportDrag(entry.path, `${entry.name}.fap`);

  const persistList = async (next: AppEntry[]) => {
    setEntries(next);
    if (deviceUid) await saveAppsCache(deviceUid, next).catch(() => {});
  };

  const onLaunch = async () => {
    if (anyLaunching) return;
    setLaunchingPath(entry.path);
    try {
      await appStart(entry.path, "");
    } catch (e) {
      setError(`Launch failed: ${(e as Error).message || String(e)}`);
    } finally {
      setLaunchingPath(null);
    }
  };

  const onDownload = async () => {
    setBusy("download");
    try {
      const savePath = await save({
        defaultPath: `${entry.name}.fap`,
        filters: [{ name: "Flipper app", extensions: ["fap"] }],
      });
      if (!savePath || !isCurrent()) return;
      const b64 = await storageRead(entry.path);
      await writeFile(savePath, base64ToUint8Array(b64));
    } catch (e) {
      setError(`Download failed: ${(e as Error).message || String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const startRename = () => {
    setRenameValue(`${entry.name}.fap`);
    setRenaming(true);
  };

  const cancelRename = () => {
    setRenaming(false);
    setRenameValue("");
  };

  const commitRename = async () => {
    const newName = renameValue.trim();
    if (!newName) {
      cancelRename();
      return;
    }
    if (!newName.toLowerCase().endsWith(".fap")) {
      setError("Filename must end with .fap");
      return;
    }
    const parent = parentDir(entry.path);
    const newPath = `${parent}/${newName}`;
    if (newPath === entry.path) {
      cancelRename();
      return;
    }
    if (allEntries.some((e) => e.path === newPath)) {
      setError(`A file named "${newName}" already exists here.`);
      return;
    }
    setBusy("rename");
    try {
      await storageRename(entry.path, newPath);
      const newBase = newName.replace(/\.fap$/i, "");
      const next = allEntries.map((e) =>
        e.path === entry.path
          ? { ...e, path: newPath, name: newBase }
          : e,
      );
      await persistList(next);
      setRenaming(false);
    } catch (e) {
      setError(`Rename failed: ${(e as Error).message || String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const onDelete = async () => {
    const ok = await confirm(
      `Delete ${entry.name}.fap?\n\nThis uninstalls the app from the device and can't be undone.`,
      {
        title: "Delete app",
        kind: "warning",
        okLabel: "Delete",
        cancelLabel: "Cancel",
      },
    );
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

  const rowDisabled = busy !== null || renaming;

  const handleContextMenu = (e: React.MouseEvent) => {
    if (renaming) return;
    onContextMenu(e, [
      {
        label: launching ? "Launching…" : "Launch",
        icon: <Play size={12} />,
        onClick: onLaunch,
      },
      { label: "Download", icon: <Download size={12} />, onClick: onDownload },
      { label: "Rename", icon: <Pencil size={12} />, onClick: startRename },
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
      {!icon && deviceUid && entry.size > automaticIconLimit(ble) ? (
        <button type="button" disabled={loadingIcon} onClick={loadLargeIcon}
          title="Load icon by reading this large app" aria-label={`Load icon for ${entry.name}`}
          className="text-secondary hover:text-accent disabled:opacity-40">
          {loadingIcon ? "…" : <FapIcon bytes={null} size={20} />}
        </button>
      ) : <FapIcon bytes={icon?.icon} size={20} />}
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
          title={entry.path}
        >
          {entry.root}
          {relDir && `/${relDir}`}
        </span>
      </div>
      <span className="text-secondary truncate" title={entry.category ?? ""}>
        {entry.category ?? "—"}
      </span>
      <span className="text-right text-secondary tabular-nums">
        {formatSize(entry.size)}
      </span>
      <span
        className="text-right text-dim tabular-nums text-[11px]"
        title={entry.mtime ? new Date(entry.mtime * 1000).toLocaleString() : ""}
      >
        {formatMtime(entry.mtime)}
      </span>
      <div className="flex items-center justify-end gap-0.5">
        <button
          onClick={onLaunch}
          disabled={rowDisabled || anyLaunching}
          title={launching ? "Launching…" : "Launch on device"}
          aria-label="Launch"
          className="p-1 text-muted hover:text-accent rounded transition-colors disabled:opacity-30"
        >
          <Play
            size={13}
            className={launching ? "animate-pulse text-accent" : ""}
          />
        </button>
        <button
          onClick={onDownload}
          disabled={rowDisabled}
          title="Download .fap"
          aria-label="Download"
          className="p-1 text-muted hover:text-primary rounded transition-colors disabled:opacity-30"
        >
          <Download size={13} />
        </button>
        <button
          onClick={startRename}
          disabled={rowDisabled}
          title="Rename"
          aria-label="Rename"
          className="p-1 text-muted hover:text-primary rounded transition-colors disabled:opacity-30"
        >
          <Pencil size={13} />
        </button>
        <button
          onClick={onDelete}
          disabled={rowDisabled}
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

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}



function sortEntries(
  entries: AppEntry[],
  key: SortKey,
  dir: SortDir,
): AppEntry[] {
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
      case "category":
        cmp = (a.category ?? "").localeCompare(b.category ?? "");
        break;
      case "size":
        cmp = a.size - b.size;
        break;
    }
    return dir === "asc" ? cmp : -cmp;
  });
  return out;
}
