import { LazyStore } from "@tauri-apps/plugin-store";
import { invoke } from "@tauri-apps/api/core";
import { BaseDirectory, exists, readTextFile } from "@tauri-apps/plugin-fs";
import type { AppEntry, AppIconEntry } from "../types/apps";
import type { BadUsbEntry } from "../types/badusb";
import type { IrEntry } from "../types/infrared";
import type { NfcEntry } from "../types/nfc";
import type { RfidEntry } from "../types/rfid";
import type { SubGhzEntry } from "../types/subghz";

export const LIBRARY_CACHE_VERSION = 2;
const DOCUMENT_KEY = "document";

export interface BasicLibraryCache<Entry> {
  /** Kept out of views and RPC payloads until the next successful rescan. */
  quarantined?: unknown[];
  scannedAt: number;
  entries: Entry[];
}

export interface AppsLibraryCache extends BasicLibraryCache<AppEntry> {
  icons: Record<string, AppIconEntry>;
}

export interface SubGhzLibraryCache extends BasicLibraryCache<SubGhzEntry> {
  favorites: string[];
}

export interface LibraryCacheFamilies {
  apps: AppsLibraryCache;
  badusb: BasicLibraryCache<BadUsbEntry>;
  infrared: BasicLibraryCache<IrEntry>;
  nfc: BasicLibraryCache<NfcEntry>;
  rfid: BasicLibraryCache<RfidEntry>;
  subghz: SubGhzLibraryCache;
}

export type LibraryCacheFamily = keyof LibraryCacheFamilies;

interface DeviceLibraryCaches {
  families: Partial<LibraryCacheFamilies>;
}

export interface LibraryCacheDocument {
  version: typeof LIBRARY_CACHE_VERSION;
  devices: Record<string, DeviceLibraryCaches>;
}

export interface LibraryCacheStorage {
  get<T>(key: string): Promise<T | null | undefined>;
  set(key: string, value: unknown): Promise<void>;
  save(): Promise<void>;
}

export type LegacyCacheMaps = Partial<
  Record<LibraryCacheFamily, Record<string, unknown>>
>;

type LegacyLoader = () => Promise<LegacyCacheMaps>;

/**
 * One serialized repository for every library family and device namespace.
 * The storage adapter commits one complete document, and this queue ensures no
 * read-modify-write can overlap another mutation in this process.
 */
export class LibraryCacheRepository {
  private queue: Promise<unknown> = Promise.resolve();
  private document: LibraryCacheDocument | null = null;
  private readonly storage: LibraryCacheStorage;
  private readonly loadLegacy: LegacyLoader;

  constructor(
    storage: LibraryCacheStorage,
    loadLegacy: LegacyLoader = async () => ({}),
  ) {
    this.storage = storage;
    this.loadLegacy = loadLegacy;
  }

  load<K extends LibraryCacheFamily>(
    uid: string,
    family: K,
  ): Promise<LibraryCacheFamilies[K] | null> {
    return this.enqueue(async () => {
      const document = await this.ensureDocument();
      return clone(document.devices[validUid(uid)]?.families[family] ?? null);
    });
  }

  mutate<K extends LibraryCacheFamily, T>(
    uid: string,
    family: K,
    mutation: (
      current: LibraryCacheFamilies[K] | null,
    ) => { cache: LibraryCacheFamilies[K] | null; result: T },
  ): Promise<T> {
    return this.enqueue(async () => {
      const document = clone(await this.ensureDocument());
      const key = validUid(uid);
      const device = document.devices[key] ?? { families: {} };
      const current = clone(
        (device.families[family] as LibraryCacheFamilies[K] | undefined) ?? null,
      );
      const { cache, result } = mutation(current);
      if (cache === null) {
        delete device.families[family];
      } else {
        device.families[family] = clone(cache) as never;
      }
      if (Object.keys(device.families).length === 0) {
        delete document.devices[key];
      } else {
        document.devices[key] = device;
      }
      await this.persist(document);
      return result;
    });
  }

  clear(family: LibraryCacheFamily, uid?: string): Promise<void> {
    return this.enqueue(async () => {
      const document = clone(await this.ensureDocument());
      if (uid) {
        const key = validUid(uid);
        const device = document.devices[key];
        if (device) {
          delete device.families[family];
          if (Object.keys(device.families).length === 0) delete document.devices[key];
        }
      } else {
        for (const [key, device] of Object.entries(document.devices)) {
          delete device.families[family];
          if (Object.keys(device.families).length === 0) delete document.devices[key];
        }
      }
      await this.persist(document);
    });
  }

