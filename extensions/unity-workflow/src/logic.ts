import { failureHint, type ObservedFailure } from "./failure-policy.js";

export const STAGES = [
  "PROJECT_READY",
  "IMPLEMENTED",
  "COMPILED",
  "EDITOR_VERIFIED",
  "COMMITTED",
  "BUILD_VERIFIED",
  "QA_PASSED",
] as const;

export type Stage = (typeof STAGES)[number];

export const LOOP_LIMIT = 5;
export const DEVELOPER_NO_PROGRESS_LIMIT = 3;
export const MANAGER_UNBLOCK_LIMIT = 1;

export type FailureRecord = {
  fingerprint: string;
  code: string;
  file?: string;
  count: number;
  command?: string;
  fileMtimeMs?: number;
};

export type WorkflowState = {
  version: 1;
  projectPath: string;
  stage: Stage | "NEW" | "BLOCKED";
  previousStage?: Stage | "NEW";
  blockedReason?: string;
  commitSha?: string;
  buildId?: string;
  buildPending?: boolean;
  buildSourceHead?: string;
  buildPath?: string;
  exeSha256?: string;
  compileVerified: boolean;
  buildVerified: boolean;
  qaVerified: boolean;
  qaFailed: boolean;
  lastError?: string;
  failedFile?: string;
  consecutiveFailures: number;
  failures: FailureRecord[];
  blockedFingerprints: string[];
  managerSessionKey?: string;
  developerSessionKey?: string;
  developerSpawned?: boolean;
  developerRunId?: string;
  developerLastActivity?: string;
  developerLastProgress?: string;
  developerMilestones?: string[];
  visualRequired?: boolean;
  verifiedScenePath?: string;
  lastVisualObservation?: string;
  lastEditorFrame?: string;
  editorViewport?: string;
  qaRunId?: string;
  qaDiagnostic?: boolean;
  qaInfrastructureFailures?: number;
  qaRejectionCode?: string;
  qaRejectionCount?: number;
  qaFrame?: string;
  interactiveRequired?: boolean;
  scoreRequired?: boolean;
  editorVerifiedHead?: string;
  /**
   * Honest EDITOR_VERIFIED passed=false evidence (ticket cfe91466f5826291):
   * the head and scene of the failed inspection plus the frame kept in
   * lastEditorFrame. Used by the build gate to resolve the Game View
   * viewport; never used to fake editorVerified.
   */
  editorFailedRecord?: { head: string; scenePath: string };
  editorEvidence?: string;
  failedBuild?: { id?: string; path?: string; commit?: string; hash?: string; defect: string };
  buildSceneHashes?: Record<string, string>;
  buildWarning?: string;
  developerStallReason?: string;
  recoveryPending?: boolean;
  recoveryReviewed?: boolean;
  lastChildOutcome?: string;
  lastDeveloperWorkOutcome?: "INCOMPLETE" | "BUILD_VERIFIED";
  developerIncompleteRuns?: number;
  managerRecovery?: {
    checkpoint: Stage | "NEW";
    attempts: { failureKind: string; diagnosis: string; strategy: string }[];
  };
  editorVerified?: boolean;
  qaSessionKey?: string;
  updatedAt: string;
};

/** The runtime outcome is not the product outcome. Derive the next operation from evidence. */
export function workflowNextAction(state: WorkflowState) {
  if (state.developerSessionKey || state.qaSessionKey) {
    return "WAIT_FOR_CHILD";
  }
  if (state.stage === "BLOCKED") {
    return "BLOCKED";
  }
  if (state.qaVerified) {
    return "REPORT_SUCCESS";
  }
  if (state.buildVerified) {
    return "SPAWN_QA";
  }
  if (state.recoveryPending && !state.recoveryReviewed) {
    return "INSPECT_RECOVERY";
  }
  return "SPAWN_DEVELOPER";
}

export function canManagerRecover(state: WorkflowState): boolean {
  return Boolean(
    state.stage === "BLOCKED" &&
    state.blockedReason &&
    !state.developerSessionKey &&
    !state.qaSessionKey &&
    !state.qaVerified &&
    (state.managerRecovery?.checkpoint !== (state.previousStage ?? "NEW") ||
      state.managerRecovery.attempts.length < MANAGER_UNBLOCK_LIMIT),
  );
}

