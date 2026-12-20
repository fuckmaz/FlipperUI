import { matchesIcon } from "./iconQueue";
import type { AppEntry, AppIconEntry } from "../types/apps";
import {
  libraryCacheRepository,
  type AppsLibraryCache as DeviceCache,
} from "./libraryCacheRepository";

export type { DeviceCache };

export function loadAppsCache(uid: string): Promise<DeviceCache | null> {
  return libraryCacheRepository.load(uid, "apps");
}

export async function saveAppsCache(
  uid: string,
  entries: AppEntry[],
  icons?: Record<string, AppIconEntry>,
): Promise<void> {
  await libraryCacheRepository.mutate(uid, "apps", (current) => ({
    cache: {
      scannedAt: Date.now(),
      entries,
      icons: icons ?? current?.icons ?? {},
    },
    result: undefined,
  }));
}

export async function saveAppIcons(
  uid: string,
  icons: Record<string, AppIconEntry>,
): Promise<void> {
  await libraryCacheRepository.mutate(uid, "apps", (current) => ({
    cache: current ? {
      ...current,
      icons: {
        ...current.icons,
        ...Object.fromEntries(current.entries
          .filter((file) => matchesIcon(file, icons[file.path]))
          .map(({ path }) => [path, icons[path]])),
      },
    } : null,
    result: undefined,
  }));
}

export function clearAppsCache(uid?: string): Promise<void> {
  return libraryCacheRepository.clear("apps", uid);
}
