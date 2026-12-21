import assert from "node:assert/strict";
import test from "node:test";
import { failureHint, immediateBlockReason, observeFailure } from "./failure-policy.ts";
import {
  advance,
  operationOf,
  emptyState,
  clearAfterCompile,
  clearFixedBlocks,
  LOOP_LIMIT,
  noteFailure,
  repeatBlockReason,
  spawnBlockReason,
  type AdvanceFacts,
} from "./logic.ts";

function facts(overrides: Partial<AdvanceFacts> = {}): AdvanceFacts {
  return {
    projectExists: true,
    editorVersion: "6000.6.7f1",
    expectedEditorVersion: "6000.6.7f1",
    gitOk: true,
    sceneExists: true,
    scriptExists: true,
    compilationFailed: false,
    compileErrors: [],
    testsPassed: 1,
    testsFailed: 0,
    screenshotExists: true,
    screenshotNewerThanScene: true,
    playModeInvokesOnClick: false,
    headSha: "abc123",
    worktreeDirty: false,
    exeExists: true,
    dataExists: true,
    exeSize: 10,
    exeNewerThanCommit: true,
    exeSha256: "hash",
    buildResult: "Succeeded",
    buildId: "build-1",
    beforeExists: true,
    afterExists: true,
    screenshotsDiffer: true,
    screenshotsNewerThanExe: true,
    ...overrides,
  };
}

