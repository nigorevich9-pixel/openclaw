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
  playModeInvokesOnClick: boolean;
  headSha?: string;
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
};

const ERROR_RULES: Array<{ code: string; re: RegExp }> = [
  { code: "CS0246", re: /CS0246/ },
  { code: "CS0117", re: /CS0117/ },
  { code: "CS0103", re: /CS0103/ },
  { code: "CS8803", re: /CS8803/ },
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
  if (/Blocked .+ after \d+ identical failures|Repeated .+ is blocked/i.test(text)) return null;
  if (!/error|failed|exception|invalid|safe mode|save scene|unknown|notarget/i.test(text))
    return null;
  const rule = ERROR_RULES.find((item) => item.re.test(text));
  if (!rule) {
    return null;
  }
  const fileMatch = text.match(/Assets[\\/][A-Za-z0-9_./\\-]+\.cs/);
  return {
    toolName,
    code: rule.code,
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
  return `${/^CS\d+/.test(failure.code) ? "compile" : failure.toolName}|${failure.code}|${failure.file ?? ""}`;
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

export function repeatBlockReason(
  state: WorkflowState,
  toolName: string,
  command = "",
): string | null {
  // Never block diagnostic probes, source edits or fresh compilation. Only prevent
  // repeating a failed build strategy until a clean compile has been observed.
  const sameCompile = state.failures.find(
    (r) =>
      state.blockedFingerprints.includes(r.fingerprint) &&
      /^CS\d+/.test(r.code) &&
      r.file &&
      r.fileMtimeMs !== undefined,
  );
  if (sameCompile && /script\s+recompile(?:\s|$)/i.test(command)) {
    return `Repeated ${sameCompile.code} is blocked for unchanged ${sameCompile.file}. Inspect source and logs; recompile_status remains available.`;
  }
  if (!/build\s+run/i.test(command) && toolName !== "unity_build_windows") return null;
  const blocked = state.failures.find(
    (r) => state.blockedFingerprints.includes(r.fingerprint) && /^BUILD_/.test(r.code),
  );
  return blocked
    ? `Repeated ${blocked.code} is blocked. Inspect logs and recompile before building again.`
    : null;
}

export function clearAfterCompile(state: WorkflowState): WorkflowState {
  return touch({
    ...state,
    stage: "COMPILED",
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
  if (!agentId?.trim()) {
    return "sessions_spawn requires agentId set to developer or qa.";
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
  if (request.stage === "QA_PASSED" && request.passed === false) {
    const defect = request.defect?.trim();
    if (!defect) {
      return { ok: false, state, reason: "QA FAIL requires a defect description." };
    }
    const next = touch({
      ...state,
      stage: "IMPLEMENTED",
      compileVerified: false,
      buildVerified: false,
      qaVerified: false,
      qaFailed: true,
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
      if (facts.editorVersion !== facts.expectedEditorVersion) {
        return `Editor version is ${facts.editorVersion ?? "missing"}, expected ${facts.expectedEditorVersion}.`;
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
      if (!facts.screenshotExists || !facts.screenshotNewerThanScene) {
        return "A game_view screenshot newer than the scene is required.";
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
      if (facts.buildResult !== "Succeeded") {
        return `Build result is ${facts.buildResult ?? "missing"}, not Succeeded.`;
      }
      if (!facts.exeExists || facts.exeSize <= 0 || !facts.dataExists) {
        return "Windows build requires a non-empty exe and its _Data directory.";
      }
      if (!facts.exeNewerThanCommit || !facts.exeSha256) {
        return "The exe is older than the committed SHA or has no hash.";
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
      if (facts.worktreeDirty || facts.headSha !== state.commitSha) {
        return "HEAD does not match the verified build SHA.";
      }
      // Static visual tasks need one fresh screenshot; interactive tasks may supply two.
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
  if (request.stage === "COMPILED") return clearAfterCompile(state);
  const next = touch({
    ...state,
    qaFailed: request.stage === "BUILD_VERIFIED" ? false : state.qaFailed,
  });
  next.stage = request.stage;
  if (request.stage === "EDITOR_VERIFIED") next.editorVerified = true;
  if (request.stage === "COMMITTED" && facts.headSha) {
    next.commitSha = facts.headSha;
    next.buildVerified = false;
    next.qaVerified = false;
  }
  if (request.stage === "BUILD_VERIFIED") {
    next.buildVerified = true;
    next.commitSha = facts.headSha;
    next.recoveryPending = false;
    next.buildId = facts.buildId;
    next.buildPath = state.buildPath;
    next.exeSha256 = facts.exeSha256;
  }
  if (request.stage === "QA_PASSED") {
    next.qaVerified = true;
    next.recoveryPending = false;
    next.qaFailed = false;
  }
  return next;
}

function touch(state: WorkflowState): WorkflowState {
  return { ...state, updatedAt: new Date().toISOString() };
}

export function stateSummary(state: WorkflowState | undefined): string {
  if (!state) {
    return [
      "Unity workflow: no project is bound yet.",
      "Record diagnostic evidence with workflow_advance when needed; do not force every stage.",
      "Use unity_create_project, unity_execute_script, and unity_build_windows.",
      "Do not treat a compaction summary as a successful build.",
    ].join("\n");
  }
  return [
    "Unity workflow state (authoritative; ignore conflicting summaries):",
    `project: ${state.projectPath}`,
    `stage: ${state.stage}; lifecycle: ${state.qaVerified ? "SUCCESS" : state.buildVerified ? "READY_FOR_QA" : state.stage === "BLOCKED" ? "BLOCKED" : "IN_PROGRESS"}`,
    `compileVerified: ${state.compileVerified}`,
    `buildVerified: ${state.buildVerified}`,
    `qaVerified: ${state.qaVerified}`,
    `commitSha: ${state.commitSha ?? "none"}`,
    `exeSha256: ${state.exeSha256 ?? "none"}`,
    `buildPath: ${state.buildPath ?? "none"}`,
    `lastError: ${state.lastError ?? "none"}`,
    `failedFile: ${state.failedFile ?? "none"}`,
    `consecutiveFailures: ${state.consecutiveFailures}`,
    state.blockedReason ? `blocked: ${state.blockedReason}` : "blocked: no",
    `developer: ${state.developerSessionKey ?? "none"}; last activity: ${state.developerLastActivity ?? "unknown"}`,
    `last child outcome: ${state.lastChildOutcome ?? "none"}`,
    state.recoveryPending
      ? "RECOVERY: inspect existing scene, git diff, build and run it before assigning more implementation. Use workflow_inspect."
      : "",
    "Stages are optional diagnostic evidence, not a mandatory sequence. Verify only requested acceptance criteria.",
    "A missing exe means the build did not succeed.",
  ].join("\n");
}
