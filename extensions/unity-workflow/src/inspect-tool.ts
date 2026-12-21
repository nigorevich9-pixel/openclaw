import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { qaBuildProblem } from "./advance-gates.js";
import { reviewDeveloperRecovery } from "./developer-recovery.js";
import { PINNED_EDITOR } from "./editor-version.js";
import { approvedBuildReceipt } from "./finalization.js";
import { collectFacts, loadState, runCommand, saveState, workflowDir } from "./io.js";
import {
  workflowNextAction,
  workflowNextInstruction,
  type AdvanceFacts,
  type WorkflowState,
} from "./logic.js";
import { productPaused } from "./product-pause.js";
import { canPersist, jsonResult, publicState, stringValue, underProjects } from "./support.js";

function inspectCompatibility(state: WorkflowState, facts: AdvanceFacts, gitRead: boolean) {
  const identity = qaBuildProblem(state, facts);
  let reason: string | null = null;
  if (!state.buildVerified || !state.buildId || !state.exeSha256 || !state.commitSha) {
    reason = "BUILD_NOT_VERIFIED";
  } else if (!facts.exeExists || !facts.dataExists) {
    reason = "BUILD_FILES_MISSING";
  } else if (!gitRead || !facts.gitOk || !facts.headSha || !facts.exeSha256) {
    reason = "VERIFICATION_UNAVAILABLE";
  } else if (identity) {
    reason = identity.code;
  } else if (facts.editorVersion !== facts.expectedEditorVersion) {
    reason = "UNITY_VERSION_MISMATCH";
  } else if (
    state.interactiveRequired &&
    (!state.editorVerified || state.editorVerifiedHead !== state.commitSha)
  ) {
    reason = "EDITOR_SELF_TEST_MISSING";
  }
  return {
    headMatchesBuild: Boolean(facts.headSha && facts.headSha === state.commitSha),
    sourceMatchesBuildCommit: facts.sourceMatchesBuildCommit ?? null,
    worktreeDirty: facts.worktreeDirty,
    editorCleanupOnly: facts.editorCleanupOnly ?? false,
    exeHashMatches: Boolean(facts.exeSha256 && facts.exeSha256 === state.exeSha256),
    compatible: reason === null,
    eligibleForQA: reason === null && workflowNextAction(state) === "SPAWN_QA",
    // A dirty tree or failed read warrants inspection, not an automatic rebuild.
    rebuildRequired:
      reason === null
        ? false
        : ["UNITY_SOURCE_CHANGED", "BUILD_FILES_MISSING", "EXE_HASH_MISMATCH"].includes(reason)
          ? true
          : null,
    reason,
  };
}

export function inspectTool() {
  return {
    name: "workflow_inspect",
    label: "Inspect existing Unity work",
    description:
      "Read live buildCompatibility before deciding whether Git or the EXE requires attention. Compatible files do not unblock a blocked workflow. If a terminal Developer left no recorded executable, recovery is recorded automatically. When BLOCKED, use workflow_recover only if canManagerRecover is true. Otherwise report the blocker.",
    parameters: Type.Object({
      projectPath: Type.String(),
      recoveryNote: Type.Optional(Type.String()),
    }),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      const paused = await productPaused(projectPath);
      if (!(await canPersist(projectPath))) {
        if (!underProjects(projectPath)) {
          return jsonResult({ ok: false, reason: "Unknown Unity project" });
        }
        const pending = await loadState(projectPath);
        if (!paused && pending.recoveryPending && !pending.recoveryReviewed) {
          Object.assign(pending, reviewDeveloperRecovery(pending));
          await saveState(pending);
        }
        return jsonResult({
          ok: true,
          projectPath,
          state: publicState(pending),
          buildCompatibility: {
            compatible: false,
            eligibleForQA: false,
            rebuildRequired: null,
            reason: "PROJECT_NOT_READY",
          },
          next: paused
            ? "PRODUCT_PAUSED_BY_OWNER: read-only inspection."
            : workflowNextInstruction(pending),
        });
      }
      const state = await loadState(projectPath);
      const status = await runCommand("git", ["-C", projectPath, "status", "--short"], 15000);
      const diff = await runCommand("git", ["-C", projectPath, "diff", "--stat"], 15000);
      const progressPath = path.join(workflowDir(projectPath), "TASK_PROGRESS.md");
      const progress = await readFile(progressPath, "utf8").catch(() => "");
      const facts = await collectFacts({
        projectPath,
        expectedEditorVersion: PINNED_EDITOR,
        exePath: state.buildPath,
        buildCommit: state.commitSha,
      });
      const { exeExists: buildExists, dataExists } = facts;
      const buildCompatibility = inspectCompatibility(
        state,
        facts,
        status.code === 0 && diff.code === 0,
      );
      // A previously registered build is not available for QA if its artifacts are gone.
      if (!paused && state.buildVerified && (!buildExists || !dataExists)) {
        state.buildVerified = false;
        state.qaVerified = false;
        state.qaFrame = undefined;
        if (state.stage !== "BLOCKED") {
          state.stage = state.editorVerified ? "EDITOR_VERIFIED" : "NEW";
        }
        state.recoveryPending = true;
        state.recoveryReviewed = false;
        state.lastError = "Recorded verified build files are missing";
        await saveState(state);
      }
      const note =
        stringValue(params.recoveryNote) ??
        (state.recoveryPending &&
        !state.recoveryReviewed &&
        !state.buildVerified &&
        !status.code &&
        !diff.code
          ? `No verified build exists. Git status: ${status.stdout.slice(0, 1500)}. Reassign Developer to inspect the existing scene/source, fix ${state.lastError ?? "missing verified build"}, and register a fresh build without recreating the project.`
          : undefined);
      if (!paused && note && !status.code && !diff.code && state.stage !== "BLOCKED") {
        Object.assign(state, reviewDeveloperRecovery(state));
        await mkdir(path.dirname(progressPath), { recursive: true });
        await appendFile(
          path.join(workflowDir(projectPath), "RECOVERY_HISTORY.md"),
          `\n## Recovery ${new Date().toISOString()}\n${note}\n`,
          "utf8",
        );
        await saveState(state);
      }
      return jsonResult({
        ok: status.code === 0 && diff.code === 0,
        recoveryRecorded: Boolean(
          !paused && note && !status.code && !diff.code && state.stage !== "BLOCKED",
        ),
        projectPath,
        head: facts.headSha,
        buildCompatibility,
        gitStatus: status.stdout || status.stderr,
        diff: diff.stdout,
        state: publicState(state),
        finalReceipt: approvedBuildReceipt(state),
        buildExists,
        dataExists,
        progress: progress.slice(-5000),
        next: paused
          ? "PRODUCT_PAUSED_BY_OWNER: read-only inspection."
          : workflowNextAction(state) === "SPAWN_QA" && !buildCompatibility.eligibleForQA
            ? `Do not start QA. Inspect buildCompatibility (${buildCompatibility.reason}) and report the blocker if unresolved.`
            : workflowNextInstruction(state),
      });
    },
  };
}
