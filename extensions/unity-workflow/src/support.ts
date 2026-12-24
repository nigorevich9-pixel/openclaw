import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { projectPathFromUnityCommand } from "./desktop.js";
import { failureHint, normalizeAssetPath, observeFailure } from "./failure-policy.js";
import { fileExists, fileMtime, projectForSession, runCommand } from "./io.js";
import {
  LOOP_LIMIT,
  MANAGER_UNBLOCK_LIMIT,
  canManagerRecover,
  workflowNextAction,
  workflowNextInstruction,
  type WorkflowState,
} from "./logic.js";
import { productPaused } from "./product-pause.js";
import { resolveLiveManagerDispatch } from "./session-dispatch.js";

const PROJECTS_ROOT = path.resolve("D:\\Projects");
type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];

export async function wakeFor(
  api: Api,
  state: WorkflowState,
  target: "developer" | "qa" | "manager",
  reason: string,
): Promise<void> {
  const preferred =
    target === "developer"
      ? state.developerSessionKey
      : target === "qa"
        ? state.qaSessionKey
        : undefined;
  // REL-3.1 stable IDs/sessions: manager dispatch resolves deterministically
  // from recorded product state only. A missing, malformed or dead key is a
  // fail-loud finding; there is no fallback to agent:main:main or a label
  // heuristic, and message headers are never dispatch targets.
  let sessionKey: string;
  if (preferred) {
    sessionKey = preferred;
  } else {
    const resolved = await resolveLiveManagerDispatch(api, state);
    if (!resolved.ok) {
      api.logger.error(`unity-workflow dispatch refused: ${resolved.finding}`);
      return;
    }
    sessionKey = resolved.sessionKey;
  }
  const direct =
    target === "developer"
      ? `QA failed ${state.projectPath}. ${reason} Inspect the fresh Player.log and diagnose the concrete cause before editing or rebuilding. Fix the game, commit, self-test interactive criteria on that HEAD, then build. Do not recreate the project.`
      : target === "qa"
        ? `Build verified for ${state.projectPath} at ${state.buildPath ?? "the recorded exe"} sha ${state.commitSha ?? "unknown"} hash ${state.exeSha256 ?? "unknown"}. Verify only the assigned acceptance criteria and call workflow_advance QA_PASSED with exact buildId and fresh evidence or QA_FAILED with exact buildId, defect and Player.log.`
        : reason;
  const message =
    preferred || target === "manager"
      ? direct
      : `No ${target} session is bound. Spawn agentId "${target}" for ${state.projectPath}. ${direct}`;
  await wake(api, sessionKey, message);
}

export async function wake(
  api: Api,
  sessionKey: string | undefined,
  message: string,
): Promise<boolean> {
  const agentId = sessionKey?.match(/^agent:([^:]+):/)?.[1];
  if (!sessionKey || !agentId) {
    api.logger.warn("unity-workflow could not wake an unbound session.");
    return false;
  }
  try {
    const project = await projectForSession(sessionKey);
    if (project && (await productPaused(project))) {
      return false;
    }
    // Internal continuation of an existing authorized session, not a new automation.
    // Steering can reach a running Manager without waiting for the child to finish.
    const steered = await api.session.workflow.steerActiveRun({ sessionKey, text: message });
    if (steered.steered) {
      return true;
    }
    const target = await api.runtime.system.captureSessionEventTarget(agentId, sessionKey);
    const receipt = api.runtime.system.enqueueSessionEvent(message, {
      agentId,
      sessionKey,
      expectedTarget: target,
    });
    void receipt.settled
      .then((outcome) => {
        if (outcome.status !== "completed") {
          api.logger.warn(
            `unity-workflow wake did not complete: ${outcome.error ?? outcome.status}`,
          );
        }
      })
      .catch((error) => api.logger.warn(`unity-workflow wake settlement failed: ${String(error)}`));
    const accepted = await receipt.accepted;
    if (!accepted.ok) {
      api.logger.warn(`unity-workflow wake rejected: ${accepted.error}`);
    }
    return accepted.ok;
  } catch (error) {
    api.logger.warn(`unity-workflow wake failed: ${String(error)}`);
    return false;
  }
}

export async function unity(projectPath: string, args: string[], timeoutMs: number) {
  return await runCommand(
    "unity",
    ["--non-interactive", "command", "--project-path", projectPath, ...args],
    timeoutMs,
  );
}

