import { DEVELOPER_NO_PROGRESS_LIMIT, LOOP_LIMIT, type WorkflowState } from "./logic.js";
import { recordValue } from "./support.js";

export function terminalDeveloper(
  state: WorkflowState,
  sessionKey: string,
  outcome: string,
  runId?: string,
): WorkflowState | undefined {
  if (
    state.developerSessionKey !== sessionKey ||
    (runId && state.developerRunId && runId !== state.developerRunId)
  )
    return;
  const incomplete = !state.buildVerified;
  const incompleteRuns =
    incomplete && !state.developerMilestones?.length ? (state.developerIncompleteRuns ?? 0) + 1 : 0;
  return {
    ...state,
    developerSessionKey: undefined,
    developerSpawned: false,
    developerRunId: undefined,
    lastChildOutcome: outcome,
    lastDeveloperWorkOutcome: incomplete ? "INCOMPLETE" : "BUILD_VERIFIED",
    developerIncompleteRuns: incompleteRuns,
    recoveryPending: incomplete,
    recoveryReviewed: false,
    ...(incompleteRuns >= DEVELOPER_NO_PROGRESS_LIMIT
      ? {
          previousStage: state.stage === "BLOCKED" ? state.previousStage : state.stage,
          stage: "BLOCKED" as const,
          blockedReason: `Developer ended ${incompleteRuns} consecutive runs without a verified milestone or build. Manager recovery review required.`,
        }
      : {}),
  };
}

export function reviewDeveloperRecovery(state: WorkflowState): WorkflowState {
  return state.recoveryPending ? { ...state, recoveryReviewed: true } : state;
}

export function startDeveloperRun(state: WorkflowState, runId: string, now: number): WorkflowState {
  const startedAt = new Date(now).toISOString();
  return {
    ...state,
    developerRunId: runId,
    developerSpawned: true,
    developerLastActivity: startedAt,
    developerLastProgress: startedAt,
    developerMilestones: [],
    recoveryPending: false,
    recoveryReviewed: false,
  };
}

export function terminalQa(state: WorkflowState): WorkflowState {
  if (state.qaDiagnostic) {
    return { ...state, qaSessionKey: undefined, qaRunId: undefined, qaDiagnostic: undefined };
  }
  const count = state.qaVerified || state.qaFailed ? 0 : (state.qaInfrastructureFailures ?? 0) + 1;
  return {
    ...state,
    qaSessionKey: undefined,
    qaRunId: undefined,
    qaInfrastructureFailures: count,
    ...(count >= LOOP_LIMIT
      ? {
          blockedReason:
            "QA infrastructure: five runs ended without a recorded verdict. Manager recovery review required.",
          previousStage: state.stage === "BLOCKED" ? state.previousStage : state.stage,
          stage: "BLOCKED" as const,
        }
      : {}),
  };
}

export function qaRejection(state: WorkflowState, code: string): WorkflowState {
  const count = state.qaRejectionCode === code ? (state.qaRejectionCount ?? 0) + 1 : 1;
  const next = { ...state, qaRejectionCode: code, qaRejectionCount: count };
  if (count < LOOP_LIMIT) return next;
  return {
    ...next,
    qaInfrastructureFailures: LOOP_LIMIT,
    previousStage: state.stage === "BLOCKED" ? state.previousStage : state.stage,
    stage: "BLOCKED",
    blockedReason: `QA infrastructure: ${code} repeated five times. Manager recovery review required.`,
  };
}

// The subagent registry, unlike the conversation entry, reports killed/yielded runs.
export function reconcileChildList(
  state: WorkflowState,
  result: unknown,
): WorkflowState | undefined {
  // Direct tools return details; deferred dispatch may wrap them in JSON text.
  let data = recordValue(result);
  for (let depth = 0; data && data.action !== "list" && depth < 4; depth++) {
    const nested = recordValue(data.result) ?? recordValue(data.details);
    if (nested) {
      data = nested;
    } else if (Array.isArray(data.content)) {
      try {
        data = recordValue(JSON.parse(String(recordValue(data.content[0])?.text)));
      } catch {
        return;
      }
    } else {
      return;
    }
  }
  if (
    !state.managerSessionKey ||
    !data ||
    data.status !== "ok" ||
    data.action !== "list" ||
    data.requesterSessionKey !== state.managerSessionKey ||
    !Array.isArray(data.active) ||
    !Array.isArray(data.recent)
  )
    return;
  let updated: WorkflowState | undefined;
  for (const role of ["qa", "developer"] as const) {
    const key = state[`${role}SessionKey`];
    const run = state[`${role}RunId`];
    const same = (value: unknown) => recordValue(value)?.sessionKey === key;
    if (!key || data.active.some(same)) {
      continue;
    }
    const terminal = data.recent
      .map(recordValue)
      .find(
        (row) =>
          row &&
          same(row) &&
          ["done", "failed", "error", "interrupted", "killed", "timeout"].includes(
            String(row.status),
          ) &&
          (!run || row.runId === run),
      );
    if (!terminal) {
      continue;
    }
    const current: WorkflowState = updated ?? state;
    updated =
      role === "qa"
        ? terminalQa(current)
        : terminalDeveloper(current, key, String(terminal.status), run);
  }
  return updated;
}

export function developerRecoveryContext(state: WorkflowState | undefined): string {
  if (!state?.lastChildOutcome && !state?.developerStallReason) return "";
  return `Previous Developer run outcome: ${state.lastChildOutcome ?? "unknown"}; work outcome: ${state.lastDeveloperWorkOutcome ?? "unverified"}. ${state.developerStallReason ?? ""} Last visual observation: ${state.lastVisualObservation ?? "none recorded"}. Last inspected image: ${state.lastEditorFrame ?? "none recorded"}. Last recorded error: ${state.lastError ?? "none"}. Failed build: ${state.failedBuild?.id ?? "none"} at ${state.failedBuild?.path ?? "none"}. ${state.failedBuild?.defect ?? ""} Read TASK_PROGRESS.md for previous hypotheses; do not repeat an ineffective fix. Resume existing work, not project creation. Inspect pending processes, logs and Pipeline; use the interactive Local-Unity-QA-User node for GUI. Try a changed strategy, not the same failed launch.`;
}
