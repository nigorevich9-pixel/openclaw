import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { workflowDir } from "./io.js";
import {
  canManagerRecover,
  workflowNextAction,
  workflowNextInstruction,
  type WorkflowState,
} from "./logic.js";
import { recordValue } from "./support.js";

/** Retry the acknowledgement-only Developer turn once, before the runtime closes it. */
export function developerFinalizationDecision(
  state: WorkflowState,
  messages: unknown[],
  supportsPresentation = false,
) {
  if (state.buildVerified) {
    const receipt = developerBuildReceipt(state);
    return supportsPresentation && receipt
      ? {
          action: "continue" as const,
          finalPresentation: { blocks: [{ type: "text" as const, text: receipt }] },
        }
      : undefined;
  }
  if (state.stage === "BLOCKED") {
    return;
  }
  const start = messages.findLastIndex((message) => recordValue(message)?.role === "user");
  if (start < 0) {
    return;
  }
  const usedTool = messages.slice(start + 1).some((message) => {
    const entry = recordValue(message);
    return (
      entry?.role === "toolResult" ||
      (Array.isArray(entry?.content) &&
        entry.content.some((part) => recordValue(part)?.type === "toolCall"))
    );
  });
  if (usedTool) {
    return;
  }
  return {
    action: "revise" as const,
    reason: "Developer ended with no tool calls and no verified build.",
    retry: {
      instruction:
        "Your previous response only described intent. Execute the assignment now: use ls/read or dispatch_action to inspect the assigned project, then implement, verify and register the build. If genuinely blocked, state the concrete reason. Do not merely announce readiness.",
      idempotencyKey: "unity-developer-empty-turn",
      maxAttempts: 1,
    },
  };
}

export function developerBuildReceipt(state: WorkflowState): string | undefined {
  if (
    !state.buildVerified ||
    !state.buildPath ||
    !state.buildId ||
    !state.commitSha ||
    !state.exeSha256
  )
    return;
  return `BUILD_VERIFIED / READY_FOR_QA\nBuild: ${state.buildPath}\nBuild ID: ${state.buildId}\nCommit: ${state.commitSha}\nEXE SHA-256: ${state.exeSha256}\nEditor frame: ${state.lastEditorFrame ?? "not required"}\nNext: independent QA; do not rebuild.`;
}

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
  const next = workflowNextAction(state);
  if (next === "WAIT_FOR_CHILD" || (next === "BLOCKED" && !canManagerRecover(state))) {
    return;
  }
  if (!state.qaVerified) {
    return {
      action: "revise" as const,
      reason: "Unity workflow has not completed and no child is active.",
      retry: {
        instruction: `Do not return NO_REPLY or stop. ${workflowNextInstruction(state)}`,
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
  _success: boolean,
): string | undefined {
  if (
    (state.stage === "BLOCKED" && !canManagerRecover(state)) ||
    state.developerSessionKey ||
    state.qaSessionKey
  ) {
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
  return `Required continuation of the unfinished Unity task, not a conditional alert or status report. Never return NO_REPLY. Call workflow_inspect with projectPath ${state.projectPath} and follow its latest nextAction. ${workflowNextInstruction(state)} A finished run is not proof of completed work.`;
}

export const MANAGER_RECOVERY_LIMIT = 2;

export function blockUnresolvedManager(state: WorkflowState): WorkflowState {
  return {
    ...state,
    previousStage: state.stage === "BLOCKED" ? state.previousStage : state.stage,
    stage: "BLOCKED",
    blockedReason: `Manager did not perform ${workflowNextAction(state)} after bounded recovery; no child is active. Manager recovery review required.`,
    updatedAt: new Date().toISOString(),
  };
}

export async function writeDeveloperHandoff(state: WorkflowState): Promise<void> {
  const receipt = developerBuildReceipt(state);
  if (!receipt) return;
  const file = path.join(workflowDir(state.projectPath), "TASK_PROGRESS.md");
  const previous = await readFile(file, "utf8").catch(() => "");
  const notes = previous
    .replace(/^# Current Unity progress[\s\S]*?<!-- end-auto-handoff -->\s*/m, "")
    .replace(/^## Earlier Developer notes \(not current state\)\s*/, "")
    .trim();
  await writeFile(
    file,
    `# Current Unity progress\n\n${receipt}\n<!-- end-auto-handoff -->\n\n${notes ? "## Earlier Developer notes (not current state)\n" + notes : ""}\n`,
    "utf8",
  );
}
