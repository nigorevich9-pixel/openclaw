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
  qaRunId?: string;
  qaInfrastructureFailures?: number;
  qaRejectionCode?: string;
  qaRejectionCount?: number;
  qaFrame?: string;
  interactiveRequired?: boolean;
  scoreRequired?: boolean;
  editorVerifiedHead?: string;
  editorEvidence?: string;
  failedBuild?: { id?: string; path?: string; commit?: string; hash?: string; defect: string };
  buildSceneHashes?: Record<string, string>;
  buildWarning?: string;
  developerStallReason?: string;
  recoveryPending?: boolean;
  lastChildOutcome?: string;
  editorVerified?: boolean;
  qaSessionKey?: string;
  updatedAt: string;
};

export type ObservedFailure = {
  toolName: string;
  code: string;
  file?: string;
  command?: string;
};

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

const ERROR_RULES: Array<{ code: string; re: RegExp }> = [
  { code: "EDITOR_NOT_READY", re: /EDITOR_NOT_READY|компилирует или перезагружает скрипты/i },
  { code: "PIPELINE_UNAVAILABLE", re: /Не найден экземпляр Pipeline|Pipeline instance not found/i },
  {
    code: "SCRIPT_TIMEOUT",
    re: /script eval.*did not complete within|script eval.*timed out|Timed out after \d+ms/i,
  },
  { code: "COMPILE_STATUS_UNAVAILABLE", re: /recompile status unavailable/i },
  {
    code: "INVALID_COMMAND_ARGS",
    re: /Invalid arguments for tool|unknown parameter|неизвестный параметр/i,
  },
  { code: "COMPUTER_DRIVER_UNAVAILABLE", re: /COMPUTER_DRIVER_UNAVAILABLE/i },
  { code: "PROJECT_ALREADY_EXISTS", re: /Project already exists/i },
  { code: "COMPUTER_STALE_OBSERVATION", re: /COMPUTER_STALE_OBSERVATION/ },
  { code: "INVALID_COMMAND_ARGS", re: /INVALID_COMMAND_ARGS/ },
  { code: "STATUS_BLOCKED_BY_DIALOG_SAFE_MODE", re: /Enter Safe Mode|SAFE_MODE/ },
  { code: "SAVE_SCENE_DIALOG", re: /Save Scene/i },
  { code: "BUILD_FAILED", re: /result:\s*Failed|"result"\s*:\s*"Failed"/ },
  { code: "BUILD_UNKNOWN", re: /result:\s*Unknown|"result"\s*:\s*"Unknown"|NoTarget/ },
];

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

export function normalizeAssetPath(file: string): string {
  return file.replaceAll("\\", "/").replaceAll(/\/+/g, "/");
}

export function observeFailure(
  toolName: string,
  text: string,
  command?: string,
): ObservedFailure | null {
  // Controller denials and echoed historical error codes are not new compiler failures.
  if (
    /Blocked .+ after \d+ identical failures|Repeated .+ is blocked|Manager recovery:/i.test(text)
  )
    return null;
  if (
    !/error|failed|exception|invalid|safe mode|save scene|unknown|notarget|unavailable|already exists|did not complete|timed out|не найден|компилирует|неизвестный/i.test(
      text,
    )
  )
    return null;
  const compilerCode = text.match(/\berror\s+(CS\d{4})\b/i)?.[1]?.toUpperCase();
  const rule = ERROR_RULES.find((item) => item.re.test(text));
  if (!rule && !compilerCode) {
    return null;
  }
  const fileMatch = compilerCode ? text.match(/Assets[\\/][A-Za-z0-9_./\\-]+\.cs/) : undefined;
  return {
    toolName,
    code: compilerCode ?? rule!.code,
    file: fileMatch?.[0] ? normalizeAssetPath(fileMatch[0]) : undefined,
    command,
  };
}

