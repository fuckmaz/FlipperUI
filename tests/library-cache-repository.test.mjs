import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

import {
  AtomicJsonLibraryCacheStorage,
  LIBRARY_CACHE_VERSION,
  LibraryCacheRepository,
} from "../src/lib/libraryCacheRepository.ts";

class FakeStorage {
  constructor(raw = null) {
    this.committed = raw;
    this.pending = null;
    this.saves = 0;
    this.activeSaves = 0;
    this.maxActiveSaves = 0;
    this.failNextSave = false;
  }

  async get() {
    return structuredClone(this.committed);
  }

  async set(_key, value) {
    this.pending = structuredClone(value);
  }

  async save() {
    this.activeSaves += 1;
    this.maxActiveSaves = Math.max(this.maxActiveSaves, this.activeSaves);
    try {
      await Promise.resolve();
      if (this.failNextSave) {
        this.failNextSave = false;
        throw new Error("injected save failure");
      }
      this.committed = this.pending;
      this.pending = null;
      this.saves += 1;
    } finally {
      this.activeSaves -= 1;
    }
  }
}

const cache = (name) => ({
  scannedAt: 1,
  entries: [{ path: `/ext/${name}`, name, size: 2, root: "/ext", has_raw: false }],
});

test("warm reads clone only the selected family and isolate nested entries", async (t) => {
  const repository = new LibraryCacheRepository(new FakeStorage({
    version: LIBRARY_CACHE_VERSION,
    devices: {
      alpha: { families: { nfc: cache("alpha.nfc"), rfid: cache("other.rfid") } },
      beta: { families: { nfc: cache("beta.nfc") } },
    },
  }));
  await repository.load("alpha", "nfc");
  const clone = t.mock.method(globalThis, "structuredClone");
  const result = await repository.load("alpha", "nfc");
  assert.deepEqual(clone.mock.calls.map(({ arguments: [value] }) => value), [cache("alpha.nfc")]);
  result.entries[0].path = "/changed";
  assert.deepEqual(await repository.load("alpha", "nfc"), cache("alpha.nfc"));
});

test("v1 unified documents migrate into typed per-device namespaces", async () => {
  const storage = new FakeStorage({
    version: 1,
    caches: {
      nfc: { alpha: cache("alpha.nfc") },
      rfid: { beta: cache("beta.rfid") },
    },
  });
  const repository = new LibraryCacheRepository(storage);

  assert.equal((await repository.load("alpha", "nfc")).entries[0].path, "/ext/alpha.nfc");
  assert.equal(await repository.load("alpha", "rfid"), null);
  assert.equal((await repository.load("beta", "rfid")).entries[0].path, "/ext/beta.rfid");
  assert.equal(storage.committed.version, LIBRARY_CACHE_VERSION);
});

test("six-store legacy maps migrate once and preserve Sub-GHz favorites", async () => {
  const storage = new FakeStorage(null);
  let legacyLoads = 0;
  const repository = new LibraryCacheRepository(storage, async () => {
    legacyLoads += 1;
    return {
      apps: { alpha: { ...cache("demo.fap"), icons: {} } },
      subghz: {
        alpha: {
          ...cache("signal.sub"),
          favorites: ["stable-signal-id"],
        },
      },
    };
  });

  assert.deepEqual((await repository.load("alpha", "subghz")).favorites, [
    "stable-signal-id",
  ]);
  assert.equal((await repository.load("alpha", "apps")).entries.length, 1);
  assert.equal(legacyLoads, 1);
});

test("malformed documents recover to an empty persisted v2 snapshot", async () => {
  const storage = new FakeStorage({ version: 2, devices: "corrupt" });
  let legacyLoads = 0;
  const repository = new LibraryCacheRepository(storage, async () => {
    legacyLoads += 1;
    return { nfc: { alpha: cache("stale.nfc") } };
  });

  assert.equal(await repository.load("alpha", "nfc"), null);
  assert.equal(legacyLoads, 0);
  assert.deepEqual(storage.committed, {
    version: LIBRARY_CACHE_VERSION,
    devices: {},
  });
});

