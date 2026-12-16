import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildWindowsTool } from "./build-windows.ts";
import { PINNED_EDITOR } from "./editor-version.ts";
import { loadState, sha256File } from "./io.ts";

void test("Windows build resumes the same Unity job and verifies its original source", async (t) => {
  const root = await mkdtemp(path.resolve("D:/Projects", ".unity-build-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "game");
  await mkdir(path.join(projectPath, "ProjectSettings"), { recursive: true });
  const versionPath = path.join(projectPath, "ProjectSettings", "ProjectVersion.txt");
  await writeFile(versionPath, `m_EditorVersion: ${PINNED_EDITOR}\n`);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: projectPath, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", "ProjectSettings");
  git(
    "-c",
    "user.name=Build Test",
    "-c",
    "user.email=build-test@example.invalid",
    "commit",
    "-qm",
    "Initial project",
  );
  const sourceHead = git("rev-parse", "HEAD");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let starts = 0;
  let buildId = "";
  let replyStatus = "";
  const runUnity = async (project: string, args: string[]) => {
    assert.equal(project, projectPath);
    if (args[0] === "script") {
      assert.deepEqual(args, ["script", "recompile_status"]);
      return { code: 0, stdout: "compilationFailed: false", stderr: "" };
    }
    if (args[1] === "run") {
      starts++;
      buildId = `build_${starts}`;
      replyStatus = `status: building\nbuildId: ${buildId}`;
      return { code: 0, stdout: `status: queued\nbuildId: ${buildId}`, stderr: "" };
    }
    assert.deepEqual(args, ["build", "status", "--id", buildId]);
    now += 120_000;
    return { code: 0, stdout: replyStatus, stderr: "" };
  };
  const run = async (args: Record<string, unknown> = {}) => {
    const result = await buildWindowsTool(runUnity).execute("test", { projectPath, ...args });
    return JSON.parse(result.content[0]!.text);
  };

  const pending = await run();
  assert.equal(pending.ok, false);
  assert.equal(pending.status, "building");
  assert.equal(pending.buildId, "build_1");
  assert.deepEqual(pending.next.args, { projectPath, buildId: "build_1" });
  const outputExe = pending.outputExe;
  assert.equal((await loadState(projectPath)).buildVerified, false);

  replyStatus = "status: completed\nbuildId: build_other\nresult: Succeeded";
  const unknown = await run(pending.next.args);
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.buildId, "build_1");
  assert.equal((await loadState(projectPath)).buildPending, true);

  await writeFile(outputExe, "synthetic player");
  await mkdir(outputExe.replace(/\.exe$/, "_Data"));
  await writeFile(path.join(path.dirname(outputExe), "UnityPlayer.dll"), "synthetic library");
  replyStatus = "status: completed\nbuildId: build_1\nresult: Succeeded";
  await writeFile(versionPath, `m_EditorVersion: ${PINNED_EDITOR}\n# changed during build\n`);
  const changed = await run(pending.next.args);
  assert.equal(changed.ok, false);
  assert.equal(changed.sourceHeadAtStart, sourceHead);
  assert.equal(changed.sourceDirtyAtEnd, true);
  assert.equal((await loadState(projectPath)).buildVerified, false);
  assert.equal((await loadState(projectPath)).buildPending, undefined);
  assert.equal(starts, 1);

  git("restore", "ProjectSettings/ProjectVersion.txt");
  const second = await run();
  const secondExe = second.outputExe;
  await writeFile(secondExe, "synthetic player");
  await mkdir(secondExe.replace(/\.exe$/, "_Data"));
  await writeFile(path.join(path.dirname(secondExe), "UnityPlayer.dll"), "synthetic library");
  replyStatus = "status: completed\nbuildId: build_2\nresult: Succeeded";
  const verified = await run({ buildId: "build_2" });
  assert.equal(verified.ok, true);
  assert.equal(verified.outputExe, secondExe);
  const state = await loadState(projectPath);
  assert.equal(state.stage, "BUILD_VERIFIED");
  assert.equal(state.exeSha256, await sha256File(secondExe));
  assert.equal(state.commitSha, sourceHead);
  assert.equal(state.buildPending, undefined);
  assert.equal(starts, 2);

  const third = await run();
  replyStatus = "status: failed\nbuildId: build_3";
  const failed = await run(third.next.args);
  assert.equal(failed.ok, false);
  assert.equal(failed.result, "Failed");
  assert.equal((await loadState(projectPath)).buildPending, undefined);
  assert.equal(starts, 3);
});