function productRoot(candidate: string): string | undefined {
  const root = path.resolve(candidate);
  const name = path.basename(root);
  if (
    path.dirname(root).toLowerCase() !== PROJECTS_ROOT.toLowerCase() ||
    /[<>:"|?*`]/.test(name) ||
    /[. ]$/.test(name) ||
    ["assets", "unity-game-studio", "openclaw", ".unity-workflows"].includes(name.toLowerCase())
  ) {
    return undefined;
  }
  return root;
}

function assignmentRoot(message: string): string | undefined {
  const pathToken = /"([a-z]:[\\/][^"\r\n]+)"|`([a-z]:[\\/][^`\r\n]+)`|([a-z]:[\\/][^\s"`<>|]+)/gi;
  const explicit = /(?:["']?productRoot["']?|assigned product root)\s*[:=]\s*/i.exec(message);
  const source = explicit ? message.slice(explicit.index + explicit[0].length) : message;
  const candidates = new Set<string>();
  for (const match of source.matchAll(pathToken)) {
    if (explicit && match.index !== 0) {
      return undefined;
    }
    const context =
      source
        .slice(0, match.index)
        .split(/[\n.;]/)
        .at(-1) ?? "";
    const value = match[1] ?? match[2] ?? match[3]!.replace(/[),.;]+$/, "");
    const root = productRoot(value);
    if (explicit) {
      return root;
    }
    if (root && !/(?:\bassets(?:Dir)?\b|ассет[а-яё]*)[^:\\/]{0,40}:?\s*$/iu.test(context)) {
      candidates.add(root);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

export function criteriaProductRoot(
  tool: string,
  params: Record<string, unknown>,
): string | undefined {
  const action = tool === "dispatch_action" ? stringValue(params.id)?.split(/[:/]/).at(-1) : tool;
  if (action !== "write") {
    return undefined;
  }
  const file = stringValue(
    params.path ?? params.file_path ?? nested(params, "path") ?? nested(params, "file_path"),
  );
  if (!file || !path.isAbsolute(file)) {
    return undefined;
  }
  const dir = path.dirname(path.resolve(file));
  if (
    path.basename(file).toLowerCase() !== "acceptance_criteria.md" ||
    path.dirname(dir).toLowerCase() !== path.join(PROJECTS_ROOT, ".unity-workflows").toLowerCase()
  ) {
    return undefined;
  }
  return productRoot(path.join(PROJECTS_ROOT, path.basename(dir)));
}

export function requestedUnityRoot(event: {
  prompt: string;
  currentUserMessage?: string;
}): string | undefined {
  const message = event.currentUserMessage ?? event.prompt;
  return /\bunity\b|юнити/i.test(message) ? assignmentRoot(message) : undefined;
}

export async function resolveProject(
  toolName: string,
  params: Record<string, unknown>,
  sessionKey: string | undefined,
): Promise<string | undefined> {
  const bound = await projectForSession(sessionKey);
  // A child launch inherits the session binding; task text cannot reassign an existing project.
  const spawned = spawnOf(toolName, params);
  if (spawned && bound) {
    return bound;
  }
  const direct = stringValue(params.projectPath) ?? stringValue(nested(params, "projectPath"));
  if (direct) {
    return path.resolve(direct);
  }
  // Project-root switches are parsed only from a real shell command (exec or a
  // dispatched exec). Free-form tool text (messages, notes, reports) must never
  // be mistaken for a `-ProjectPath` switch, or ordinary edits/reports get
  // falsely blocked against an unrelated project root.
  const shell = shellCommand(toolName, params);
  const fromCommand = shell
    ? (projectPathFromUnityCommand(shell) ??
      shell
        .match(/(?:--project-path|-ProjectPath)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i)
        ?.slice(1)
        .find(Boolean))
    : undefined;
  if (fromCommand) {
    return path.resolve(bound ?? process.cwd(), fromCommand);
  }
  const fromOutput = stringValue(params.outputDir) ?? stringValue(nested(params, "outputDir"));
  const name = stringValue(params.name) ?? stringValue(nested(params, "name"));
  if (fromOutput && name) {
    return path.join(path.resolve(fromOutput), name);
  }
  const requestedPath = stringValue(params.path) ?? stringValue(nested(params, "path"));
  if (requestedPath && path.isAbsolute(requestedPath)) {
    const enclosing = await enclosingUnityProject(requestedPath);
    if (enclosing) {
      return enclosing;
    }
  }
  if (spawned?.task) {
    const found = assignmentRoot(spawned.task);
    if (found && (await canPersist(found))) {
      return found;
    }
    if (bound) {
      return bound;
    }
  }
  return bound;
}

export function spawnOf(
  toolName: string,
  params: Record<string, unknown>,
): { agentId?: string; task?: string; label?: string } | undefined {
  if (toolName === "sessions_spawn") {
    return {
      agentId: stringValue(params.agentId),
      label: stringValue(params.label),
      task: stringValue(params.message) ?? stringValue(params.task),
    };
  }
  if (toolName !== "dispatch_action") {
    return undefined;
  }
  const id = stringValue(params.id) ?? "";
  if (!id.endsWith("sessions_spawn")) {
    return undefined;
  }
  const args = recordValue(params.args) ?? recordValue(params.arguments) ?? {};
  return {
    agentId: stringValue(args.agentId),
    label: stringValue(args.label),
    task: stringValue(args.message) ?? stringValue(args.task),
  };
}

export function prepareSpawnTask(task: string, context: string): string {
  return task.endsWith("\n" + context) ? task : `${task}\n${context}`;
}

export function commandOf(toolName: string, params: Record<string, unknown>): string {
  if (toolName === "exec") {
    return stringValue(params.command) ?? "";
  }
  return `${toolName} ${JSON.stringify(params)}`;
}

export async function mtimesFor(state: WorkflowState): Promise<Record<string, number | undefined>> {
  const mtimes: Record<string, number | undefined> = {};
  for (const failure of state.failures) {
    if (!failure.file) {
      continue;
    }
    const normalized = normalizeAssetPath(failure.file);
    const mtime = await fileMtime(path.join(state.projectPath, normalized));
    mtimes[failure.file] = mtime;
    mtimes[normalized] = mtime;
  }
  return mtimes;
}

export async function enclosingUnityProject(directory: string): Promise<string | undefined> {
  let current = path.resolve(directory);
  while (underProjects(current) && current !== PROJECTS_ROOT) {
    if (await fileExists(path.join(current, "ProjectSettings", "ProjectVersion.txt"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return undefined;
}

export function shellCommand(
  toolName: string,
  params: Record<string, unknown>,
): string | undefined {
  if (toolName === "exec") {
    return stringValue(params.command);
  }
  if (toolName !== "dispatch_action") {
    return undefined;
  }
  const id = stringValue(params.id) ?? "";
  if (id !== "exec" && !id.endsWith(":exec") && !id.endsWith("/exec")) {
    return undefined;
  }
  const args = recordValue(params.args) ?? recordValue(params.arguments) ?? {};
  return stringValue(args.command);
}

export async function ensureIgnore(projectPath: string): Promise<void> {
  const file = path.join(projectPath, ".gitignore");
  const marker = ".openclaw/";
  if (!(await fileExists(file))) {
    await writeFile(
      file,
      `${marker}\n[Ll]ibrary/\n[Tt]emp/\n[Oo]bj/\n[Bb]uild/\n[Bb]uilds/\n[Ll]ogs/\n*.csproj\n*.sln\n*.slnx\n[Ss]creenshots/\n`,
      "utf8",
    );
    return;
  }
  const text = await import("node:fs/promises").then((fs) => fs.readFile(file, "utf8"));
  if (!text.includes(marker)) {
    await writeFile(file, `${text.trimEnd()}\n${marker}\n`, "utf8");
  }
}

export function parseCompile(text: string): { failed: boolean; errors: string[] } {
  const errors = [...text.matchAll(/error CS\d+[^\n"]+/g)].map((match) => match[0]);
  if (!/compilationFailed/.test(text)) {
    return {
      failed: true,
      errors:
        errors.length > 0 ? errors : [trim(text).slice(0, 500) || "recompile status unavailable"],
    };
  }
  const failedFlag = /compilationFailed:\s*true|"compilationFailed"\s*:\s*true/.test(text);
  const pending = /(?:isCompiling|compiling|inProgress)"?\s*:\s*true/i.test(text);
  return {
    failed: failedFlag || pending || errors.length > 0,
    errors: pending ? [...errors, "Compilation still running"] : errors,
  };
}

export function parseTests(text: string): { passed: number; failed: number } {
  const passed = Number(
    text.match(/"passed"\s*:\s*(\d+)/)?.[1] ?? text.match(/\bpassed="(\d+)"/)?.[1] ?? 0,
  );
  const failed = Number(
    text.match(/"failed"\s*:\s*(\d+)/)?.[1] ?? text.match(/\bfailed="(\d+)"/)?.[1] ?? 0,
  );
  return { passed, failed };
}

export function parseBuild(text: string): { status?: string; result?: string; id?: string } {
  const status = (
    text.match(/^[ \t]*status:[ \t]*([A-Za-z]+)/m)?.[1] ??
    text.match(/"status"\s*:\s*"([A-Za-z]+)"/)?.[1]
  )?.toLowerCase();
  const raw =
    text.match(/\bresult:[ \t]*([A-Za-z]+)/)?.[1] ??
    text.match(/"result"\s*:\s*"([A-Za-z]+)"/)?.[1] ??
    (status === "failed" ? "Failed" : undefined);
  return {
    status,
    result: raw === "Success" ? "Succeeded" : raw,
    id: text.match(/\bbuildId:\s*(\S+)/)?.[1] ?? text.match(/"buildId"\s*:\s*"([^"]+)"/)?.[1],
  };
}

export function publicState(state: WorkflowState) {
  return {
    stage: state.stage,
    lifecycle:
      state.stage === "BLOCKED"
        ? "BLOCKED"
        : state.qaVerified
          ? "SUCCESS"
          : state.buildVerified
            ? "READY_FOR_QA"
            : "IN_PROGRESS",
    editorVerified: state.editorVerified ?? false,
    interactiveRequired: state.interactiveRequired ?? false,
    editorVerifiedHead: state.editorVerifiedHead ?? null,
    verifiedScenePath: state.verifiedScenePath ?? null,
    lastEditorFrame: state.lastEditorFrame ?? null,
    editorViewport: state.editorViewport ?? null,
    lastVisualObservation: state.lastVisualObservation ?? null,
    qaFailed: state.qaFailed,
    qaFrame: state.qaFrame ?? null,
    qaInfrastructureFailures: state.qaInfrastructureFailures ?? 0,
    developerIncompleteRuns: state.developerIncompleteRuns ?? 0,
    managerRecovery: state.managerRecovery ?? null,
    managerRecoveryLimit: MANAGER_UNBLOCK_LIMIT,
    canManagerRecover: canManagerRecover(state),
    failedBuild: state.failedBuild ?? null,
    buildWarning: state.buildWarning ?? null,
    developerLastProgress: state.developerLastProgress ?? null,
    recoveryPending: state.recoveryPending ?? false,
    recoveryReviewed: state.recoveryReviewed ?? false,
    lastChildOutcome: state.lastChildOutcome ?? null,
    lastDeveloperWorkOutcome: state.lastDeveloperWorkOutcome ?? null,
    developerSessionKey: state.developerSessionKey ?? null,
    developerRunId: state.developerRunId ?? null,
    qaSessionKey: state.qaSessionKey ?? null,
    qaRunId: state.qaRunId ?? null,
    nextAction: workflowNextAction(state),
    blockedReason: state.blockedReason ?? null,
    compileVerified: state.compileVerified,
    buildPending: state.buildPending ?? false,
    buildVerified: state.buildVerified,
    qaVerified: state.qaVerified,
    buildId: state.buildId ?? null,
    commitSha: state.commitSha ?? null,
    exeSha256: state.exeSha256 ?? null,
    buildPath: state.buildPath ?? null,
    lastError: state.lastError ?? null,
  };
}

/** dispatch_action wraps a separately instrumented tool call; do not count it twice. */
export function isDeferredToolResult(value: unknown): boolean {
  if (typeof value === "string") {
    try {
      return isDeferredToolResult(JSON.parse(value));
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.tool && typeof record.tool === "object" && "result" in record) {
    return true;
  }
  if (Array.isArray(record.content)) {
    return record.content.some((part) => isDeferredToolResult(part?.text));
  }
  return false;
}

export function textOf(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  if (!result || typeof result !== "object") {
    return "";
  }
  const value = result as Record<string, unknown>;
  if (typeof value.content === "string") {
    return value.content;
  }
  if (Array.isArray(value.content)) {
    const text = value.content
      .map((part) => {
        const raw = (part as Record<string, unknown>)?.text;
        if (typeof raw !== "string") {
          return "";
        }
        try {
          return textOf(JSON.parse(raw)) || raw;
        } catch {
          return raw;
        }
      })
      .join("\n");
    if (text.trim()) {
      return text.slice(0, 12000);
    }
  }
  if (value.result && typeof value.result === "object") {
    return textOf(value.result);
  }
  try {
    // Historical state must not supply diagnostics for the current tool call.
    // Preserve the full state in the agent's original reply.
    if (typeof value.ok === "boolean" && recordValue(value.state)) {
      return JSON.stringify({ ...value, state: undefined, finalReceipt: undefined }).slice(
        0,
        12000,
      );
    }
    return JSON.stringify(result).slice(0, 12000);
  } catch {
    return "";
  }
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function nested(params: Record<string, unknown>, key: string): unknown {
  return recordValue(params.args)?.[key] ?? recordValue(params.arguments)?.[key];
}

export function underProjects(value: string): boolean {
  const resolved = path.resolve(value);
  return resolved === PROJECTS_ROOT || resolved.startsWith(`${PROJECTS_ROOT}${path.sep}`);
}

export async function canPersist(projectPath: string): Promise<boolean> {
  if (!underProjects(projectPath)) {
    return false;
  }
  return (
    (await fileExists(path.join(projectPath, "ProjectSettings", "ProjectVersion.txt"))) &&
    (await fileExists(path.join(projectPath, "Packages", "manifest.json")))
  );
}

export function versionFailure(reason: string | undefined) {
  return jsonResult({ ok: false, errorCode: "UNITY_VERSION_MISMATCH", reason });
}

export function jsonResult(payload: unknown) {
  let output = payload;
  if (output && typeof output === "object" && "ok" in output && output.ok === false) {
    const failure = observeFailure("tool", textOf(output));
    if (failure) {
      output = {
        ...output,
        errorCode: failure.code,
        hint: failureHint(failure.code),
        maxAttempts: LOOP_LIMIT,
      };
    }
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(output) }],
    details: output,
  };
}

export function trim(value: string): string {
  return value.trim().slice(0, 4000);
}

export function stateSummary(state: WorkflowState | undefined, manager: boolean): string {
  if (!state) {
    return [
      "Unity workflow: no project is bound yet.",
      "Record diagnostic evidence with workflow_advance when needed; do not force every stage.",
      manager
        ? "Manager: bind the exact assigned Unity project and delegate to Developer; only Developer may create, edit or build. Never execute production tools yourself."
        : "Inspect the assigned product and use the Unity workflow tools to record real evidence.",
      "Do not treat a compaction summary as a successful build.",
    ].join("\n");
  }
  return [
    "Unity workflow state at turn start (snapshot; superseded by later tool receipts or workflow_inspect):",
    `project: ${state.projectPath}`,
    `stage: ${state.stage}; lifecycle: ${publicState(state).lifecycle}`,
    `compileVerified: ${state.compileVerified}`,
    `buildVerified: ${state.buildVerified}`,
    `qaVerified: ${state.qaVerified}`,
    `buildId: ${state.buildId ?? "none"}`,
    `commitSha: ${state.commitSha ?? "none"}`,
    `exeSha256: ${state.exeSha256 ?? "none"}`,
    `buildPath: ${state.buildPath ?? "none"}`,
    `lastError: ${state.lastError ?? "none"}`,
    state.lastError ? `Recovery hint: ${failureHint(state.lastError)}` : "",
    `failedFile: ${state.failedFile ?? "none"}`,
    `consecutiveFailures: ${state.consecutiveFailures}`,
    `QA infrastructure runs without verdict: ${state.qaInfrastructureFailures ?? 0}/5`,
    `Developer incomplete runs: ${state.developerIncompleteRuns ?? 0}/3`,
    manager && state.managerRecovery
      ? `Manager recovery at ${state.managerRecovery.checkpoint}: ${state.managerRecovery.attempts.length} recorded, current limit ${MANAGER_UNBLOCK_LIMIT}; see RECOVERY_HISTORY.md for diagnosis and tried strategies.`
      : "",
    state.blockedReason ? `blocked: ${state.blockedReason}` : "blocked: no",
    `developer: ${state.developerSessionKey ?? "none"}; last activity: ${state.developerLastActivity ?? "unknown"}`,
    `last meaningful progress: ${state.developerLastProgress ?? "unknown"}; milestones: ${state.developerMilestones?.join(", ") ?? "none"}`,
    `visual self-test required: ${state.visualRequired || state.interactiveRequired || false}; input required: ${state.interactiveRequired ?? false}; verified HEAD: ${state.editorVerifiedHead ?? "none"}`,
    state.buildWarning ?? "",
    `last child run outcome: ${state.lastChildOutcome ?? "none"}; last Developer work outcome: ${state.lastDeveloperWorkOutcome ?? "unverified"}`,
    manager ? `nextAction: ${workflowNextAction(state)}. ${workflowNextInstruction(state)}` : "",
    "Record EDITOR_VERIFIED for static visual and interactive builds. Verify only requested criteria.",
    "A missing exe means the build did not succeed. Never return NO_REPLY while the assigned task is unfinished and no child is active. Final report must copy the exact state buildPath, buildId, commitSha and exeSha256 after QA_PASSED.",
  ].join("\n");
}