export function workflowNextInstruction(state: WorkflowState): string {
  const inspect = `dispatch_action ${JSON.stringify({ id: "workflow_inspect", args: { projectPath: state.projectPath } })}`;
  const task =
    state.buildPending && state.buildId
      ? `Continue the existing Unity build by calling unity_build_windows with ${JSON.stringify({ projectPath: state.projectPath, buildId: state.buildId })}.`
      : `Inspect existing work in ${state.projectPath}; initialize this exact root only if absent. Complete missing acceptance criteria, verify the actual saved scene and register the verified build; never recreate existing work.`;
  const developer = `dispatch_action ${JSON.stringify({ id: "sessions_spawn", args: { agentId: "developer", mode: "run", task } })}`;
  switch (workflowNextAction(state)) {
    case "WAIT_FOR_CHILD":
      return "A child is active. Use sessions_yield or the child completion event; never busy-poll.";
    case "BLOCKED": {
      // Old persisted blocks are still recoverable; supersede the obsolete operator-only instruction.
      const reason = (state.blockedReason ?? "Workflow is blocked.").replace(
        /\s*Operator recovery required\.?$/i,
        "",
      );
      return `${reason} ${canManagerRecover(state) ? `Manager: inspect prior runs and RECOVERY_HISTORY.md, then call workflow_recover for ${state.projectPath} with failureKind, factual diagnosis and a genuinely changed strategy. Follow its next instruction; do not mark unverified work successful.` : "No safe automatic recovery is available; report the concrete blocker."}`;
    }
    case "REPORT_SUCCESS":
      return "Report only the exact QA-approved build receipt.";
    case "SPAWN_QA":
      return `No child is active. Delegate independent QA now using dispatch_action ${JSON.stringify({ id: "sessions_spawn", args: { agentId: "qa", mode: "run", task: `Verify the exact build ${state.buildPath} (ID ${state.buildId}) against the acceptance criteria; record QA_PASSED or QA_FAILED.` } })}.`;
    case "INSPECT_RECOVERY":
      return `Developer ended without a verified build. No child is active; do not wait. Call ${inspect} to record recovery, then ${developer}.`;
    case "SPAWN_DEVELOPER":
      return `No verified build and no active child. Do not wait for Developer or QA. Write acceptance criteria if absent, then call ${developer}.`;
  }
}

export type AdvanceRequest = {
  stage: Stage;
  scenePath?: string;
  scriptPath?: string;
  screenshotPath?: string;
  beforeScreenshot?: string;
  afterScreenshot?: string;
  scoreBefore?: number;
  scoreAfter?: number;
  passed?: boolean;
  defect?: string;
  buildId?: string;
  interactionEvidence?: string;
  visualEvidence?: string;
};

export type AdvanceFacts = {
  projectExists: boolean;
  editorVersion?: string;
  expectedEditorVersion: string;
  gitOk: boolean;
  sceneExists: boolean;
  scriptExists: boolean;
  compilationFailed: boolean;
  compileErrors: string[];
  testsPassed: number;
  testsFailed: number;
  screenshotExists: boolean;
  screenshotNewerThanScene: boolean;
  screenshotNewerThanHead?: boolean;
  playModeInvokesOnClick: boolean;
  headSha?: string;
  /** True when Assets, Packages and ProjectSettings match the verified build commit. */
  sourceMatchesBuildCommit?: boolean;
  worktreeDirty: boolean;
  editorCleanupOnly?: boolean;
  exeExists: boolean;
  dataExists: boolean;
  exeSize: number;
  exeNewerThanCommit: boolean;
  exeSha256?: string;
  buildResult?: string;
  buildId?: string;
  beforeExists: boolean;
  afterExists: boolean;
  screenshotsDiffer: boolean;
  screenshotsNewerThanExe: boolean;
  editorScreenshotsFresh?: boolean;
};

