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

test("QA recognizes only the Editor's Input Actions cleanup and Learn initialization", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "unity-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = async (...args: string[]) => {
    const result = await runCommand("git", ["-C", root, ...args], 15000);
    assert.equal(result.code, 0, result.stderr);
  };
  const settings = path.join(root, "ProjectSettings");
  const learn = path.join(settings, "Packages/com.unity.learn.iet-framework/Settings.json");
  const player = path.join(settings, "ProjectSettings.asset");
  const action = "{fileID: -42, guid: 0123456789abcdef0123456789abcdef, type: 3}";
  const cleaned = "  preloadedAssets: []\n  defaultScreenWidth: 1280\n";
  await mkdir(path.dirname(learn), { recursive: true });
  await writeFile(
    path.join(settings, "EditorBuildSettings.asset"),
    "    com.unity.input.settings.actions: " + action + "\n",
  );
  await writeFile(player, cleaned.replace(": []", ":\n  - " + action));
  await writeFile(learn, '{"m_Dictionary":{"m_DictionaryValues":[]}}');
  await git("init");
  await git("add", ".");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "build",
  );
  const buildCommit = await gitHead(root);
  const facts = () =>
    collectFacts({ projectPath: root, expectedEditorVersion: "6000.6.7f1", buildCommit });
  await writeFile(player, cleaned);
  const entries = ["IET.DataMigrationV6", "IET.DisplayWelcomeDialogOnStartup"].map((key) => ({
    type: "System.Boolean, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
    key,
    value: '{"m_Value":true}',
  }));
  await writeFile(learn, JSON.stringify({ m_Dictionary: { m_DictionaryValues: entries } }));
  assert.equal(await gitDirty(root), true);
  assert.equal((await facts()).editorCleanupOnly, true);
  const initialized = JSON.stringify({ m_Dictionary: { m_DictionaryValues: entries } });
  await writeFile(learn, initialized.replace("IET.DataMigrationV6", "IET.Other"));
  assert.equal((await facts()).editorCleanupOnly, false);
  await writeFile(learn, initialized);
  await writeFile(player, cleaned.replace("1280", "800"));
  assert.equal((await facts()).editorCleanupOnly, false);
  await writeFile(player, cleaned);
  await git("add", "ProjectSettings/ProjectSettings.asset");
  assert.equal((await facts()).editorCleanupOnly, false);
});