export function immediateBlockReason(command: string): string | null {
  const normalized = command.toLowerCase();
  if (normalized.includes("script eval") && !normalized.includes("--file")) {
    return "Inline script eval is blocked. Use unity_execute_script so the C# is passed through a file.";
  }
  if (/(^|\s)-batchmode(\s|$)/i.test(command)) {
    return "The unity CLI does not accept -batchmode. Use Pipeline commands, not Unity.exe flags.";
  }
  if (/projects\s+create/i.test(command)) {
    return "Create a project only with unity_create_project. outputDir must be the parent directory, normally D:\\Projects.";
  }
  return null;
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

export function failureHint(code: string): string {
  const hints: Record<string, string> = {
    CS1503:
      "Check the exact method signature. For scenes: EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);",
    CS0117:
      "Do not guess enum members. NewSceneSetup.EmptyScene and NewSceneMode.Single are different enums.",
    CS0029:
      "Match the declared field and component type, e.g. TMPro.TextMeshProUGUI label = obj.GetComponent<TMPro.TextMeshProUGUI>();",
    CS0246:
      "Check namespace and assembly; Scene requires using UnityEngine.SceneManagement; editor-only code belongs in Assets/Editor.",
    CS8805:
      'Top-level eval snippets belong outside Assets. Use unity_execute_script with code: "SetupRunner.Run();"; never save raw statements in Assets/Scripts.',
    CS8803:
      "Keep top-level eval snippets outside Assets; ordinary scripts need classes/methods, e.g. public class SetupRunner { public static void Run() {} }.",
    CS0103:
      "Check the actual identifier and namespace. For eval pass C# statements, not a Windows path: SetupRunner.Run();",
    EDITOR_NOT_READY:
      "Run unity pipeline editors; inspect fresh project Logs/Editor.log for error CS codes. Fix source before retrying; do not repeatedly sleep.",
    PIPELINE_UNAVAILABLE:
      "Run unity pipeline editors; open the assigned project in the interactive editor and check Packages/manifest.json for com.unity.pipeline. Verify editor readiness.",
    SCRIPT_TIMEOUT:
      "Inspect editor state and fresh logs; the previous eval may still be running. Do not queue more evals or merely increase timeout.",
    COMPILE_STATUS_UNAVAILABLE:
      'Run unity pipeline editors and unity command --project-path "D:/Projects/my-game" script recompile_status; inspect stderr and fresh Editor.log before building.',
    INVALID_COMMAND_ARGS:
      'Call tool_describe for the exact tool ID. Examples: dispatch_action {"id":"unity_execute_script","args":{"projectPath":"D:/Projects/my-game","code":"SetupRunner.Run();"}}; sessions_spawn {"agentId":"developer","mode":"run","task":"Implement missing criteria"}. Replace example path with assigned root.',
    COMPUTER_DRIVER_UNAVAILABLE:
      'Use computer {"action":"list_windows","target":"node","node":"Local-Unity-QA-User"}. Check node connected; never claim visual verification without evidence.',
    PROJECT_ALREADY_EXISTS:
      'Check ProjectSettings/ProjectVersion.txt and Packages/manifest.json. A valid existing project is reusable. For a non-project folder preserve its contents outside the target before creation; never overwrite unknown files. Example dispatch_action {"id":"unity_create_project","args":{"name":"my-game","outputDir":"D:/Projects"}}. Keep criteria in D:/Projects/.unity-workflows/my-game.',
    COMPUTER_STALE_OBSERVATION:
      'Refresh computer {"action":"list_windows","target":"node","node":"Local-Unity-QA-User"}; use current windowRef/observationId, never reuse stale IDs.',
    STATUS_BLOCKED_BY_DIALOG_SAFE_MODE:
      "Run unity pipeline editors; inspect Editor.log and fix compiler errors before attempting to exit Safe Mode.",
    SAVE_SCENE_DIALOG:
      'Inspect the assigned editor via computer {"action":"list_windows","target":"node","node":"Local-Unity-QA-User"}; save only the intended scene, never discard unknown work.',
    BUILD_FAILED:
      'Inspect unity command --project-path "D:/Projects/my-game" build status and fresh Editor.log; fix cause, commit and use unity_build_windows {"projectPath":"D:/Projects/my-game"}.',
    BUILD_UNKNOWN:
      'Run unity command --project-path "D:/Projects/my-game" build status; do not claim success or rebuild until current result is known.',
  };
  return (
    hints[code] ??
    (/^CS\d+/.test(code)
      ? "Read the fresh compiler diagnostic and referenced file; correct the actual source before recompiling."
      : "Inspect the actual error and fresh logs before retrying.")
  );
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
    case "QA_PASSED":
      if (request.passed !== true) {
        return "QA_PASSED requires passed=true, or passed=false with a defect.";
      }
      if (!state.buildVerified || !facts.exeSha256 || facts.exeSha256 !== state.exeSha256) {
        return "The exe hash does not match the verified build.";
      }
      // A later commit that does not change Assets, Packages, or ProjectSettings still matches the built player.
      if (
        facts.worktreeDirty ||
        (facts.headSha !== state.commitSha && facts.sourceMatchesBuildCommit !== true)
      ) {
        return "Unity source at HEAD does not match the verified build. Do not checkout or reset the repository to the build commit. Rebuild from the current Assets, Packages and ProjectSettings.";
      }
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
