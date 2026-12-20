import test from "node:test";
import assert from "node:assert/strict";
import { finishes, savedFinish, saveFinish } from "../src/lib/deviceFinish.ts";
import { buildModel, stride } from "../src/components/Dashboard/device/mesh.ts";

test("the Dashboard and GPIO use per-device finishes, separate from the offline preview", () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map([
    ["gpio.finish.A", "Black"],
    ["gpio.finish.B", "invalid"],
  ]);
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key) => values.get(key),
        setItem: (key, value) => values.set(key, value),
      },
    });
    assert.equal(savedFinish("A"), "Black");
    assert.equal(savedFinish("B"), undefined);
    saveFinish("Transparent", "B");
    saveFinish("Ivory");
    assert.equal(savedFinish(), "Ivory");
    assert.equal(savedFinish("A"), "Black");
    assert.equal(savedFinish("B"), "Transparent");
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw Error("unavailable");
      },
    });
    assert.doesNotThrow(() => saveFinish("Black", "A"));
    assert.equal(savedFinish("A"), undefined);
  } finally {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else delete globalThis.localStorage;
  }
});

test("each finish has complete, finite triangles and only the clear shell needs blending", () => {
  for (const finish of finishes) {
    const { data, opaqueCount } = buildModel(finish);
    const count = data.length / stride;
    assert.ok(opaqueCount > 0 && opaqueCount <= count);
    assert.equal(count % 3, 0);
    assert.equal(opaqueCount % 3, 0);
    assert.equal(opaqueCount < count, finish === "Transparent");
    assert.ok(data.every(Number.isFinite));
    for (let i = 0; i < count; i++) {
      const offset = i * stride;
      const length = Math.hypot(data[offset + 3], data[offset + 4], data[offset + 5]);
      assert.ok(Math.abs(length - 1) < 1e-5);
      assert.equal(data[offset + 10] < 1, i >= opaqueCount);
    }
  }
});
