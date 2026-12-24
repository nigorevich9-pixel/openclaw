import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  resolveEditorViewport,
  targetViewport,
  viewportProblem,
  playerSettingsMatch,
} from "./build-preflight.ts";

function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

test("explicit target dimensions exclude grid shape and screenshot descriptions", () => {
  assert.deepEqual(targetViewport("Grid 2x3\nTarget client window: 1600\u00d7900 windowed"), {
    width: 1600,
    height: 900,
    mode: 3,
  });
  assert.deepEqual(targetViewport("Grid 2x3"), { width: 1280, height: 720, mode: 3 });
  assert.match(viewportProblem("Target client window: 1280x720", "2560x1440") ?? "", /1280x720/);
  assert.equal(viewportProblem("Target client window: 1280x720", "1280x720"), undefined);
});

test("verify the actual persisted settings, not merely a successful eval", () => {
  const target = targetViewport("");
  const settings =
    "  defaultScreenWidth: 1280\n  defaultScreenHeight: 720\n  defaultIsNativeResolution: 0\n  fullscreenMode: 3\n";
  assert.equal(playerSettingsMatch(settings, target), true);
  assert.equal(
    playerSettingsMatch(settings.replace("fullscreenMode: 3", "fullscreenMode: 0"), target),
    false,
  );
  assert.equal(
    playerSettingsMatch(
      settings.replace("defaultScreenWidth: 1280", "defaultScreenWidth: 1920"),
      target,
    ),
    false,
  );
});

test("the shared viewport resolver prefers the recorded viewport and falls back to the frame PNG", async (t) => {
  const project = await mkdtemp(path.join(os.tmpdir(), "viewport-resolve-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(path.join(project, "Logs"), { recursive: true });
  await writeFile(path.join(project, "Logs", "frame.png"), pngHeader(1280, 720));

  // Case 1: editorViewport filled — taken as-is, the PNG is not consulted.
  assert.equal(
    await resolveEditorViewport(project, {
      editorViewport: "1600x900",
      lastEditorFrame: "Logs/missing.png",
    }),
    "1600x900",
  );
  // Case 2: no recorded viewport — fallback resolves the honest frame PNG.
  assert.equal(
    await resolveEditorViewport(project, { lastEditorFrame: "Logs/frame.png" }),
    "1280x720",
  );
  // Invalid or absent frame evidence resolves to undefined (the gate then reports unknown).
  assert.equal(
    await resolveEditorViewport(project, { lastEditorFrame: "Logs/missing.png" }),
    undefined,
  );
  assert.equal(await resolveEditorViewport(project, {}), undefined);
});
