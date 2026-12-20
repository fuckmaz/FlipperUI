import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  backupCreate,
  backupRestoreApply,
  backupRestorePreview,
  cancelRestoreApply,
  cancelRestorePreview,
} from "../src/lib/tauri.ts";

globalThis.window = { crypto: globalThis.crypto };
afterEach(clearMocks);

const confirmation = { previewId: 7, confirmed: true, allowOverwrites: false };

test("restore sends a confirmation referencing the preview and scopes progress to the apply operation", async () => {
  const calls = [];
  const updates = [];
  let channel;
  mockIPC((command, args) => {
    calls.push(command);
    if (command === "backup_restore_apply_begin") return 9;
    assert.equal(command, "backup_restore_apply");
    assert.equal(args.operation_id, 9);
    assert.equal(args.backup_path, "/backup");
    assert.deepEqual(args.confirmation, confirmation);
    assert.equal(args.actions, undefined);
    channel = args.on_progress;
    channel.onmessage({ operationId: 7, percent: 99 });
    channel.onmessage({ operationId: 9, percent: 33 });
    return { outcomes: ["created"], error: null };
  });
  const result = await backupRestoreApply("/backup", confirmation, (p) => updates.push(p.percent));
  assert.deepEqual(result.outcomes, ["created"]);
  channel.onmessage({ operationId: 9, percent: 100 });
  await cancelRestoreApply();
  assert.deepEqual(updates, [33]);
  assert.deepEqual(calls, ["backup_restore_apply_begin", "backup_restore_apply"]);
});

test("cancel while minting uses the exact ID and prevents overlapping recovery jobs", async () => {
  const calls = [];
  const start = Promise.withResolvers();
  const finish = Promise.withResolvers();
  mockIPC((command, args) => {
    calls.push(command);
    if (command === "backup_restore_preview_begin") return start.promise;
    if (command === "backup_restore_preview") return finish.promise;
    assert.equal(command, "cancel_restore_preview");
    assert.deepEqual(args, { operationId: 42 });
    finish.reject(new Error("cancelled"));
  });
  const preview = backupRestorePreview("/backup");
  const stopped = assert.rejects(preview, /cancelled/);
  const cancel = cancelRestorePreview();
  await cancelRestoreApply();
  await assert.rejects(backupCreate("/other", ["/ext"]), /in progress/);
  start.resolve(42);
  await Promise.all([cancel, stopped]);
  assert.deepEqual(calls, ["backup_restore_preview_begin", "backup_restore_preview", "cancel_restore_preview"]);
});

test("a failed reservation releases the recovery slot for a new backup", async () => {
  mockIPC((command, args) => {
    if (command === "backup_restore_preview_begin") throw new Error("busy");
    if (command === "backup_begin") return 17;
    assert.equal(command, "backup_create");
    assert.deepEqual(args.roots, ["/int"]);
    assert.equal(args.operation_id, 17);
    return { destinationPath: args.destination_path };
  });
  await assert.rejects(backupRestorePreview("/backup"), /busy/);
  assert.deepEqual(await backupCreate("/new", ["/int"]), { destinationPath: "/new" });
});
