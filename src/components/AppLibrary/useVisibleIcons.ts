import { useEffect, useRef } from "react";
import { appsReadIcon } from "../../lib/tauri";
import { saveAppIcons } from "../../lib/appsCache";
import { automaticIconLimit, iconBatch, iconWindow, matchesIcon } from "../../lib/iconQueue";
import { useFlipperStore } from "../../store/useFlipperStore";
import type { AppEntry } from "../../types/apps";

export function useVisibleIcons(rows: AppEntry[], start: number, end: number, ready: boolean) {
  const uid = useFlipperStore((s) => s.deviceInfo?.hardware_uid);
  const ble = useFlipperStore((s) => s.connectionKind === "ble");
  const isCurrent = useFlipperStore((s) => s.isCurrentSession);
  const active = useRef<Promise<void> | null>(null);
  const batch = useRef<ReturnType<typeof iconBatch> | null>(null);

  useEffect(() => {
    if (!uid) return;
    const state = useFlipperStore.getState();
    const writes = iconBatch(
      (patch) => saveAppIcons(uid, patch),
      () => state.setAppsError("Could not save icons. Missing icons will reload next time."),
    );
    batch.current = writes;
    return () => {
      batch.current = null;
      void writes.flush();
    };
  }, [uid, isCurrent]);

  useEffect(() => {
    const writes = batch.current;
    if (!writes || !ready || start < 0) return;
    let cancelled = false;
    let timer: number | undefined;
    const pending = iconWindow(rows, start, end, ble);
    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      if (!cancelled) timer = window.setTimeout(run, ms);
    };
    const run = async () => {
      while (active.current && !cancelled) await active.current;
      if (cancelled || !isCurrent() || document.hidden) return;
      const state = useFlipperStore.getState();
      if (state.appsScanning || state.appsLaunchingPath || state.transferProgress !== null) {
        schedule(400);
        return;
      }
      const file = pending.find(
        (entry) =>
          entry.size <= automaticIconLimit(ble) && !matchesIcon(entry, state.appIcons[entry.path]),
      );
      if (!file) {
        await writes.flush();
        return;
      }
      pending.splice(pending.indexOf(file), 1);
      // A stream already sent to the device must drain before the next RPC.
      // Only one can be outstanding, even during rapid scroll or re-sorting.
      active.current = (async () => {
        try {
          const icon = await appsReadIcon(file.path, file.size);
          if (
            batch.current !== writes ||
            !isCurrent() ||
            !useFlipperStore.getState().appEntries.includes(file)
          )
            return;
          const entry = { icon, mtime: file.mtime, size: file.size, md5: file.md5 };
          state.setAppIcon(file.path, entry);
          await writes.add(file.path, entry);
        } catch {
          // A transient read failure is not a negative cache entry.
        }
      })();
      await active.current;
      active.current = null;
      schedule(ble ? 300 : 16);
    };
    const wake = () => schedule(ble ? 600 : 90);
    wake();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pointerdown", wake);
    window.addEventListener("keydown", wake);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [rows, start, end, ble, ready, isCurrent]);
}
