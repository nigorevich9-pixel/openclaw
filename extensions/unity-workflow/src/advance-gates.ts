import type { AdvanceFacts, AdvanceRequest, WorkflowState } from "./logic.js";

// Advance gate rules extracted from logic.ts (line-cap ratchet, ticket cfe91466f5826291):
// the per-stage rejection checks and the QA build-identity probe.

export function qaBuildProblem(state: WorkflowState, facts: AdvanceFacts) {
  if (!state.buildVerified || !facts.exeSha256 || facts.exeSha256 !== state.exeSha256) {
    return {
      code: "EXE_HASH_MISMATCH",
      message: "The exe hash does not match the verified build.",
    };
  }
  // A later commit that does not change Assets, Packages, or ProjectSettings still matches the built player.
  if (facts.worktreeDirty && !(facts.editorCleanupOnly && facts.headSha === state.commitSha)) {
    return {
      code: "UNITY_SOURCE_DIRTY",
      message:
        "Uncommitted Unity source changes. Manager/Developer must inspect git status --short -- Assets Packages ProjectSettings and rebuild if source changed. QA must not modify Git.",
    };
  }
  if (
    !facts.headSha ||
    !state.commitSha ||
    (facts.headSha !== state.commitSha && facts.sourceMatchesBuildCommit !== true)
  ) {
    return {
      code: "UNITY_SOURCE_CHANGED",
      message:
        "Unity source at HEAD does not match the verified build. Do not checkout or reset the repository to the build commit. Rebuild from the current Assets, Packages and ProjectSettings.",
    };
  }
  return null;
}

export function reject(
  request: AdvanceRequest,
  facts: AdvanceFacts,
  state: WorkflowState,
): string | null {
  if (!facts.projectExists) {
    return "Project directory does not exist.";
  }
  switch (request.stage) {
    case "PROJECT_READY":
      if (!facts.gitOk) {
        return "git rev-parse failed. Initialize a local repository before PROJECT_READY.";
      }
      return null;
    case "IMPLEMENTED":
      if (!facts.sceneExists) {
        return "IMPLEMENTED requires an existing scene file.";
      }
      return null;
    case "COMPILED":
      if (facts.compilationFailed || facts.compileErrors.length > 0) {
        return `Compilation failed: ${facts.compileErrors.join("; ") || "compiler reported errors"}`;
      }
      return null;
    case "EDITOR_VERIFIED":
      if (state.visualRequired) {
        if (!request.scenePath || !facts.sceneExists) {
          return "EDITOR_VERIFIED: scenePath must identify an existing saved startup scene.";
        }
        if (!facts.headSha || facts.worktreeDirty) {
          return "EDITOR_VERIFIED: commit intended Assets, Packages and ProjectSettings first; inspect git status --short -- Assets Packages ProjectSettings.";
        }
        if (!(request.visualEvidence ?? request.interactionEvidence)?.trim()) {
          return "EDITOR_VERIFIED: supply visualEvidence describing each requested visible element.";
        }
      }
      if (!facts.screenshotExists) {
        return "EDITOR_VERIFIED: screenshotPath must identify an existing screenshot inside the project.";
      }
      if (!facts.screenshotNewerThanScene) {
        return "EDITOR_VERIFIED: screenshot predates the saved scene; reopen it and capture a fresh Game View.";
      }
      if (state.visualRequired && !facts.screenshotNewerThanHead) {
        return "EDITOR_VERIFIED: screenshot predates the latest Unity source commit; capture a new Game View after committing, then retry with the new screenshotPath.";
      }
      if (state.interactiveRequired) {
        if (
          !facts.headSha ||
          facts.worktreeDirty ||
          !facts.editorScreenshotsFresh ||
          !facts.beforeExists ||
          !facts.afterExists ||
          !facts.screenshotsDiffer ||
          !request.interactionEvidence?.trim()
        ) {
          return "Interactive self-test requires committed source, fresh distinct before/after Game View screenshots and actual input observations.";
        }
        if (
          state.scoreRequired &&
          (request.scoreBefore === undefined || request.scoreAfter !== request.scoreBefore + 1)
        ) {
          return "Score self-test requires observed score +1.";
        }
      }
      return null;
    case "COMMITTED":
      if (!facts.headSha) {
        return "No git HEAD.";
      }
      if (facts.worktreeDirty) {
        return "Source files are still dirty. Commit the scene and scripts first.";
      }
      return null;
    case "BUILD_VERIFIED":
      if (
        (state.visualRequired || state.interactiveRequired) &&
        (!state.editorVerified ||
          state.editorVerifiedHead !== facts.headSha ||
          (state.visualRequired && !state.verifiedScenePath))
      ) {
        return "EDITOR_VERIFIED required for the saved startup scene on this commit before build.";
      }
      if (facts.buildResult !== "Succeeded") {
        return `Build result is ${facts.buildResult ?? "missing"}, not Succeeded.`;
      }
      if (!facts.exeExists || facts.exeSize <= 0 || !facts.dataExists) {
        return "Windows build requires a non-empty exe and its _Data directory.";
      }
      if (!facts.exeNewerThanCommit || !facts.exeSha256) {
        return "BUILD_VERIFIED: EXE predates the latest Unity source commit or has no hash. Call unity_build_windows on the current verified source; do not register an older EXE.";
      }
      if (!facts.headSha || facts.worktreeDirty) {
        return "Commit source changes before verifying the build.";
      }
      return null;
    case "QA_PASSED": {
      if (request.passed !== true) {
        return "QA_PASSED requires passed=true, or passed=false with a defect.";
      }
      const problem = qaBuildProblem(state, facts);
      if (problem) {
        return problem.message;
      }
      if (request.buildId && request.buildId !== state.buildId) {
        return "QA buildId mismatch.";
      }
      if (
        state.interactiveRequired &&
        (!state.editorVerified || state.editorVerifiedHead !== state.commitSha)
      ) {
        return "Interactive build lacks matching editor self-test.";
      }
      if (
        state.interactiveRequired &&
        (!request.interactionEvidence?.trim() ||
          !facts.beforeExists ||
          !facts.afterExists ||
          !facts.screenshotsDiffer ||
          !facts.screenshotsNewerThanExe)
      ) {
        return "Interactive QA requires actual input observations and two fresh distinct screenshots.";
      }
      if (state.scoreRequired && request.scoreBefore === undefined) {
        return "QA score evidence is required.";
      }
      // Static visual tasks need one fresh screenshot.
      if (request.scoreBefore !== undefined || request.scoreAfter !== undefined) {
        if (
          request.scoreBefore === undefined ||
          request.scoreAfter !== request.scoreBefore + 1 ||
          !facts.beforeExists ||
          !facts.afterExists ||
          !facts.screenshotsDiffer ||
          !facts.screenshotsNewerThanExe
        ) {
          return "Interactive score evidence requires two fresh screenshots and score +1.";
        }
      } else if (!facts.beforeExists || !facts.screenshotsNewerThanExe) {
        return "QA requires a fresh screenshot of the running build (beforeScreenshot).";
      }
      return null;
    }
    default:
      return `Unknown stage ${request.stage}.`;
  }
}
