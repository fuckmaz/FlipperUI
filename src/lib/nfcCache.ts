import type { NfcEntry } from "../types/nfc";
import {
  libraryCacheRepository,
  type BasicLibraryCache,
} from "./libraryCacheRepository";

type DeviceCache = BasicLibraryCache<NfcEntry>;

export function loadNfcCache(uid: string): Promise<DeviceCache | null> {
  return libraryCacheRepository.load(uid, "nfc");
}

export async function saveNfcCache(
  uid: string,
  entries: NfcEntry[],
): Promise<void> {
  await libraryCacheRepository.mutate(uid, "nfc", () => ({
    cache: { scannedAt: Date.now(), entries },
    result: undefined,
  }));
}

export function clearNfcCache(uid?: string): Promise<void> {
  return libraryCacheRepository.clear("nfc", uid);
}
