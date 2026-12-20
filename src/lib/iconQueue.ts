import type { AppEntry, AppIconEntry } from "../types/apps";

export function matchesIcon(file: AppEntry, cached?: AppIconEntry) {
  return (
    !!cached &&
    cached.mtime === file.mtime &&
    cached.size === file.size &&
    (cached.md5 ?? null) === (file.md5 ?? null)
  );
}

export function iconWindow(rows: AppEntry[], start: number, end: number, ble: boolean) {
  return rows.slice(start, end + 1 + (ble ? 0 : 3));
}

// Keep foreground RPCs ahead of speculative whole-file reads. Larger apps
// can still request an icon explicitly from the row.
export function automaticIconLimit(ble: boolean) {
  return (ble ? 64 : 256) * 1024;
}

type Icons = Record<string, AppIconEntry>;

export function iconBatch(save: (patch: Icons) => Promise<void>, onError: () => void) {
  let pending: Icons = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing = Promise.resolve();
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!Object.keys(pending).length) return writing;
    const patch = pending;
    pending = {};
    writing = writing.then(() => save(patch)).catch(onError);
    return writing;
  }
  return {
    add(path: string, entry: AppIconEntry) {
      pending[path] = entry;
      if (Object.keys(pending).length >= 20) return flush();
      timer ??= setTimeout(flush, 1500);
    },
    flush,
  };
}
