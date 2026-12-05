import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectFacts, gitDirty, gitHead, runCommand, sameUnitySource } from "./io.js";

test("IDE and evidence changes are not source changes, but Unity settings are", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "unity-source-"));
  const git = async (...args: string[]) => {
    const result = await runCommand("git", ["-C", root, ...args], 15000);
    assert.equal(result.code, 0, result.stderr);
  };
  try {
    await git("init");
    await git("config", "user.name", "Test");
    await git("config", "user.email", "test@example.invalid");
    await mkdir(path.join(root, "ProjectSettings"));
    await writeFile(path.join(root, "ProjectSettings", "Player.asset"), "first");
    await git("add", ".");
    await git("commit", "-m", "source");
    const first = (await gitHead(root))!;
    await writeFile(path.join(root, "Game.csproj"), "generated");
    await writeFile(path.join(root, "frame.png"), "evidence");
    assert.equal(await gitDirty(root), false);
    await git("add", ".");
    await git("commit", "-m", "evidence");
    const second = (await gitHead(root))!;
    assert.equal(await sameUnitySource(root, first, second), true);
    const progressFacts = await collectFacts({
      projectPath: root,
      expectedEditorVersion: "6000.6.7f1",
      buildCommit: first,
    });
    assert.equal(progressFacts.headSha, second);
    assert.equal(progressFacts.sourceMatchesBuildCommit, true);
    await writeFile(path.join(root, "ProjectSettings", "Player.asset"), "changed");
    assert.equal(await gitDirty(root), true);
    await git("add", ".");
    await git("commit", "-m", "settings");
    assert.equal(await sameUnitySource(root, first, (await gitHead(root))!), false);
    const drifted = await collectFacts({
      projectPath: root,
      expectedEditorVersion: "6000.6.7f1",
      buildCommit: first,
    });
    assert.equal(drifted.sourceMatchesBuildCommit, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
