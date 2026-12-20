import { useEffect, useRef, useState } from "react";
import { ArchiveRestore, FolderOpen, X } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { join } from "@tauri-apps/api/path";
import { commandErrorMessage, isCommandCancelled } from "../../lib/commandError";
import {
  backupCreate, backupRestoreApply, backupRestorePreview,
  cancelBackup, cancelRestoreApply, cancelRestorePreview,
  type RecoveryProgress, type RestorePreview, type RestoreReport,
} from "../../lib/tauri";
import type { DeviceInfo } from "../../types/flipper";

const cancel = { backup: cancelBackup, preview: cancelRestorePreview, restore: cancelRestoreApply };
type Task = keyof typeof cancel;
const stages = {
  scan: "Scanning storage", backup: "Backing up files", verify: "Checking backup",
  preview: "Checking device", restore: "Restoring entries", done: "Finishing",
};
const actions = {
  create_directory: "Create folder", keep_directory: "Keep folder", create_file: "Create file",
  skip_identical: "Identical", overwrite_file: "Replace file", type_conflict: "Blocked",
};
const outcomes = {
  created: "Created", replaced: "Replaced", unchanged: "Unchanged",
  cancelled: "Cancelled", failed: "Failed", not_run: "Not run",
};
const button = "inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed";
const secondary = button + " border border-flipper hover:bg-surface";
const primary = button + " bg-accent text-black hover:bg-accent-hover";
const pageSize = 50;

interface Props {
  device: DeviceInfo | null;
  onClose: () => void;
}

