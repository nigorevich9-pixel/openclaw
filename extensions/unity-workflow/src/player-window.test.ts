import assert from "node:assert/strict";
import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findRegisteredPlayerWindow } from "./player-window.ts";

const sha = "ab".repeat(32);
const other = "cd".repeat(32);

test("publishes only the newest manifest for the registered executable and window", async () => {
  const project = await mkdtemp(path.join(tmpdir(), "player-window-"));
  const qa = path.join(project, "Logs", "QA");
  const older = path.join(qa, "old");
  const newer = path.join(qa, "new");
  const exe = path.join(project, "Builds", "Game.exe");
  await mkdir(older, { recursive: true });
  await mkdir(newer, { recursive: true });
  await writeFile(
    path.join(older, "manifest.json"),
    JSON.stringify({
      exePath: exe,
      sha256: sha,
      pid: 10,
      windowHandle: "0x10",
    }),
  );
  await writeFile(
    path.join(newer, "manifest.json"),
    JSON.stringify({
      exePath: exe.toUpperCase(),
      sha256: sha,
      pid: 20,
      windowHandle: "0xABC",
    }),
  );
  await mkdir(path.join(qa, "foreign"), { recursive: true });
  await writeFile(
    path.join(qa, "foreign", "manifest.json"),
    JSON.stringify({
      exePath: path.join(project, "Builds", "Other.exe"),
      sha256: other,
      pid: 30,
      windowHandle: "0x30",
    }),
  );
  const early = new Date("2026-12-01T00:00:00Z");
  const late = new Date("2026-12-06T00:00:00Z");
  await utimes(path.join(older, "manifest.json"), early, early);
  await utimes(path.join(newer, "manifest.json"), late, late);
  const subject = await findRegisteredPlayerWindow(project, exe, sha);
  assert.deepEqual(subject, {
    projectPath: project,
    exePath: exe,
    exeSha256: sha,
    pid: 20,
    windowId: 0xabc,
  });
  assert.equal(await findRegisteredPlayerWindow(project, exe, other), undefined);
});
