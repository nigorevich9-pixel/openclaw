import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { inspectTool } from "./inspect-tool.js";
import { gitHead, loadState, runCommand, saveState, sha256File } from "./io.js";
import { emptyState } from "./logic.js";

test("inspect checks live Unity source and EXE independently of recovery and QA approval", async (t) => {
  const root = await mkdtemp(path.resolve("D:/Projects", ".unity-inspect-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "game");
  const file = (name: string) => path.join(projectPath, name);
  for (const dir of ["ProjectSettings", "Packages", "Assets", "Game_Data"]) {
    await mkdir(file(dir), { recursive: true });
  }
  await writeFile(file("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.6.7f1\n");
  await writeFile(file("Packages/manifest.json"), "{}");
  const git = async (...args: string[]) => {
    const result = await runCommand(
      "git",
      ["-C", projectPath, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      15000,
    );
    assert.equal(result.code, 0, result.stderr);
  };
  await git("init");
  await git("add", ".");
  await git("commit", "-m", "source");
  const buildPath = file("Game.exe");
  await writeFile(buildPath, "player");
  const state = {
    ...emptyState(projectPath),
    stage: "BLOCKED" as const,
    previousStage: "BUILD_VERIFIED" as const,
    blockedReason: "No focus",
    buildVerified: true,
    buildId: "build-id",
    buildPath,
    commitSha: await gitHead(projectPath),
    exeSha256: await sha256File(buildPath),
  };
  await saveState(state);
  const inspect = async () => {
    const result = await inspectTool().execute("inspect", { projectPath });
    const text = result.content[0]?.text;
    assert.ok(text);
    return JSON.parse(text).buildCompatibility;
  };
  const first = await inspect();
  assert.equal(first.compatible, true);
  assert.equal(first.eligibleForQA, false);
  assert.equal(first.rebuildRequired, false);
  assert.deepEqual(await loadState(projectPath), state);
  await saveState({ ...state, stage: "BUILD_VERIFIED", blockedReason: undefined });
  await writeFile(file("notes.md"), "progress");
  await git("add", "notes.md");
  await git("commit", "-m", "notes");
  const notes = await inspect();
  assert.equal(notes.headMatchesBuild, false);
  assert.equal(notes.sourceMatchesBuildCommit, true);
  assert.equal(notes.eligibleForQA, true);
  await writeFile(buildPath, "different");
  assert.equal((await inspect()).reason, "EXE_HASH_MISMATCH");
  await writeFile(buildPath, "player");
  await writeFile(file("Assets/Game.cs"), "changed");
  assert.equal((await inspect()).reason, "UNITY_SOURCE_DIRTY");
  await git("add", "Assets");
  await git("commit", "-m", "changed");
  const changed = await inspect();
  assert.equal(changed.reason, "UNITY_SOURCE_CHANGED");
  assert.equal(changed.rebuildRequired, true);
  assert.equal(changed.eligibleForQA, false);
  await rm(file("Game_Data"), { recursive: true });
  assert.equal((await inspect()).reason, "BUILD_FILES_MISSING");
  assert.equal((await loadState(projectPath)).buildVerified, false);
});
