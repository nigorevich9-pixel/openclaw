import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

test("the assigned manager can recover an absent product, with bounded distinct plans and no fabricated evidence", async (t) => {
  const root = await mkdtemp(path.resolve("D:/Projects", ".unity-recovery-test-"));
  const previousProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = root;
  t.after(async () => {
    if (previousProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousProfile;
    }
    await rm(root, { recursive: true, force: true });
  });
  const { recoverTool } = await import("./recover-tool.ts");
  const { inspectTool } = await import("./inspect-tool.ts");
  const { emptyState, MANAGER_UNBLOCK_LIMIT, workflowNextAction } = await import("./logic.ts");
  const { loadState, saveState, rememberSessionProject, workflowDir } = await import("./io.ts");
  const projectPath = path.join(root, "not-yet-created");
  const sessionKey = "agent:main:dashboard:recovery-test";
  const blocked = {
    ...emptyState(projectPath),
    stage: "BLOCKED" as const,
    previousStage: "NEW" as const,
    managerSessionKey: sessionKey,
    developerIncompleteRuns: 3,
    recoveryPending: true,
    recoveryReviewed: true,
    blockedReason:
      "Developer ended 3 consecutive runs without a verified milestone or build. Operator recovery required.",
  };
  await rememberSessionProject(sessionKey, projectPath);
  await saveState(blocked);
  const params = {
    projectPath,
    failureKind: "model",
    diagnosis: "Tool-call XML parsing error",
    strategy: "Short task with direct tool calls",
  };
  const manager = recoverTool({ agentId: "main", sessionKey });
  // The old inspect path cannot silently unblock, even with a recovery note.
  await inspectTool().execute("inspect", { projectPath, recoveryNote: "try another plan" });
  assert.equal((await loadState(projectPath)).stage, "BLOCKED");
  assert.match(
    JSON.stringify(
      await recoverTool({ agentId: "developer", sessionKey }).execute("denied", params),
    ),
    /Only the assigned Manager/,
  );
  assert.match(
    JSON.stringify(
      await recoverTool({ agentId: "main", sessionKey: "other" }).execute("denied", params),
    ),
    /Only the assigned Manager/,
  );
  assert.match(
    JSON.stringify(
      await manager.execute("wrong-root", { ...params, projectPath: path.join(root, "other") }),
    ),
    /Only the assigned Manager/,
  );
  await saveState({ ...blocked, developerSessionKey: "live-child" });
  assert.match(JSON.stringify(await manager.execute("active", params)), /no active child/);
  await saveState(blocked);
  assert.match(JSON.stringify(await manager.execute("recover", params)), /"ok":true/);
  let recovered = await loadState(projectPath);
  assert.equal(recovered.stage, "NEW");
  assert.equal(recovered.developerIncompleteRuns, 0);
  assert.equal(recovered.buildVerified, false);
  assert.equal(recovered.compileVerified, false);
  assert.equal(recovered.qaVerified, false);
  assert.equal(workflowNextAction(recovered), "SPAWN_DEVELOPER");
  assert.match(
    await readFile(path.join(workflowDir(projectPath), "RECOVERY_HISTORY.md"), "utf8"),
    /Tool-call XML parsing error/,
  );
  for (let i = 1; i < MANAGER_UNBLOCK_LIMIT; i++) {
    await saveState({ ...recovered, ...blocked, managerRecovery: recovered.managerRecovery });
    assert.match(
      JSON.stringify(
        await manager.execute("same", {
          ...params,
          strategy: "  SHORT TASK  with direct tool calls ",
        }),
      ),
      /already been tried/,
    );
    await manager.execute("different", { ...params, strategy: `Different plan ${i}` });
    recovered = await loadState(projectPath);
    assert.equal(recovered.stage, "NEW");
  }
  await saveState({ ...recovered, ...blocked, managerRecovery: recovered.managerRecovery });
  assert.match(
    JSON.stringify(await manager.execute("exhausted", { ...params, strategy: "yet another plan" })),
    /available recovery plan budget/,
  );
  // A QA infrastructure block at a later checkpoint preserves the exact verified build.
  await saveState({
    ...blocked,
    previousStage: "BUILD_VERIFIED",
    compileVerified: true,
    buildVerified: true,
    buildId: "build-17",
    exeSha256: "hash-17",
    buildPath: "game.exe",
    qaInfrastructureFailures: 5,
    blockedReason: "QA infrastructure failure",
  });
  await manager.execute("qa", {
    ...params,
    failureKind: "infrastructure",
    strategy: "Repair the QA capture node and test the same build",
  });
  const qa = await loadState(projectPath);
  assert.equal(qa.stage, "BUILD_VERIFIED");
  assert.equal(qa.buildVerified, true);
  assert.equal(qa.buildId, "build-17");
  assert.equal(qa.exeSha256, "hash-17");
  assert.equal(qa.qaVerified, false);
  assert.equal(qa.qaInfrastructureFailures, 0);
  assert.equal(workflowNextAction(qa), "SPAWN_QA");
});
