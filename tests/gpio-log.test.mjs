import assert from "node:assert/strict";
import test from "node:test";

import {
  appendBoundedLogEntry,
  formatLogTime,
  logStatusTone,
} from "../src/components/Gpio/gpioLog.ts";

const entry = (text, time = "00:00:00") => ({ id: text.length, text, time });

test("log entries are prepended so the newest action reads first", () => {
  let log = [];

  for (const text of ["Snapshot loaded", "Set PA7 OUTPUT HIGH", "Pull-up PB3"]) {
    const previous = log;
    log = appendBoundedLogEntry(log, entry(text), 40);
    assert.notEqual(log, previous);
  }

  assert.deepEqual(
    log.map((e) => e.text),
    ["Pull-up PB3", "Set PA7 OUTPUT HIGH", "Snapshot loaded"],
  );
});

test("a bounded log drops only the oldest entries", () => {
  let log = [];

  for (const text of ["a", "b", "c", "d", "e"]) {
    log = appendBoundedLogEntry(log, entry(text), 3);
  }

  assert.deepEqual(
    log.map((e) => e.text),
    ["e", "d", "c"],
  );
});

test("a non-positive or fractional log limit retains no entries", () => {
  assert.deepEqual(appendBoundedLogEntry([entry("a")], entry("b"), 0), []);
  assert.deepEqual(appendBoundedLogEntry([entry("a")], entry("b"), 2.5), []);
});

test("entries are toned by the state the action left the pin in", () => {
  assert.equal(logStatusTone("Set PC3 OUTPUT HIGH"), "success");
  assert.equal(logStatusTone("OTG +5V ON"), "success");

  assert.equal(logStatusTone("Set PC3 OUTPUT LOW"), "accent");
  assert.equal(logStatusTone("OTG +5V OFF"), "accent");

  assert.equal(logStatusTone("Set PA6 INPUT"), "neutral");
  assert.equal(logStatusTone("Pull-up PB3"), "neutral");
  assert.equal(logStatusTone("Reset all pins"), "neutral");
  assert.equal(logStatusTone("Snapshot loaded"), "neutral");
});

test("a trailing word merely ending in 'on' is not a power-on event", () => {
  assert.equal(logStatusTone("Set PA4 to alternate function"), "neutral");
});

test("log times are zero-padded to HH:MM:SS", () => {
  const ts = new Date(2026, 0, 2, 3, 4, 5).getTime();
  assert.equal(formatLogTime(ts), "03:04:05");
});
