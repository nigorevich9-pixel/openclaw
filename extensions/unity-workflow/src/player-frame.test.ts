import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256File } from "./io.js";
import { playerFrameMatches } from "./player-frame.js";
import { startupSceneError } from "./startup-scene.js";

test("a screenshot requires the capture receipt for this image and executable", async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), "player-frame-"));
  const shot = path.join(project, "window.png");
  const exe = path.join(project, "Player.exe");
  await writeFile(shot, "first frame");
  assert.equal(await playerFrameMatches(project, shot, exe, "abc"), false);
  const receipt = {
    captureMethod: "print-window-client",
    pid: 123,
    windowHandle: "0xABC",
    exePath: exe,
    exeSha256: "ABC",
    frameSha256: await sha256File(shot),
  };
  await writeFile(shot + ".capture.json", "\uFEFF" + JSON.stringify(receipt));
  assert.equal(await playerFrameMatches(project, shot, exe, "abc"), true);
  assert.equal(
    await playerFrameMatches(project, shot, path.join(project, "Other.exe"), "abc"),
    false,
  );
  await writeFile(shot, "different frame");
  assert.equal(await playerFrameMatches(project, shot, exe, "abc"), false);
});

test("a generator that saved before creating objects leaves an empty scene on disk", async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), "saved-scene-"));
  await mkdir(path.join(project, "Assets"));
  await writeFile(
    path.join(project, "Assets/Main.unity"),
    "%YAML 1.1\nSceneRoots:\n  m_Roots: []\n",
  );
  assert.match((await startupSceneError(project, "Assets/Main.unity", true)) ?? "", /no roots/);
});
