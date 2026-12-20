import test from "node:test";
import assert from "node:assert/strict";
import { useFlipperStore } from "../src/store/useFlipperStore.ts";
const state = useFlipperStore.getState;

test("offline snapshot survives disconnect but late callbacks cannot populate a new session", () => {
  state().setConnected({ hardware_uid: "A" });
  const a = state();
  a.setNfcEntries([{ name: "private" }]);
  a.setSubghzFavorites(["old"]);
  a.setAppIcons({ old: {} });
  a.setLibrarySearchInjection({ view: "nfc", query: "private" });
  a.setConnected(null);
  assert.equal(state().libraryOwner, "A");
  assert.equal(state().nfcEntries[0].name, "private");
  state().setConnected({ hardware_uid: "B" });
  a.setNfcEntries([{ name: "late" }]);
  a.setAppsScanning(true);
  assert.deepEqual(state().nfcEntries, []);
  assert.deepEqual(state().subghzFavorites, []);
  assert.deepEqual(state().appIcons, {});
  assert.equal(state().appsScanning, false);
  assert.equal(state().librarySearchInjection, null);
  const old = state();
  state().setConnected(null);
  state().setConnected({ hardware_uid: "B" });
  old.setAppEntries([{ name: "late" }]);
  assert.deepEqual(state().appEntries, []);
});

test("folder requests expire on newer refresh, navigation and disconnect", () => {
  state().setConnected({ hardware_uid: "one" });
  const a = state().beginListing("/ext");
  const b = state().beginListing("/ext");
  assert.equal(a(), false);
  assert.equal(b(), true);
  state().setEntries([{ name: "old" }]);
  state().setCurrentPath("/int");
  assert.deepEqual(state().entries, []);
  assert.equal(b(), false);
  assert.equal(state().beginListing("/ext"), null);
  const c = state().beginListing("/int");
  state().setConnected(null);
  assert.equal(c(), false);
  assert.equal(state().isLoading, false);
});
