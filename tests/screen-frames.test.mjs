import assert from "node:assert/strict";
import test from "node:test";
import {
  Recording,
  PACKED_BYTES,
  MAX_RECORD_BYTES,
  frameDelays,
  unpack,
} from "../src/components/ScreenViewer/screenFrames.ts";

test("packed Flipper pages preserve all pixels, orientation and screenshot colors", () => {
  const input = Uint8Array.from({ length: PACKED_BYTES }, (_, i) => i % 256);
  const pixels = new Uint32Array(8192);
  const indices = new Uint8Array(8192);
  unpack(input, pixels);
  unpack(input, indices);
  const rgba = new Uint8Array(pixels.buffer);
  for (let i = 0; i < 8192; i++) {
    const x = i % 128,
      y = Math.floor(i / 128);
    const black = (input[Math.floor(y / 8) * 128 + x] >> y % 8) & 1;
    assert.equal(indices[i], 1 - black);
    assert.deepEqual(
      [...rgba.subarray(i * 4, i * 4 + 4)],
      black ? [0, 0, 0, 255] : [255, 131, 0, 255],
    );
  }
  assert.throws(() => unpack(input.slice(1), pixels));
});

test("one still frame and a sparse recording retain the stop time", () => {
  const data = new Uint8Array(1024);
  const rec = new Recording(100, data);
  assert.deepEqual(frameDelays(rec.finish(60100)), [60000]);
  data[0] = 4;
  rec.append(data, 1320);
  assert.deepEqual(frameDelays(rec.finish(5600)), [1220, 4280]);
  assert.equal(rec.finish(5600).frames[0].data[0], 0);
});

test("30 fps and 1 kHz bursts respect time and byte limits", () => {
  for (const rate of [30, 1000]) {
    const data = new Uint8Array(1024);
    const rec = new Recording(0, null);
    for (let i = 0; i < rate * 61; i++) {
      data[0] = i % 251;
      rec.append(data, (i * 1000) / rate);
    }
    const job = rec.finish(61000);
    assert.equal(job.duration, 60000);
    assert.equal(job.frames.length, rate === 30 ? 1800 : 3000);
    assert.ok(job.frames.length * 1024 <= MAX_RECORD_BYTES);
    assert.equal(
      frameDelays(job).reduce((a, b) => a + b, 0),
      60000,
    );
  }
});

test("a very short tail extends the preceding frame without stretching playback", () => {
  const data = new Uint8Array(1024);
  const rec = new Recording(0, data);
  rec.append(data, 100);
  assert.deepEqual(frameDelays(rec.finish(109)), [110, 0]);
});
