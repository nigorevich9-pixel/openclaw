import type { WorkflowState } from "./logic.js";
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
  return {
    ...state,
    developerSessionKey: undefined,
    developerSpawned: false,
    developerRunId: undefined,
    lastChildOutcome: outcome,
    recoveryPending: !state.buildVerified,
  };
}

// The subagent registry, unlike the conversation entry, reports killed/yielded runs.
export function reconcileDeveloperList(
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
  const same = (row: unknown) => recordValue(row)?.sessionKey === state.developerSessionKey;
  if (!state.developerSessionKey || data.active.some(same)) return;
  const terminal = data.recent
    .map(recordValue)
    .find(
      (row) =>
        row &&
        same(row) &&
        ["done", "failed", "interrupted", "killed", "timeout"].includes(String(row.status)) &&
        (!state.developerRunId || row.runId === state.developerRunId),
    );
  if (!terminal) return;
  return terminalDeveloper(
    state,
    state.developerSessionKey,
    String(terminal.status),
    typeof terminal.runId === "string" ? terminal.runId : undefined,
  );
}

export function developerRecoveryContext(state: WorkflowState | undefined): string {
  if (!state?.lastChildOutcome && !state?.developerStallReason) return "";
  return `Previous Developer outcome: ${state.lastChildOutcome ?? "unknown"}. ${state.developerStallReason ?? ""} Last recorded error: ${state.lastError ?? "none"}. Failed build: ${state.failedBuild?.id ?? "none"} at ${state.failedBuild?.path ?? "none"}. ${state.failedBuild?.defect ?? ""} Read TASK_PROGRESS.md for previous hypotheses; do not repeat an ineffective fix. Resume existing work, not project creation. Inspect pending processes, logs and Pipeline; use the interactive Local-Unity-QA-User node for GUI. Try a changed strategy, not the same failed launch.`;
}