export function emptyState(projectPath: string): WorkflowState {
  return {
    version: 1,
    projectPath,
    stage: "NEW",
    compileVerified: false,
    buildVerified: false,
    qaVerified: false,
    qaFailed: false,
    consecutiveFailures: 0,
    failures: [],
    blockedFingerprints: [],
    updatedAt: new Date().toISOString(),
  };
}

export function fingerprintOf(failure: ObservedFailure): string {
  return `${/^CS\d+/.test(failure.code) ? "compile" : operationOf(failure.toolName, failure.command ?? "")}|${failure.code}|${failure.file ?? ""}`;
}

export function noteFailure(
  state: WorkflowState,
  failure: ObservedFailure,
  fileMtimeMs?: number,
): { state: WorkflowState; blocked: boolean } {
  const fingerprint = fingerprintOf(failure);
  const next: WorkflowState = {
    ...state,
    failures: state.failures.map((item) => ({ ...item })),
    blockedFingerprints: [...state.blockedFingerprints],
    updatedAt: new Date().toISOString(),
  };
  let record = next.failures.find((item) => item.fingerprint === fingerprint);
  if (!record) {
    record = {
      fingerprint,
      code: failure.code,
      file: failure.file,
      count: 0,
      command: failure.command,
    };
    next.failures.push(record);
  }
  if (
    fileMtimeMs !== undefined &&
    record.fileMtimeMs !== undefined &&
    fileMtimeMs !== record.fileMtimeMs
  ) {
    record.count = 0;
    next.blockedFingerprints = next.blockedFingerprints.filter((item) => item !== fingerprint);
  }
  record.count += 1;
  record.command = failure.command ?? record.command;
  record.file = failure.file ?? record.file;
  if (fileMtimeMs !== undefined) {
    record.fileMtimeMs = fileMtimeMs;
  }
  next.consecutiveFailures = record.count;
  next.lastError = failure.code;
  if (/^CS\d+/.test(failure.code)) {
    next.compileVerified = false;
    next.editorVerified = false;
    next.editorVerifiedHead = undefined;
    next.buildVerified = false;
    next.qaVerified = false;
  }
  next.failedFile = record.file;
  if (record.count < LOOP_LIMIT || next.blockedFingerprints.includes(fingerprint)) {
    return { state: next, blocked: false };
  }
  next.blockedFingerprints.push(fingerprint);
  next.previousStage = next.stage === "BLOCKED" ? next.previousStage : stageOrNew(next.stage);
  next.stage = "BLOCKED";
  next.blockedReason = `Blocked ${failure.code}${record.file ? ` in ${record.file}` : ""} after ${LOOP_LIMIT} identical failures.`;
  return { state: next, blocked: true };
}

function stageOrNew(stage: WorkflowState["stage"]): Stage | "NEW" {
  return stage === "BLOCKED" ? "NEW" : stage;
}

export function clearFixedBlocks(
  state: WorkflowState,
  mtimes: Record<string, number | undefined>,
): WorkflowState {
  const stillBlocked = state.blockedFingerprints.filter((fingerprint) => {
    const record = state.failures.find((item) => item.fingerprint === fingerprint);
    if (!record?.file || record.fileMtimeMs === undefined) {
      return true;
    }
    const current = mtimes[record.file];
    return current !== undefined && current <= record.fileMtimeMs;
  });
  if (stillBlocked.length === state.blockedFingerprints.length) {
    return state;
  }
  const removed = new Set(state.blockedFingerprints.filter((item) => !stillBlocked.includes(item)));
  return {
    ...state,
    blockedFingerprints: stillBlocked,
    failures: state.failures.map((item) =>
      removed.has(item.fingerprint) ? { ...item, count: 0 } : item,
    ),
    stage: stillBlocked.length === 0 ? (state.previousStage ?? "NEW") : "BLOCKED",
    blockedReason: stillBlocked.length === 0 ? undefined : state.blockedReason,
    updatedAt: new Date().toISOString(),
  };
}