test("concurrent mutations serialize one atomic write at a time", async () => {
  const storage = new FakeStorage();
  const repository = new LibraryCacheRepository(storage);

  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      repository.mutate("alpha", "nfc", (current) => ({
        cache: {
          scannedAt: index,
          entries: [...(current?.entries ?? []), { path: `/ext/${index}.nfc` }],
        },
        result: undefined,
      })),
    ),
  );

  assert.equal((await repository.load("alpha", "nfc")).entries.length, 20);
  assert.equal(storage.maxActiveSaves, 1);
  assert.equal(storage.pending, null);
});

test("cache writes use only the fixed native command and can retry a failed commit", async (t) => {
  const priorWindow = globalThis.window;
  globalThis.window = {};
  t.after(() => {
    clearMocks();
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  });
  let disk = JSON.stringify({ document: { old: true } });
  let fail = true;
  mockIPC((command, args) => {
    if (command === "plugin:fs|exists") return true;
    if (command === "plugin:fs|read_text_file") return new TextEncoder().encode(disk);
    assert.equal(command, "write_library_cache");
    assert.deepEqual(Object.keys(args), ["contents"]);
    if (fail) throw new Error("injected commit failure");
    disk = args.contents;
  });
  const storage = new AtomicJsonLibraryCacheStorage();
  assert.deepEqual(await storage.get("document"), { old: true });
  await storage.set("document", { next: true });
  await assert.rejects(storage.save(), /injected commit failure/);
  assert.deepEqual(JSON.parse(disk).document, { old: true });
  fail = false;
  await storage.save();
  assert.deepEqual(await new AtomicJsonLibraryCacheStorage().get("document"), { next: true });
});

test("failed commits do not leak uncommitted mutations into repository reads", async () => {
  const storage = new FakeStorage({
    version: LIBRARY_CACHE_VERSION,
    devices: {
      alpha: { families: { nfc: cache("old.nfc") } },
    },
  });
  const repository = new LibraryCacheRepository(storage);
  storage.failNextSave = true;

  await assert.rejects(
    repository.mutate("alpha", "nfc", () => ({
      cache: cache("uncommitted.nfc"),
      result: undefined,
    })),
    /injected save failure/,
  );
  assert.equal(
    (await repository.load("alpha", "nfc")).entries[0].path,
    "/ext/old.nfc",
  );
});

test("clears are family-scoped and device namespaces never bleed", async () => {
  const storage = new FakeStorage();
  const repository = new LibraryCacheRepository(storage);
  for (const uid of ["alpha", "beta"]) {
    await repository.mutate(uid, "nfc", () => ({
      cache: cache(`${uid}.nfc`),
      result: undefined,
    }));
  }
  await repository.mutate("alpha", "rfid", () => ({
    cache: cache("alpha.rfid"),
    result: undefined,
  }));

  await repository.clear("nfc", "alpha");
  assert.equal(await repository.load("alpha", "nfc"), null);
  assert.equal((await repository.load("alpha", "rfid")).entries.length, 1);
  assert.equal((await repository.load("beta", "nfc")).entries.length, 1);
});

test("invalid family records, nested IR signals and corrupt icons are isolated", async () => {
  const valid = { name: "ok", path: "/ext/ok", size: 2, mtime: null };
  const broken = { path: "/ext/missing" };
  const storage = new FakeStorage({ version: 2, devices: { A: { families: {
    nfc: { scannedAt: 1, entries: [broken, valid] },
    infrared: { entries: [{...valid, signals: [null]}, {...valid, signals: []}] },
    apps: { entries: [], icons: { x: { icon: "!", mtime: 1 }, y: { icon: null, mtime: 1 } } },
  } } } });
  const repo = new LibraryCacheRepository(storage);
  const result = await repo.load("A", "nfc");
  assert.deepEqual(result.entries, [valid]);
  assert.deepEqual(result.quarantined, [broken]);
  assert.equal((await repo.load("A", "infrared")).entries.length, 1);
  assert.deepEqual(Object.keys((await repo.load("A", "apps")).icons), ["y"]);
  assert.equal(storage.saves, 0);
});
