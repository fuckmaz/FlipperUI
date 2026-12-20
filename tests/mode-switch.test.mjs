import assert from "node:assert/strict";
import test from "node:test";
import { useFlipperStore } from "../src/store/useFlipperStore.ts";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  listPorts, cliStart, cliStop, screenStreamStart, screenStreamStop, screenUnlock, storageList,
} from "../src/lib/tauri.ts";

function recordCommands(t, handler) {
  globalThis.window = {};
  t.after(() => {
    clearMocks();
    delete globalThis.window;
  });
  const commands = [];
  mockIPC(async (command) => {
    commands.push(command);
    return handler(command);
  });
  return commands;
}

test("Screen → Files waits for outstanding releases and the stop acknowledgement", async (t) => {
  const inputs = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const commands = recordCommands(t, (command) =>
    command === "screen_stream_stop" ? stopped.promise : []);
  const stop = screenStreamStop(inputs.promise);
  const files = storageList("/ext");
  await new Promise(setImmediate);
  assert.deepEqual(commands, []);
  inputs.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(commands, ["screen_stream_stop"]);
  stopped.resolve();
  await Promise.all([stop, files]);
  assert.deepEqual(commands, ["screen_stream_stop", "storage_list"]);
});

test("rapid navigation serializes both modes and recovers after a failed stop", async (t) => {
  const started = Promise.withResolvers();
  const commands = recordCommands(t, (command) => {
    if (command === "cli_start") return started.promise;
    if (command === "cli_stop") throw new Error("disconnected");
  });
  const start = cliStart();
  const stop = assert.rejects(cliStop(), /disconnected/);
  const screen = screenStreamStart();
  await new Promise(setImmediate);
  assert.deepEqual(commands, ["cli_start"]);
  started.resolve();
  await Promise.all([start, stop, screen]);
  await screenUnlock();
  await screenStreamStop();
  assert.deepEqual(commands, [
    "cli_start", "cli_stop", "screen_stream_start", "screen_unlock", "screen_stream_stop",
  ]);
});

test("port enumeration shares pending requests and recovers after failure", async (t) => {
  const request = Promise.withResolvers();
  let first = true;
  const commands = recordCommands(t, () => first ? request.promise : []);
  const a = listPorts();
  const b = listPorts();
  assert.equal(a, b);
  request.reject(new Error("busy"));
  await assert.rejects(a, /busy/);
  first = false;
  assert.deepEqual(await listPorts(), []);
  assert.deepEqual(commands, ["list_ports", "list_ports"]);
});

test("a queued file request cannot run against a replacement device", async (t) => {
  const barrier = Promise.withResolvers();
  const commands = recordCommands(t, () => barrier.promise);
  const stop = screenStreamStop();
  const read = storageList("/ext");
  useFlipperStore.getState().setConnected({ hardware_uid: "new" });
  barrier.resolve();
  await stop;
  await assert.rejects(read, /Connection changed/);
  assert.deepEqual(commands, ["screen_stream_stop"]);
});
