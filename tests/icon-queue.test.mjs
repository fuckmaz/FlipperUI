import test from "node:test";
import assert from "node:assert/strict";
import { matchesIcon, iconWindow, iconBatch } from "../src/lib/iconQueue.ts";

test("visible apps are first and BLE does no speculative lookahead", () => {
  const rows = Array.from({ length: 100 }, (_, i) => i);
  assert.deepEqual(iconWindow(rows, 20, 22, false), [20, 21, 22, 23, 24, 25]);
  assert.deepEqual(iconWindow(rows, 20, 22, true), [20, 21, 22]);
  const missing = { icon: null, size: 20, mtime: 1, md5: "abc" };
  assert.ok(matchesIcon({ ...missing }, missing));
  assert.ok(!matchesIcon({ ...missing, size: 22 }, missing));
  assert.ok(!matchesIcon({ ...missing, md5: "xyz" }, missing));
});

test("100 icons commit five batches, teardown flushes the remainder and failures do not block later commits", async () => {
  const patches = [];
  let failed = 0;
  const batch = iconBatch(
    async (patch) => {
      patches.push(patch);
      if (patches.length === 2) throw Error("disk full");
    },
    () => failed++,
  );
  for (let i = 0; i < 100; i++) await batch.add("/" + i, { icon: null, mtime: i });
  assert.equal(patches.length, 5);
  assert.equal(failed, 1);
  assert.equal(Object.keys(patches[0]).length, 20);
  batch.add("/last", { icon: null, mtime: 100 });
  await batch.flush();
  assert.equal(patches[5]["/last"].mtime, 100);
});
