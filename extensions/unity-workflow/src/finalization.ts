import type { WorkflowState } from "./logic.js";

export function approvedBuildReceipt(state: WorkflowState): string | undefined {
  if (
    !state.qaVerified ||
    !state.buildVerified ||
    !state.buildPath ||
    !state.buildId ||
    !state.commitSha ||
    !state.exeSha256
  ) {
    return undefined;
  }
  return `QA_PASSED / SUCCESS\nBuild: ${state.buildPath}\nBuild ID: ${state.buildId}\nCommit: ${state.commitSha}\nEXE SHA-256: ${state.exeSha256}`;
}

export function finalizationDecision(
  state: WorkflowState,
  candidate: string,
  supportsPresentation: boolean,
) {
  if (state.developerSessionKey || state.qaSessionKey || state.stage === "BLOCKED") {
    return;
  }
  if (!state.qaVerified) {
    const next =
      state.buildVerified && state.buildPath
        ? `Launch independent QA for ${state.buildPath}.`
        : "Call workflow_inspect, then assign Developer only the missing work or explain a concrete external blocker.";
    return {
      action: "revise" as const,
      reason: "Unity workflow has not completed and no child is active.",
      retry: {
        instruction: `Do not return NO_REPLY or stop. ${next}`,
        idempotencyKey: `unity-continue:${state.projectPath}`,
        maxAttempts: 2,
      },
    };
  }
  if (!/\.exe\b|\bSUCCESS\b|QA_PASSED|NO_REPLY/i.test(candidate)) {
    return;
  }
  const receipt = approvedBuildReceipt(state);
  if (!receipt || !state.buildPath) {
    return;
  }
  const normalize = (s: string) => s.replace(/\\+/g, "/").toLowerCase();
  const buildPath = normalize(state.buildPath);
  const references: string[] = normalize(candidate).match(/[a-z]:\/[^`\r\n"<>]*?\.exe\b/g) ?? [];
  if (!references.includes(buildPath) || references.some((ref) => ref !== buildPath)) {
    return {
      action: "revise" as const,
      reason: "Final report does not name only the QA-approved executable.",
      retry: {
        instruction: `Replace all stale executable paths with the following authoritative receipt, verbatim. Do not rebuild.\n${receipt}`,
        idempotencyKey: `unity-delivery:${state.buildId}`,
        maxAttempts: 2,
      },
    };
  }
  return supportsPresentation
    ? {
        action: "continue" as const,
        finalPresentation: { blocks: [{ type: "text" as const, text: receipt }] },
      }
    : undefined;
}

/** Core skips the finalize review for some silent replies. Use the terminal event as a bounded fallback. */
export function recoveryInstruction(
  state: WorkflowState,
  candidate: string,
  success: boolean,
): string | undefined {
  if (state.stage === "BLOCKED" || state.developerSessionKey || state.qaSessionKey) {
    return undefined;
  }
  const receipt = approvedBuildReceipt(state);
  if (receipt) {
    if (
      candidate &&
      candidate !== "NO_REPLY" &&
      finalizationDecision(state, candidate, false)?.action !== "revise"
    ) {
      return undefined;
    }
    return `Required final delivery, never NO_REPLY. Report the following QA-approved receipt, verbatim; do not rebuild:\n${receipt}`;
  }
  if (success && /^BLOCKED\b/i.test(candidate)) {
    return undefined;
  }
  return "Required continuation of the unfinished Unity task, not a conditional alert. Never return NO_REPLY. Call workflow_inspect and continue only if no child is active, using the latest state. If QA has passed, report the exact verified build; otherwise delegate missing work or report a concrete external blocker.";
}
