import type { SubGhzEntry } from "../types/subghz";
import {
  libraryCacheRepository,
  type SubGhzLibraryCache,
} from "./libraryCacheRepository";
import {
  applySubghzCacheMutation,
  migrateSubghzFavorites,
  reconcileSubghzFavorites,
  type SubGhzCacheMutation,
} from "./subghzFavorites";

/** Device cache with stable signal identities (legacy path values migrate on load). */
export type DeviceCache = SubGhzLibraryCache;

export async function loadSubghzCache(uid: string): Promise<DeviceCache | null> {
  const current = await libraryCacheRepository.load(uid, "subghz");
  if (!current) return null;
  const favorites = migrateSubghzFavorites(current.favorites, current.entries);
  if (sameStrings(favorites, current.favorites)) return { ...current, favorites };
  return libraryCacheRepository.mutate(uid, "subghz", (latest) => {
    const cache = { ...(latest ?? current), favorites };
    return { cache, result: cache };
  });
}

export function saveSubghzCache(
  uid: string,
  entries: SubGhzEntry[],
): Promise<DeviceCache> {
  return libraryCacheRepository.mutate(uid, "subghz", (previous) => {
    const cache: DeviceCache = {
      scannedAt: Date.now(),
      entries,
      favorites: reconcileSubghzFavorites(
        migrateSubghzFavorites(previous?.favorites, previous?.entries ?? entries),
        entries,
      ),
    };
    return { cache, result: cache };
  });
}

export async function saveSubghzFavorites(
  uid: string,
  favorites: string[],
): Promise<void> {
  await libraryCacheRepository.mutate(uid, "subghz", (previous) => {
    const entries = previous?.entries ?? [];
    return {
      cache: {
        scannedAt: previous?.scannedAt ?? 0,
        entries,
        favorites: reconcileSubghzFavorites(favorites, entries),
      },
      result: undefined,
    };
  });
}

export function mutateSubghzCacheEntry(
  uid: string,
  change: SubGhzCacheMutation,
): Promise<DeviceCache> {
  return libraryCacheRepository.mutate(uid, "subghz", (previous) => {
    const current: DeviceCache = previous ?? {
      scannedAt: 0,
      entries: [],
      favorites: [],
    };
    const cache = applySubghzCacheMutation(current, change);
    return { cache, result: cache };
  });
}

export function clearSubghzCache(uid?: string): Promise<void> {
  return libraryCacheRepository.clear("subghz", uid);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
