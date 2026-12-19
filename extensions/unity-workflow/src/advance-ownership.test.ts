import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { PINNED_EDITOR } from "./editor-version.ts";
import { loadState, saveState, sha256File } from "./io.ts";
import { emptyState } from "./logic.ts";
import { workflowAdvanceTool } from "./tools.ts";

test("only the assigned session can submit its own workflow stages", async (t) => {
  const root = await mkdtemp(path.resolve("D:/Projects", ".unity-advance-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "game");
  await mkdir(path.join(projectPath, "ProjectSettings"), { recursive: true });
  await mkdir(path.join(projectPath, "Packages"));
  await writeFile(
    path.join(projectPath, "ProjectSettings/ProjectVersion.txt"),
    `m_EditorVersion: ${PINNED_EDITOR}\n`,
  );
  await writeFile(path.join(projectPath, "Packages/manifest.json"), "{}");
  execFileSync("git", ["init", "--quiet", projectPath]);
  const initial = {
    ...emptyState(projectPath),
    developerSessionKey: "agent:developer:subagent:dev",
    qaSessionKey: "agent:qa:subagent:test",
  };
  await saveState(initial);
  const run = async (
    agentId: string,
    sessionKey: string | undefined,
    stage: string,
    passed = true,
    extra: Record<string, unknown> = {},
  ) => {
    const tool = workflowAdvanceTool(
      {} as Parameters<typeof workflowAdvanceTool>[0],
      PINNED_EDITOR,
      { agentId, sessionKey },
    );
    const result = await tool.execute("test", {
      projectPath,
      stage,
      passed,
      buildId: "test",
      playerLog: "clean",
      ...extra,
    });
    return JSON.parse(result.content[0]!.text);
  };
  for (const stage of ["QA_PASSED", "QA_FAILED"]) {
    assert.equal(
      (await run("developer", initial.developerSessionKey, stage)).code,
      "STAGE_OWNER_REQUIRED",
    );
    assert.equal((await run("main", initial.qaSessionKey, stage)).code, "STAGE_OWNER_REQUIRED");
    assert.equal((await run("observer", initial.qaSessionKey, stage)).code, "STAGE_OWNER_REQUIRED");
    assert.equal(
      (await run("qa", "agent:qa:subagent:previous", stage)).code,
      "STAGE_OWNER_REQUIRED",
    );
    assert.equal((await run("qa", undefined, stage)).code, "STAGE_OWNER_REQUIRED");
  }
  assert.equal(
    (await run("developer", initial.developerSessionKey, "BUILD_VERIFIED", false)).code,
    "STAGE_OWNER_REQUIRED",
  );
  assert.equal((await run("qa", initial.qaSessionKey, "IMPLEMENTED")).code, "STAGE_OWNER_REQUIRED");
  assert.deepEqual(await loadState(projectPath), initial);
  assert.equal((await run("qa", initial.qaSessionKey, "QA_PASSED")).code, "BUILD_NOT_VERIFIED");
  assert.equal((await run("developer", initial.developerSessionKey, "PROJECT_READY")).ok, true);

  const png = path.join(projectPath, "window.png");
  await writeFile(
    png,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMQAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  const buildPath = path.join(projectPath, "Player.exe");
  const verified = {
    ...initial,
    stage: "BUILD_VERIFIED" as const,
    buildId: "test",
    buildVerified: true,
    buildPath,
    exeSha256: "abc",
    editorViewport: "1280x720",
  };
  const diagnostic = { ...verified, qaDiagnostic: true };
  await saveState(diagnostic);
  for (const stage of ["QA_PASSED", "QA_FAILED"]) {
    const rejected = await run("qa", initial.qaSessionKey, stage);
    assert.equal(rejected.ok, false);
    assert.match(rejected.reason, /Diagnostic QA/);
  }
  assert.deepEqual(await loadState(projectPath), diagnostic);
  await saveState(verified);
  await writeFile(
    png + ".capture.json",
    JSON.stringify({
      captureMethod: "verified-client",
      pid: 123,
      windowHandle: "0xABC",
      exePath: buildPath,
      exeSha256: "abc",
      frameSha256: await sha256File(png),
    }),
  );
  const mismatch = await run("qa", initial.qaSessionKey, "QA_PASSED", true, {
    beforeScreenshot: png,
  });
  assert.equal(mismatch.code, "QA_VIEWPORT_MISMATCH");
  assert.match(mismatch.reason, /1280x720.*1x1/);
  assert.deepEqual(await loadState(projectPath), verified);
});
