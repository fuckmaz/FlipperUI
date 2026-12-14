import type { RfidEntry } from "../types/rfid";
import {
  libraryCacheRepository,
  type BasicLibraryCache,
} from "./libraryCacheRepository";

type DeviceCache = BasicLibraryCache<RfidEntry>;

export function loadRfidCache(uid: string): Promise<DeviceCache | null> {
  return libraryCacheRepository.load(uid, "rfid");
}

export async function saveRfidCache(
  uid: string,
  entries: RfidEntry[],
): Promise<void> {
  await libraryCacheRepository.mutate(uid, "rfid", () => ({
    cache: { scannedAt: Date.now(), entries },
    result: undefined,
  }));
}

export function clearRfidCache(uid?: string): Promise<void> {
  return libraryCacheRepository.clear("rfid", uid);
}
