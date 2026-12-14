import type { IrEntry } from "../types/infrared";
import {
  libraryCacheRepository,
  type BasicLibraryCache,
} from "./libraryCacheRepository";

type DeviceCache = BasicLibraryCache<IrEntry>;

export function loadInfraredCache(uid: string): Promise<DeviceCache | null> {
  return libraryCacheRepository.load(uid, "infrared");
}

export async function saveInfraredCache(
  uid: string,
  entries: IrEntry[],
): Promise<void> {
  await libraryCacheRepository.mutate(uid, "infrared", () => ({
    cache: { scannedAt: Date.now(), entries },
    result: undefined,
  }));
}

export function clearInfraredCache(uid?: string): Promise<void> {
  return libraryCacheRepository.clear("infrared", uid);
}
