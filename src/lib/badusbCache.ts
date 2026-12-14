import type { BadUsbEntry } from "../types/badusb";
import {
  libraryCacheRepository,
  type BasicLibraryCache,
} from "./libraryCacheRepository";

type DeviceCache = BasicLibraryCache<BadUsbEntry>;

export function loadBadUsbCache(uid: string): Promise<DeviceCache | null> {
  return libraryCacheRepository.load(uid, "badusb");
}

export async function saveBadUsbCache(
  uid: string,
  entries: BadUsbEntry[],
): Promise<void> {
  await libraryCacheRepository.mutate(uid, "badusb", () => ({
    cache: { scannedAt: Date.now(), entries },
    result: undefined,
  }));
}

export function clearBadUsbCache(uid?: string): Promise<void> {
  return libraryCacheRepository.clear("badusb", uid);
}