export function operationOf(toolName: string, command = ""): string {
  const direct = (name: string) =>
    (
      {
        unity_execute_script: "script_eval",
        unity_build_windows: "build",
        unity_create_project: "create",
      } as Record<string, string>
    )[name];
  if (direct(toolName)) return direct(toolName)!;
  if (toolName === "dispatch_action") {
    try {
      const params = JSON.parse(command.slice(command.indexOf("{"))) as { id?: string };
      return direct(params.id?.split(":").pop() ?? "") ?? toolName;
    } catch {
      return toolName;
    }
  }
  if (toolName !== "exec") return toolName;
  if (!/\bunity(?:\.exe)?\b/i.test(command)) return toolName;
  if (/script\s+eval/i.test(command)) return "script_eval";
  if (/build\s+run/i.test(command)) return "build";
  if (/script\s+recompile_status/i.test(command)) return "compile_status";
  if (/script\s+recompile/i.test(command)) return "recompile";
  if (/projects\s+create/i.test(command)) return "create";
  return toolName;
}

export function repeatBlockReason(
  state: WorkflowState,
  toolName: string,
  command = "",
): string | null {
  const op = operationOf(toolName, command);
  // Status, logs and edits remain available for recovery.
  if (!["script_eval", "build", "recompile", "create"].includes(op)) return null;
  const blocked = state.failures.find((r) => {
    if (!state.blockedFingerprints.includes(r.fingerprint)) return false;
    if (/^CS\d+/.test(r.code))
      return r.file
        ? ["build", "recompile", "script_eval"].includes(op)
        : op === "script_eval" && r.command === command;
    return r.fingerprint.startsWith(`${op}|`) || (op === "build" && /^BUILD_/.test(r.code));
  });
  return blocked
    ? `Repeated ${blocked.code} is blocked after ${LOOP_LIMIT} failures. ${failureHint(blocked.code)} Inspect/fix the cause; Manager must record recovery before retrying.`
    : null;
}

export function clearAfterCompile(state: WorkflowState): WorkflowState {
  return touch({
    ...state,
    stage:
      state.buildVerified && (state.stage === "BUILD_VERIFIED" || state.stage === "QA_PASSED")
        ? state.stage
        : "COMPILED",
    compileVerified: true,
    previousStage: undefined,
    blockedReason: undefined,
    blockedFingerprints: [],
    failures: [],
    consecutiveFailures: 0,
    lastError: undefined,
    failedFile: undefined,
  });
}

export function spawnBlockReason(
  agentId: string | undefined,
  _stage: WorkflowState["stage"] | undefined,
  developerAlreadySpawned = false,
): string | null {
  if (agentId !== "developer" && agentId !== "qa") {
    return 'sessions_spawn requires agentId set to developer or qa. Example {"agentId":"developer","mode":"run","task":"Implement missing acceptance criteria"}.';
  }
  if (agentId === "developer" && developerAlreadySpawned) {
    return "A developer is already bound to this project. Continue that session instead of spawning another.";
  }
  // QA may inspect existing output even when diagnostic stages are incomplete.
  return null;
}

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

