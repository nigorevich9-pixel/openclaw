import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildWindowsTool } from "./build-windows.ts";
import { PINNED_EDITOR } from "./editor-version.ts";
import { loadState, saveState, sha256File } from "./io.ts";
import { emptyState, type WorkflowState } from "./logic.ts";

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

function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

void test("the build gate resolves the viewport like QA and admits an honest EDITOR_VERIFIED passed=false record", async (t) => {
  const root = await mkdtemp(path.resolve("D:/Projects", ".unity-build-gate-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "game");
  await mkdir(path.join(projectPath, "ProjectSettings"), { recursive: true });
  await mkdir(path.join(projectPath, "Logs"), { recursive: true });
  await writeFile(
    path.join(projectPath, "ProjectSettings", "ProjectVersion.txt"),
    `m_EditorVersion: ${PINNED_EDITOR}\n`,
  );
  await writeFile(
    path.join(projectPath, "ProjectSettings", "ProjectSettings.asset"),
    "  defaultScreenWidth: 1280\n  defaultScreenHeight: 720\n  fullscreenMode: 3\n  defaultIsNativeResolution: 0\n",
  );
  await writeFile(path.join(projectPath, "Logs", "frame.png"), pngHeader(1280, 720));
  await writeFile(path.join(projectPath, "Logs", "small.png"), pngHeader(640, 360));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: projectPath, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", "ProjectSettings", "Logs");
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
  const workflowDirPath = path.join(root, ".unity-workflows", "game");
  await mkdir(workflowDirPath, { recursive: true });
  await writeFile(
    path.join(workflowDirPath, "ACCEPTANCE_CRITERIA.md"),
    "Target Game View 1280x720\nVisual verification required: yes\nInteraction required: no\n",
  );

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
  const startupCheck = async () => undefined;
  const run = async (overrides: Partial<WorkflowState>) => {
    await saveState({ ...emptyState(projectPath), stage: "IMPLEMENTED", ...overrides });
    const result = await buildWindowsTool(runUnity, startupCheck).execute("test", { projectPath });
    return JSON.parse(result.content[0]!.text);
  };

  // Honest passed=false record on this head with a valid frame: the gate
  // admits the build instead of blocking machine-side.
  const honest = await run({
    editorVerified: false,
    editorFailedRecord: { head: sourceHead, scenePath: "Assets/Main.unity" },
    lastEditorFrame: "Logs/frame.png",
  });
  assert.equal(honest.code, undefined);
  assert.equal(honest.buildPending, true);
  assert.equal(honest.buildId, "build_1");
  assert.equal(starts, 1);

  // A recorded verified viewport wins over any frame evidence.
  const filled = await run({
    editorVerified: true,
    editorVerifiedHead: sourceHead,
    verifiedScenePath: "Assets/Main.unity",
    editorViewport: "1280x720",
    lastEditorFrame: "Logs/missing.png",
  });
  assert.equal(filled.code, undefined);
  assert.equal(filled.buildPending, true);
  assert.equal(filled.buildId, "build_2");
  assert.equal(starts, 2);

  // The PNG fallback resolves an honest mismatch too: no masking.
  const mismatch = await run({
    editorVerified: false,
    editorFailedRecord: { head: sourceHead, scenePath: "Assets/Main.unity" },
    lastEditorFrame: "Logs/small.png",
  });
  assert.equal(mismatch.code, "EDITOR_VIEWPORT_MISMATCH");
  assert.match(mismatch.reason, /640x360/);
  assert.equal(starts, 2);

  // Without any honest record the editor-verification gate still blocks.
  const unrecorded = await run({ editorVerified: false, lastEditorFrame: "Logs/frame.png" });
  assert.match(unrecorded.reason, /record EDITOR_VERIFIED/);
  assert.equal(starts, 2);

  // An honest record from another head does not admit the build.
  const stale = await run({
    editorVerified: false,
    editorFailedRecord: { head: "stale-head", scenePath: "Assets/Main.unity" },
    lastEditorFrame: "Logs/frame.png",
  });
  assert.match(stale.reason, /record EDITOR_VERIFIED/);
  assert.equal(starts, 2);
});