  private async ensureDocument(): Promise<LibraryCacheDocument> {
    if (this.document) return this.document;
    const raw = await this.storage.get<unknown>(DOCUMENT_KEY);
    const normalized = normalizeDocument(raw);
    if (normalized) {
      if (!isCurrentDocument(raw)) {
        await this.persist(normalized);
      } else {
        this.document = normalized;
      }
      return normalized;
    }
    const recovered =
      raw === null || raw === undefined
        ? migrateLegacyMaps(await this.loadLegacy())
        : emptyDocument();
    // Missing documents migrate once; malformed documents recover empty so a
    // stale legacy store cannot resurrect data after the unified file exists.
    await this.persist(recovered);
    return recovered;
  }

  private async persist(document: LibraryCacheDocument): Promise<void> {
    await this.storage.set(DOCUMENT_KEY, clone(document));
    await this.storage.save();
    this.document = document;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/**
 * Minimal JSON key/value adapter with crash-atomic same-directory replacement.
 * A failed write or rename leaves the last complete repository document in
 * place and cleans up only the temp file owned by that attempt.
 */
export class AtomicJsonLibraryCacheStorage implements LibraryCacheStorage {
  private contents: Record<string, unknown> | null = null;
  async get<T>(key: string): Promise<T | null | undefined> {
    const contents = await this.ensureContents();
    return clone(contents[key] as T | null | undefined);
  }

  async set(key: string, value: unknown): Promise<void> {
    const contents = await this.ensureContents();
    contents[key] = clone(value);
  }

  async save(): Promise<void> {
    const contents = await this.ensureContents();
    await invoke("write_library_cache", { contents: JSON.stringify(contents) });
  }

  private async ensureContents(): Promise<Record<string, unknown>> {
    if (this.contents) return this.contents;
    const path = "library-cache-v2.json";
    const options = { baseDir: BaseDirectory.AppData };
    if (!(await exists(path, options))) {
      this.contents = {};
      return this.contents;
    }
    const text = await readTextFile(path, options);
    try {
      const parsed: unknown = JSON.parse(text);
      this.contents = isRecord(parsed)
        ? parsed
        : { [DOCUMENT_KEY]: { corrupt: true } };
    } catch {
      // Repository normalization will turn this missing document into a fresh
      // versioned snapshot without resurrecting stale legacy cache data.
      this.contents = { [DOCUMENT_KEY]: { corrupt: true } };
    }
    return this.contents;
  }
}

function emptyDocument(): LibraryCacheDocument {
  return { version: LIBRARY_CACHE_VERSION, devices: {} };
}

function normalizeDocument(raw: unknown): LibraryCacheDocument | null {
  if (!isRecord(raw)) return null;
  if (raw.version === LIBRARY_CACHE_VERSION && isRecord(raw.devices)) {
    const document = emptyDocument();
    for (const [uid, rawDevice] of Object.entries(raw.devices)) {
      if (!uid || !isRecord(rawDevice) || !isRecord(rawDevice.families)) continue;
      const families = normalizeFamilies(rawDevice.families);
      if (Object.keys(families).length > 0) document.devices[uid] = { families };
    }
    return document;
  }
  // Early unified-cache prototypes stored family maps under `caches`.
  if (raw.version === 1 && isRecord(raw.caches)) {
    return migrateLegacyMaps(raw.caches as LegacyCacheMaps);
  }
  return null;
}

function isCurrentDocument(raw: unknown): boolean {
  return isRecord(raw) && raw.version === LIBRARY_CACHE_VERSION;
}

function normalizeFamilies(raw: Record<string, unknown>): Partial<LibraryCacheFamilies> {
  const families: Partial<LibraryCacheFamilies> = {};
  for (const family of FAMILY_NAMES) {
    const cache = normalizeCache(family, raw[family]);
    if (cache) families[family] = cache as never;
  }
  return families;
}

const nullableStrings = [
  "md5", "category", "protocol", "preset", "key", "modulation", "device_type",
  "uid", "atqa", "sak", "mifare_type", "key_type", "data", "comment",
];

function validEntry(family: LibraryCacheFamily, row: unknown): boolean {
  if (!isRecord(row) || typeof row.name !== "string" || !row.name ||
      typeof row.path !== "string" || !row.path.startsWith("/") ||
      row.path.split("/").slice(1).some((part) => !part || part === "." || part === "..")) return false;
  if (nullableStrings.some((k) => row[k] != null && typeof row[k] !== "string")) return false;
  if (["frequency", "bit", "te", "mtime", "size"].some((k) =>
    row[k] != null && !Number.isFinite(row[k]))) return false;
  if (family === "infrared") {
    return Array.isArray(row.signals) && row.signals.every((signal) =>
      isRecord(signal) && typeof signal.name === "string" && typeof signal.kind === "string" &&
      ["address", "command", "protocol"].every((k) => signal[k] == null || typeof signal[k] === "string") &&
      ["frequency", "duty_cycle"].every((k) => signal[k] == null || Number.isFinite(signal[k])));
  }
  if (family === "subghz") {
    const pos = row.coordinates;
    return typeof row.has_raw === "boolean" && (pos == null ||
      (isRecord(pos) && Number.isFinite(pos.lat) && Number.isFinite(pos.lon)));
  }
  if (!Number.isSafeInteger(row.size) || Number(row.size) < 0) return false;
  if (family === "apps") return typeof row.root === "string";
  if (family === "badusb") return typeof row.kind === "string" && Number.isSafeInteger(row.line_count);
  return true;
}

function normalizeCache<K extends LibraryCacheFamily>(
  family: K,
  raw: unknown,
): LibraryCacheFamilies[K] | null {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) return null;
  const scannedAt = finiteNumber(raw.scannedAt) ?? 0;
  const entries: unknown[] = [];
  const quarantined: unknown[] = Array.isArray(raw.quarantined) ? clone(raw.quarantined) : [];
  for (const row of raw.entries) {
    (validEntry(family, row) ? entries : quarantined).push(row);
  }
  const base = { scannedAt, entries: clone(entries), ...(quarantined.length ? { quarantined } : {}) };
  if (family === "apps") {
    return {
      ...base,
      icons: stringKeyedRecord(raw.icons),
    } as LibraryCacheFamilies[K];
  }
  if (family === "subghz") {
    return {
      ...base,
      favorites: stringArray(raw.favorites),
    } as LibraryCacheFamilies[K];
  }
  return base as LibraryCacheFamilies[K];
}

export function migrateLegacyMaps(legacy: LegacyCacheMaps): LibraryCacheDocument {
  const document = emptyDocument();
  for (const family of FAMILY_NAMES) {
    const map = legacy[family];
    if (!isRecord(map)) continue;
    for (const [uid, rawCache] of Object.entries(map)) {
      if (!uid) continue;
      const cache = normalizeCache(family, rawCache);
      if (!cache) continue;
      const device = document.devices[uid] ?? { families: {} };
      device.families[family] = cache as never;
      document.devices[uid] = device;
    }
  }
  return document;
}

const FAMILY_NAMES: LibraryCacheFamily[] = [
  "apps",
  "badusb",
  "infrared",
  "nfc",
  "rfid",
  "subghz",
];

const LEGACY_FILES: Record<LibraryCacheFamily, string> = {
  apps: "apps-cache.json",
  badusb: "badusb-cache.json",
  infrared: "infrared-cache.json",
  nfc: "nfc-cache.json",
  rfid: "rfid-cache.json",
  subghz: "subghz-cache.json",
};

async function loadProductionLegacyCaches(): Promise<LegacyCacheMaps> {
  const result: LegacyCacheMaps = {};
  await Promise.all(
    FAMILY_NAMES.map(async (family) => {
      try {
        const legacy = new LazyStore(LEGACY_FILES[family], {
          defaults: {},
          autoSave: false,
        });
        const map = await legacy.get<Record<string, unknown>>("cache");
        if (map) result[family] = map;
      } catch {
        // A corrupt legacy family must not poison the unified repository.
      }
    }),
  );
  return result;
}

export const libraryCacheRepository = new LibraryCacheRepository(
  new AtomicJsonLibraryCacheStorage(),
  loadProductionLegacyCaches,
);

function validUid(uid: string): string {
  const normalized = uid.trim();
  if (!normalized) throw new Error("A non-empty device UID is required for library cache access");
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function stringKeyedRecord(value: unknown): Record<string, AppIconEntry> {
  if (!isRecord(value)) return {};
  const icons: Record<string, AppIconEntry> = {};
  for (const [path, entry] of Object.entries(value)) {
    if (!isRecord(entry) || (entry.mtime !== null && !Number.isFinite(entry.mtime))) continue;
    if (entry.icon !== null) {
      if (typeof entry.icon !== "string" || entry.icon.length > 44) continue;
      try {
        if (atob(entry.icon).length < 20) continue;
      } catch {
        continue;
      }
    }
    icons[path] = clone(entry) as unknown as AppIconEntry;
  }
  return icons;
}

function clone<T>(value: T): T {
  return value === null || value === undefined
    ? value
    : (structuredClone(value) as T);
}