test("a missing executable cannot verify a build", () => {
  const state = { ...emptyState("D:\\game"), stage: "COMMITTED" as const, commitSha: "abc123" };
  const result = advance(
    state,
    { stage: "BUILD_VERIFIED" },
    facts({ exeExists: false, exeSize: 0, dataExists: false }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.state.buildVerified, false);
  assert.match(result.reason, /exe/);
});

test("the fifth identical compiler error escalates but permits diagnostic recovery", () => {
  let state = emptyState("D:\\game");
  const failure = observeFailure(
    "exec",
    "error CS0246 Assets\\Tests\\PlayMode\\CookieClickerPlayModeTests.cs UnityTest",
    "unity command build run",
  );
  assert.equal(failure?.file, "Assets/Tests/PlayMode/CookieClickerPlayModeTests.cs");
  const doubled = observeFailure("exec", "error CS0117 Assets\\\\Editor\\\\Setup.cs", "unity");
  assert.equal(doubled?.file, "Assets/Editor/Setup.cs");
  let blocked = false;
  for (let i = 0; i < LOOP_LIMIT; i += 1) {
    const noted = noteFailure(state, failure, 10);
    state = noted.state;
    blocked = noted.blocked;
  }
  assert.equal(blocked, true);
  assert.equal(state.stage, "BLOCKED");
  assert.equal(repeatBlockReason(state, "exec", "unity command script recompile_status"), null);
  assert.ok(state.blockedReason);
  assert.equal(observeFailure("exec", state.blockedReason), null);
  assert.equal(clearFixedBlocks(state, { [failure.file]: 11 }).stage, "NEW");
  const recovered = advance(state, { stage: "COMPILED" }, facts());
  assert.equal(recovered.ok, true);
  assert.equal(recovered.state.blockedFingerprints.length, 0);
  assert.equal(recovered.state.lastError, undefined);
});

test("spawn without agentId is rejected, QA can inspect incomplete build state", () => {
  assert.match(spawnBlockReason(undefined, "IMPLEMENTED") ?? "", /agentId/);
  assert.equal(spawnBlockReason("qa", "COMPILED"), null);
  assert.equal(spawnBlockReason("qa", "BUILD_VERIFIED"), null);
  assert.equal(spawnBlockReason("developer", "IMPLEMENTED"), null);
  assert.match(spawnBlockReason("developer", "IMPLEMENTED", true) ?? "", /already bound/);
});

test("inline eval, batchmode, and raw project creation are blocked immediately", () => {
  assert.match(
    immediateBlockReason("unity command script eval 'Setup();'") ?? "",
    /unity_execute_script/,
  );
  assert.equal(
    immediateBlockReason("unity command script eval --file .openclaw/eval/run.cs"),
    null,
  );
  assert.match(immediateBlockReason("unity -batchmode -projectPath D:\\game") ?? "", /-batchmode/);
  assert.match(
    immediateBlockReason("unity projects create Game --output-dir D:\\Projects") ?? "",
    /unity_create_project/,
  );
  assert.match(immediateBlockReason("powershell -Command SendInput") ?? "", /game-window grant/);
});

test("static editor evidence requires no artificial interaction tests", () => {
  let state = emptyState("D:\\game");
  for (const stage of ["PROJECT_READY", "IMPLEMENTED", "COMPILED"] as const) {
    const stepped = advance(state, { stage, scenePath: "a", scriptPath: "b" }, facts());
    assert.equal(stepped.ok, true, stepped.reason);
    state = stepped.state;
  }
  const result = advance(
    state,
    { stage: "EDITOR_VERIFIED", screenshotPath: "Logs\\shot.png" },
    facts({ playModeInvokesOnClick: true, testsPassed: 0 }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.state.editorVerified, true);
});

test("QA failure returns to implementation and a later build wakes QA", () => {
  const built = {
    ...emptyState("D:\\game"),
    stage: "BUILD_VERIFIED" as const,
    commitSha: "abc123",
    exeSha256: "hash",
    buildVerified: true,
  };
  const failed = advance(
    built,
    { stage: "QA_PASSED", passed: false, defect: "score stayed 0" },
    facts(),
  );
  assert.equal(failed.ok, true);
  assert.equal(failed.state.stage, "IMPLEMENTED");
  assert.equal(failed.state.buildVerified, false);
  assert.equal(failed.wake, "developer");
  let state = failed.state;
  for (const stage of ["COMPILED", "EDITOR_VERIFIED", "COMMITTED"] as const) {
    const stepped = advance(state, { stage }, facts());
    assert.equal(stepped.ok, true, stepped.reason);
    state = stepped.state;
  }
  const rebuilt = advance(state, { stage: "BUILD_VERIFIED" }, facts());
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.wake, "qa");
});

test("static QA can pass with one current screenshot, no score increment", () => {
  const built = advance(emptyState("game"), { stage: "BUILD_VERIFIED" }, facts());
  assert.equal(built.ok, true);
  const result = advance(
    built.state,
    { stage: "QA_PASSED", passed: true, beforeScreenshot: "shot.png" },
    facts({ afterExists: false, screenshotsDiffer: false }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.state.qaVerified, true);
  assert.equal(
    advance(
      built.state,
      { stage: "QA_PASSED", passed: true, scoreBefore: 0, scoreAfter: 0 },
      facts(),
    ).ok,
    false,
  );
  assert.equal(
    advance(built.state, { stage: "QA_PASSED", passed: true }, facts({ beforeExists: false })).ok,
    false,
  );
  assert.equal(
    advance(built.state, { stage: "QA_PASSED", passed: true }, facts({ worktreeDirty: true })).ok,
    false,
  );
});
test("clean compile clears stale nameless blocks", () => {
  let state = emptyState("game");
  for (let i = 0; i < 5; i++) {
    state = noteFailure(state, { toolName: "exec", code: "CS0103" }).state;
  }
  assert.equal(state.stage, "BLOCKED");
  assert.equal(clearAfterCompile(state).stage, "COMPILED");
  assert.deepEqual(clearAfterCompile(state).failures, []);
});

test("nightly errors are recognized and carry concrete recipes", () => {
  const cases: Array<[string, string]> = [
    ["Error: EDITOR_NOT_READY", "EDITOR_NOT_READY"],
    ["Error: Pipeline instance not found", "PIPELINE_UNAVAILABLE"],
    ["error: script eval did not complete within its 120 s timeout", "SCRIPT_TIMEOUT"],
    ["recompile status unavailable", "COMPILE_STATUS_UNAVAILABLE"],
    ["Assets/Scripts/SetupRunner.cs(14,54): error CS1503: argument mismatch", "CS1503"],
    ["error CS8805: top-level statements", "CS8805"],
    ["error CS0029: invalid conversion", "CS0029"],
    ["error CS9999: future diagnostic", "CS9999"],
  ];
  for (const [message, code] of cases) {
    assert.equal(observeFailure("unity_execute_script", message)?.code, code);
    assert.ok(failureHint(code).length > 20);
  }
  assert.match(failureHint("CS1503"), /NewSceneSetup.EmptyScene, NewSceneMode.Single/);
});

test("five repeated deferred eval failures block only the failed operation", () => {
  let state = emptyState("D:\\game");
  const command =
    'dispatch_action {"id":"unity_execute_script","args":{"code":"SetupRunner.Run();"}}';
  const failure = observeFailure("dispatch_action", "Error: EDITOR_NOT_READY", command)!;
  for (let i = 1; i <= 5; i++) {
    const noted = noteFailure(state, failure);
    state = noted.state;
    assert.equal(noted.blocked, i === 5);
  }
  assert.equal(operationOf("dispatch_action", command), "script_eval");
  assert.match(repeatBlockReason(state, "dispatch_action", command) ?? "", /EDITOR_NOT_READY/);
  assert.equal(repeatBlockReason(state, "exec", "unity command script recompile_status"), null);
  assert.equal(repeatBlockReason(state, "edit", "edit source"), null);
  assert.equal(repeatBlockReason(state, "unity_build_windows"), null);
});

test("only accepted QA clears the previous infrastructure error", () => {
  const built = advance(emptyState("game"), { stage: "BUILD_VERIFIED" }, facts());
  const state = { ...built.state, lastError: "COMPUTER_STALE_OBSERVATION" };
  const request = { stage: "QA_PASSED" as const, passed: true, beforeScreenshot: "shot.png" };
  const rejected = advance(state, request, facts({ beforeExists: false }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.state.lastError, state.lastError);
  const accepted = advance(rejected.state, request, facts());
  assert.equal(accepted.ok, true);
  assert.equal(accepted.state.lastError, undefined);
});

test("QA pass accepts a later non-source commit and still rejects Unity source drift", () => {
  const built = advance(emptyState("game"), { stage: "BUILD_VERIFIED" }, facts());
  assert.equal(built.ok, true);
  const request = {
    stage: "QA_PASSED" as const,
    passed: true,
    beforeScreenshot: "shot.png",
    buildId: "build-1",
  };
  const cleanup = { worktreeDirty: true, editorCleanupOnly: true };
  assert.equal(advance(built.state, request, facts(cleanup)).ok, true);
  assert.equal(
    advance(
      built.state,
      request,
      facts({ ...cleanup, headSha: "other", sourceMatchesBuildCommit: true }),
    ).ok,
    false,
  );
  const passed = advance(
    built.state,
    request,
    facts({
      headSha: "progress-only",
      sourceMatchesBuildCommit: true,
      afterExists: false,
      screenshotsDiffer: false,
    }),
  );
  assert.equal(passed.ok, true, passed.reason);
  assert.equal(passed.state.qaVerified, true);
  assert.equal(passed.state.commitSha, "abc123");
  const drifted = advance(
    built.state,
    request,
    facts({ headSha: "source-changed", sourceMatchesBuildCommit: false }),
  );
  assert.equal(drifted.ok, false);
  assert.match(drifted.reason, /Do not checkout or reset/);
  assert.equal(
    advance(
      built.state,
      request,
      facts({ headSha: "progress-only", sourceMatchesBuildCommit: true, worktreeDirty: true }),
    ).ok,
    false,
  );
});

test("negative QA verdict for exact tested build survives README commit and rejects stale build ID", () => {
  const state = {
    ...emptyState("game"),
    buildVerified: true,
    buildId: "build-1",
    buildPath: "game.exe",
    commitSha: "abc123",
    exeSha256: "hash",
  };
  const stale = {
    stage: "BUILD_VERIFIED" as const,
    passed: false,
    buildId: "old",
    defect: "black screen",
  };
  assert.equal(advance(state, stale, facts()).ok, false);
  const failed = advance(
    state,
    { ...stale, buildId: "build-1" },
    facts({ headSha: "readme", exeNewerThanCommit: false }),
  );
  assert.equal(failed.ok, true);
  assert.equal(failed.state.qaFailed, true);
  assert.equal(failed.state.buildVerified, false);
  assert.equal(failed.state.failedBuild?.id, "build-1");
  assert.equal(failed.state.failedBuild?.commit, "abc123");
});

test("interactive build requires fresh committed editor evidence, and QA cannot omit interaction", () => {
  const state = { ...emptyState("game"), interactiveRequired: true, scoreRequired: true };
  const request = {
    stage: "EDITOR_VERIFIED" as const,
    interactionEvidence: "Clicked target, score increased; empty click unchanged",
    scoreBefore: 0,
    scoreAfter: 1,
  };
  assert.equal(advance(state, { stage: "BUILD_VERIFIED" }, facts()).ok, false);
  assert.equal(advance(state, request, facts({ editorScreenshotsFresh: false })).ok, false);
  assert.equal(
    advance(state, request, facts({ editorScreenshotsFresh: true, worktreeDirty: true })).ok,
    false,
  );
  const checked = advance(state, request, facts({ editorScreenshotsFresh: true }));
  assert.equal(checked.ok, true);
  assert.equal(
    advance(checked.state, { stage: "BUILD_VERIFIED" }, facts({ headSha: "changed" })).ok,
    false,
  );
  const built = advance(checked.state, { stage: "BUILD_VERIFIED" }, facts());
  assert.equal(built.ok, true);
  assert.equal(advance(built.state, { stage: "QA_PASSED", passed: true }, facts()).ok, false);
  assert.equal(
    advance(built.state, { ...request, stage: "QA_PASSED", passed: true }, facts()).ok,
    true,
  );
});

test("a static visual build requires the checked scene and screenshot from this HEAD", () => {
  const state = { ...emptyState("game"), visualRequired: true };
  const request = {
    stage: "EDITOR_VERIFIED" as const,
    scenePath: "Assets/Main.unity",
    screenshotPath: "Logs/game.png",
    visualEvidence: "Red square and title visible",
  };
  assert.equal(advance(state, { stage: "BUILD_VERIFIED" }, facts()).ok, false);
  const stale = advance(state, request, facts({ screenshotNewerThanHead: false }));
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /predates the latest Unity source commit/);
  assert.match(advance(state, request, facts({ worktreeDirty: true })).reason, /git status/);
  assert.match(
    advance(state, request, facts({ screenshotExists: false })).reason,
    /existing screenshot/,
  );
  const observed = advance(state, request, facts({ screenshotNewerThanHead: true }));
  assert.equal(observed.ok, true);
  assert.equal(advance(observed.state, { stage: "BUILD_VERIFIED" }, facts()).ok, true);
  assert.equal(
    advance(observed.state, { stage: "BUILD_VERIFIED" }, facts({ headSha: "other" })).ok,
    false,
  );
  const failed = advance(
    observed.state,
    { ...request, passed: false, defect: "Missing title" },
    facts(),
  );
  assert.equal(failed.state.editorVerified, false);
  assert.match(failed.state.lastVisualObservation ?? "", /Missing title/);
});

test("an honest passed=false editor record stays honest but preserves its inspection evidence", () => {
  const state = { ...emptyState("game"), visualRequired: true };
  const request = {
    stage: "EDITOR_VERIFIED" as const,
    scenePath: "Assets/Main.unity",
    screenshotPath: "Logs/game.png",
    visualEvidence: "Red square visible",
    passed: false,
    defect: "Environment blocked the input probe",
  };
  const failed = advance(state, request, facts({ headSha: "head-1" }));
  assert.equal(failed.ok, true);
  assert.equal(failed.state.stage, "IMPLEMENTED");
  // The verdict stays honest: no fake editor verification.
  assert.equal(failed.state.editorVerified, false);
  assert.equal(failed.state.editorVerifiedHead, undefined);
  // The inspection evidence is preserved for the build gate's viewport fallback.
  assert.equal(failed.state.editorFailedRecord?.head, "head-1");
  assert.equal(failed.state.editorFailedRecord?.scenePath, "Assets/Main.unity");
  assert.equal(failed.state.lastEditorFrame, "Logs/game.png");
  assert.match(failed.state.lastVisualObservation ?? "", /Environment blocked the input probe/);
});

test("wrong editor version cannot advance compilation or project readiness", () => {
  for (const stage of ["PROJECT_READY", "COMPILED"] as const) {
    const result = advance(
      emptyState("D:/Projects/Game"),
      { stage },
      facts({ editorVersion: "2023.2.15f1" }),
    );
    assert.equal(result.ok, false);
    assert.match(result.reason, /UNITY_VERSION_MISMATCH/);
  }
});