export default function RecoveryModal({ device, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const initialDevice = useRef(device);
  const connected = !!device && device === initialDevice.current;
  const [mode, setMode] = useState<"backup" | "restore">("backup");
  const [external, setExternal] = useState(true);
  const [internal, setInternal] = useState(false);
  const [path, setPath] = useState("");
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [page, setPage] = useState(0);
  const [replace, setReplace] = useState(false);
  const [report, setReport] = useState<RestoreReport | null>(null);
  const [progress, setProgress] = useState<RecoveryProgress | null>(null);
  const [task, setTask] = useState<Task | null>(null);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [choosing, setChoosing] = useState(false);
  const busy = !!task || choosing;
  const roots = [...(external ? ["/ext"] : []), ...(internal ? ["/int"] : [])];

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  function reset() {
    setPath("");
    setPreview(null);
    setReport(null);
    setReplace(false);
    setError("");
    setMessage("");
    setPage(0);
  }

  async function run(kind: Task, folder: string) {
    setTask(kind);
    setStopping(false);
    setError("");
    setProgress(null);
    try {
      if (kind === "backup") {
        const summary = await backupCreate(folder, roots, setProgress);
        setMessage(`Saved ${summary.fileCount} files to ${summary.destinationPath}`);
      } else if (kind === "preview") {
        setPath(folder);
        setPreview(await backupRestorePreview(folder, setProgress));
      } else if (preview) {
        const result = await backupRestoreApply(folder, {
          previewId: preview.previewId, confirmed: true, allowOverwrites: replace,
        }, setProgress);
        setReport(result);
        if (result.error) {
          setError(result.error + " Completed changes remain on the device.");
          const index = result.outcomes.findIndex((o) => o === "failed" || o === "cancelled");
          setPage(Math.max(0, Math.floor(index / pageSize)));
        } else {
          setMessage("Restore complete.");
        }
      }
    } catch (e) {
      setPreview(null);
      setError(isCommandCancelled(e) ? "Operation cancelled." : commandErrorMessage(e));
    } finally {
      setTask(null);
      setProgress(null);
    }
  }

  async function choose() {
    setChoosing(true);
    try {
      const folder = await open({
        directory: true, multiple: false,
        title: mode === "backup" ? "Choose where to save the backup" : "Open a FlipperUI backup folder",
      });
      if (!folder) return;
      reset();
      if (mode === "backup") {
        const stamp = new Date().toISOString().replace(/:/g, "-");
        await run("backup", await join(folder, "FlipperUI-" + stamp));
      } else {
        await run("preview", folder);
      }
    } catch (e) {
      setError(commandErrorMessage(e));
    } finally {
      setChoosing(false);
    }
  }

  async function stop() {
    if (!task) return;
    setStopping(true);
    try {
      await cancel[task]();
    } catch (e) {
      setError(commandErrorMessage(e));
      setStopping(false);
    }
  }

  const blocked = preview ? preview.conflictCount - preview.overwriteCount : 0;
  const changes = preview ? preview.createCount + preview.overwriteCount : 0;
  const start = page * pageSize;
  const name = initialDevice.current?.hardware_name ?? "Flipper Zero";
  return (
    <dialog
      ref={dialog} aria-labelledby="recovery-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      onKeyDown={(event) => event.stopPropagation()}
      className="m-auto w-[540px] max-w-[94vw] max-h-[90vh] overflow-y-auto rounded-xl border border-flipper bg-panel text-primary text-xs shadow-2xl backdrop:bg-black/65"
    >
      <header className="flex items-center gap-2 border-b border-flipper px-5 py-3">
        <ArchiveRestore className="text-accent" size={16} />
        <h2 id="recovery-title" className="font-semibold text-sm">Backup &amp; restore</h2>
        <span className="text-secondary truncate">{name}</span>
        <button aria-label="Close" disabled={busy} onClick={onClose} className="ml-auto p-1 text-secondary hover:text-primary disabled:opacity-30"><X size={16} /></button>
      </header>
      <div className="p-5 space-y-4">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-app/60 p-1">
          {(["backup", "restore"] as const).map((value) => (
            <button key={value} aria-pressed={mode === value} disabled={busy}
              className="rounded-md py-1.5 text-secondary aria-pressed:bg-surface aria-pressed:text-primary"
              onClick={() => { if (mode !== value) { reset(); setMode(value); } }}>
              {value === "backup" ? "Back up" : "Restore"}
            </button>
          ))}
        </div>
        {!connected && <p role="alert" className="text-warning">Connection changed. Reopen this window on the connected device.</p>}
        {mode === "backup" ? (
          <>
            <fieldset disabled={busy} className="flex gap-5">
              <legend className="mb-3 text-secondary">Choose what to copy into a new, dated folder.</legend>
              <label className="flex gap-2"><input type="checkbox" className="accent-accent" checked={external} onChange={(e) => setExternal(e.target.checked)} />SD card (/ext)</label>
              <label className="flex gap-2"><input type="checkbox" className="accent-accent" checked={internal} onChange={(e) => setInternal(e.target.checked)} />Internal storage (/int)</label>
            </fieldset>
            <p className="text-secondary">Backups can contain private data. Choose a secure location.</p>
          </>
        ) : (
          <p className="text-secondary break-all">{path || "Choose a trusted backup folder containing manifest.json. Previewing checks the files and leaves your device unchanged."}</p>
        )}
        {!task && (
          <button className={preview ? secondary : primary} disabled={busy || !connected || (mode === "backup" && !roots.length)} onClick={() => void choose()}>
            <FolderOpen size={14} />{mode === "backup" ? "Choose location & back up" : "Open backup & preview"}
          </button>
        )}
        {task && (
          <div className="flex gap-3 items-center">
            <div className="flex-1 space-y-2" role="status">
              <span>{stopping ? "Stopping safely…" : progress ? stages[progress.stage] : "Preparing…"}</span>
              {progress && <span className="float-right tabular-nums">{progress.percent}%</span>}
              <progress aria-label="Operation progress" className="block h-1 w-full accent-accent" value={progress?.total ? progress.percent : undefined} max={100} />
            </div>
            <button className={secondary} disabled={stopping} onClick={() => void stop()}>Cancel</button>
          </div>
        )}
        {message && <p className="break-all text-success select-text" role="status">{message}</p>}
        {error && <p role="alert" className="text-danger break-words select-text">{error}</p>}
        {preview && !task && (
          <>
            {!report && <p>{preview.createCount} to create · {preview.overwriteCount} to replace · {preview.skipCount} unchanged · {blocked} blocked</p>}
            <div className="max-h-44 overflow-y-auto rounded-md border border-flipper" key={page}>
              {preview.actions.slice(start, start + pageSize).map((entry, i) => {
                const outcome = report?.outcomes[start + i];
                return <div key={entry.devicePath} className="flex items-start gap-3 px-3 py-2 even:bg-surface/60">
                  <code className="flex-1 break-all select-text">{entry.devicePath}</code>
                  <span title={outcome ? undefined : entry.reason} className={outcome === "failed" || (!outcome && entry.conflict) ? "text-warning" : "text-secondary"}>
                    {outcome ? outcomes[outcome] : actions[entry.action]}
                  </span>
                </div>;
              })}
            </div>
            {preview.actions.length > pageSize && (
              <div className="flex items-center justify-between">
                <button className={secondary} disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
                <span>Page {page + 1} of {Math.ceil(preview.actions.length / pageSize)}</span>
                <button className={secondary} disabled={start + pageSize >= preview.actions.length} onClick={() => setPage(page + 1)}>Next</button>
              </div>
            )}
            {!report && (blocked > 0 ? <p className="text-warning">Check storage availability and resolve file or folder conflicts, then preview again.</p> :
              changes === 0 ? <p className="text-success">Everything already matches.</p> : (
                <>
                  {preview.overwriteCount > 0 && <label className="flex gap-2 text-warning">
                    <input type="checkbox" className="accent-accent" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                    Allow replacement of {preview.overwriteCount} existing {preview.overwriteCount === 1 ? "file" : "files"}
                  </label>}
                  <p className="text-secondary">Keep {name} connected. Stopping leaves completed changes in place.</p>
                  <button className={primary} disabled={!connected || choosing || (preview.overwriteCount > 0 && !replace)} onClick={() => void run("restore", path)}>Confirm restore to {name}</button>
                </>
              )
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