export function advance(
  state: WorkflowState,
  request: AdvanceRequest,
  facts: AdvanceFacts,
): { ok: boolean; state: WorkflowState; reason: string; wake?: "developer" | "qa" | "manager" } {
  if (facts.editorVersion !== facts.expectedEditorVersion) {
    return {
      ok: false,
      state,
      reason: `UNITY_VERSION_MISMATCH: Editor version is ${facts.editorVersion ?? "missing"}, expected ${facts.expectedEditorVersion}.`,
    };
  }
  if (request.stage === "EDITOR_VERIFIED" && request.passed === false) {
    if (!request.defect?.trim() || !facts.screenshotExists || !facts.sceneExists) {
      return {
        ok: false,
        state,
        reason: "Record the observed defect, scenePath and screenshotPath.",
      };
    }
    const lastVisualObservation = `${request.scenePath} | ${request.screenshotPath} | ${request.defect.slice(0, 1200)}`;
    return {
      ok: true,
      reason: "Visual defect recorded; fix and inspect a new frame.",
      state: touch({
        ...state,
        stage: "IMPLEMENTED",
        editorVerified: false,
        editorVerifiedHead: undefined,
        buildVerified: false,
        qaVerified: false,
        lastVisualObservation,
        // Ticket cfe91466f5826291: the honest failed record keeps its
        // inspection evidence (head + scene + frame) so the build gate can
        // resolve the Game View viewport from the recorded PNG instead of
        // blocking machine-side. The verdict itself stays honest:
        // editorVerified remains false and QA gates still require a
        // matching editor self-test.
        lastEditorFrame: request.screenshotPath,
        editorFailedRecord: {
          head: facts.headSha ?? "",
          scenePath: request.scenePath ?? "",
        },
      }),
    };
  }
  if (request.passed === false && ["QA_PASSED", "BUILD_VERIFIED"].includes(request.stage)) {
    const defect = request.defect?.trim();
    if (!defect) {
      return { ok: false, state, reason: "QA FAIL requires a defect description." };
    }
    if (request.buildId && request.buildId !== state.buildId)
      return { ok: false, state, reason: "QA FAIL buildId does not match the recorded build." };
    const next = touch({
      ...state,
      failedBuild: {
        id: state.buildId,
        path: state.buildPath,
        commit: state.commitSha,
        hash: state.exeSha256,
        defect,
      },
      editorVerified: false,
      editorVerifiedHead: undefined,
      editorEvidence: undefined,
      stage: "IMPLEMENTED",
      compileVerified: false,
      buildVerified: false,
      qaVerified: false,
      qaFailed: true,
      qaFrame: undefined,
      qaInfrastructureFailures: 0,
      recoveryPending: false,
      exeSha256: undefined,
      buildId: undefined,
      buildPath: undefined,
      lastError: defect,
    });
    return {
      ok: true,
      state: next,
      reason: `QA failed. Returned to IMPLEMENTED. Defect: ${defect}`,
      wake: "developer",
    };
  }

  const reason = reject(request, facts, state);
  if (reason) {
    return { ok: false, state, reason };
  }
  const next = apply(state, request, facts);
  return {
    ok: true,
    state: next,
    reason: `${request.stage} verified.`,
    wake: request.stage === "BUILD_VERIFIED" && state.qaFailed ? "qa" : undefined,
  };
}

function reject(request: AdvanceRequest, facts: AdvanceFacts, state: WorkflowState): string | null {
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
        if (!request.scenePath || !facts.sceneExists)
          return "EDITOR_VERIFIED: scenePath must identify an existing saved startup scene.";
        if (!facts.headSha || facts.worktreeDirty)
          return "EDITOR_VERIFIED: commit intended Assets, Packages and ProjectSettings first; inspect git status --short -- Assets Packages ProjectSettings.";
        if (!(request.visualEvidence ?? request.interactionEvidence)?.trim())
          return "EDITOR_VERIFIED: supply visualEvidence describing each requested visible element.";
      }
      if (!facts.screenshotExists)
        return "EDITOR_VERIFIED: screenshotPath must identify an existing screenshot inside the project.";
      if (!facts.screenshotNewerThanScene)
        return "EDITOR_VERIFIED: screenshot predates the saved scene; reopen it and capture a fresh Game View.";
      if (state.visualRequired && !facts.screenshotNewerThanHead)
        return "EDITOR_VERIFIED: screenshot predates the latest Unity source commit; capture a new Game View after committing, then retry with the new screenshotPath.";
      if (state.interactiveRequired) {
        if (
          !facts.headSha ||
          facts.worktreeDirty ||
          !facts.editorScreenshotsFresh ||
          !facts.beforeExists ||
          !facts.afterExists ||
          !facts.screenshotsDiffer ||
          !request.interactionEvidence?.trim()
        )
          return "Interactive self-test requires committed source, fresh distinct before/after Game View screenshots and actual input observations.";
        if (
          state.scoreRequired &&
          (request.scoreBefore === undefined || request.scoreAfter !== request.scoreBefore + 1)
        )
          return "Score self-test requires observed score +1.";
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
      if (!facts.headSha || facts.worktreeDirty)
        return "Commit source changes before verifying the build.";
      return null;
    case "QA_PASSED": {
      if (request.passed !== true) {
        return "QA_PASSED requires passed=true, or passed=false with a defect.";
      }
      const problem = qaBuildProblem(state, facts);
      if (problem) return problem.message;
      if (request.buildId && request.buildId !== state.buildId) return "QA buildId mismatch.";
      if (
        state.interactiveRequired &&
        (!state.editorVerified || state.editorVerifiedHead !== state.commitSha)
      )
        return "Interactive build lacks matching editor self-test.";
      if (
        state.interactiveRequired &&
        (!request.interactionEvidence?.trim() ||
          !facts.beforeExists ||
          !facts.afterExists ||
          !facts.screenshotsDiffer ||
          !facts.screenshotsNewerThanExe)
      )
        return "Interactive QA requires actual input observations and two fresh distinct screenshots.";
      if (state.scoreRequired && request.scoreBefore === undefined)
        return "QA score evidence is required.";
      // Static visual tasks need one fresh screenshot.
      if (request.scoreBefore !== undefined || request.scoreAfter !== undefined) {
        if (
          request.scoreBefore === undefined ||
          request.scoreAfter !== request.scoreBefore + 1 ||
          !facts.beforeExists ||
          !facts.afterExists ||
          !facts.screenshotsDiffer ||
          !facts.screenshotsNewerThanExe
        )
          return "Interactive score evidence requires two fresh screenshots and score +1.";
      } else if (!facts.beforeExists || !facts.screenshotsNewerThanExe) {
        return "QA requires a fresh screenshot of the running build (beforeScreenshot).";
      }
      return null;
    }
    default:
      return `Unknown stage ${request.stage}.`;
  }
}

function apply(state: WorkflowState, request: AdvanceRequest, facts: AdvanceFacts): WorkflowState {
  if (request.stage === "COMPILED")
    return markDeveloperProgress(clearAfterCompile(state), "compiled");
  const next = touch({
    ...state,
    qaFailed: request.stage === "BUILD_VERIFIED" ? false : state.qaFailed,
  });
  next.stage = request.stage;
  if (request.stage === "EDITOR_VERIFIED") {
    next.editorVerified = true;
    next.editorVerifiedHead = facts.headSha;
    next.verifiedScenePath = request.scenePath;
    next.lastEditorFrame = request.screenshotPath;
    next.editorEvidence = request.visualEvidence ?? request.interactionEvidence;
    next.lastVisualObservation = [request.scenePath, request.screenshotPath, next.editorEvidence]
      .filter(Boolean)
      .join(" | ");
  }
  if (request.stage === "COMMITTED" && facts.headSha) {
    next.commitSha = facts.headSha;
    next.buildVerified = false;
    next.qaVerified = false;
  }
  if (request.stage === "BUILD_VERIFIED") {
    next.buildVerified = true;
    next.qaInfrastructureFailures = 0;
    next.qaRejectionCode = undefined;
    next.qaRejectionCount = 0;
    next.qaFrame = undefined;
    next.commitSha = facts.headSha;
    next.recoveryPending = false;
    next.buildId = facts.buildId;
    next.buildPath = state.buildPath;
    next.exeSha256 = facts.exeSha256;
  }
  if (request.stage === "QA_PASSED") {
    next.qaVerified = true;
    next.lastError = undefined;
    next.qaFrame = request.beforeScreenshot;
    next.qaInfrastructureFailures = 0;
    next.qaRejectionCode = undefined;
    next.qaRejectionCount = 0;
    next.recoveryPending = false;
    next.qaFailed = false;
  }
  return markDeveloperProgress(
    next,
    request.stage === "BUILD_VERIFIED"
      ? "build"
      : request.stage === "PROJECT_READY"
        ? "project"
        : request.stage,
  );
}

function touch(state: WorkflowState): WorkflowState {
  return { ...state, updatedAt: new Date().toISOString() };
}

// A milestone counts once per Developer run; repeated compile/build/status calls do not reset the clock.
export function markDeveloperProgress(state: WorkflowState, milestone: string): WorkflowState {
  if (!state.developerSessionKey || state.developerMilestones?.includes(milestone)) return state;
  return {
    ...state,
    developerLastProgress: new Date().toISOString(),
    developerMilestones: [...(state.developerMilestones ?? []), milestone],
  };
}
