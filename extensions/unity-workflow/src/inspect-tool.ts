import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { reviewDeveloperRecovery } from "./developer-recovery.js";
import { approvedBuildReceipt } from "./finalization.js";
import {
  dataDirForExe,
  fileExists,
  gitHead,
  loadState,
  runCommand,
  saveState,
  workflowDir,
} from "./io.js";
import { DEVELOPER_NO_PROGRESS_LIMIT, workflowNextInstruction } from "./logic.js";
import { canPersist, jsonResult, publicState, stringValue, underProjects } from "./support.js";

export function inspectTool() {
  return {
    name: "workflow_inspect",
    label: "Inspect existing Unity work",
    description:
      "Read actual Git status and build evidence. If a terminal Developer left no recorded executable, recovery is recorded automatically. If a build exists or an operation is blocked, provide recoveryNote describing the observed result and changed strategy.",
    parameters: Type.Object({
      projectPath: Type.String(),
      recoveryNote: Type.Optional(Type.String()),
    }),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!(await canPersist(projectPath))) {
        if (!underProjects(projectPath)) {
          return jsonResult({ ok: false, reason: "Unknown Unity project" });
        }
        const pending = await loadState(projectPath);
        if (pending.recoveryPending && !pending.recoveryReviewed) {
          Object.assign(pending, reviewDeveloperRecovery(pending));
          await saveState(pending);
        }
        return jsonResult({
          ok: true,
          projectPath,
          state: publicState(pending),
          next: workflowNextInstruction(pending),
        });
      }
      const state = await loadState(projectPath);
      const status = await runCommand("git", ["-C", projectPath, "status", "--short"], 15000);
      const diff = await runCommand("git", ["-C", projectPath, "diff", "--stat"], 15000);
      const progressPath = path.join(workflowDir(projectPath), "TASK_PROGRESS.md");
      const progress = await readFile(progressPath, "utf8").catch(() => "");
      const buildExists = Boolean(state.buildPath && (await fileExists(state.buildPath)));
      const dataExists = Boolean(
        state.buildPath && (await fileExists(dataDirForExe(state.buildPath))),
      );
      // A previously registered build is not available for QA if its artifacts are gone.
      if (state.buildVerified && (!buildExists || !dataExists)) {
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
      if (note && !status.code && !diff.code) {
        Object.assign(state, reviewDeveloperRecovery(state));
        if (
          state.stage === "BLOCKED" &&
          ((state.qaInfrastructureFailures ?? 0) >= 5 ||
            (state.developerIncompleteRuns ?? 0) >= DEVELOPER_NO_PROGRESS_LIMIT)
        ) {
          // An agent note cannot clear the infrastructure retry ceiling.
          return jsonResult({ ok: false, reason: state.blockedReason, state: publicState(state) });
        }
        // Explicit recovery review permits a new strategy, without marking compilation/build successful.
        if (stringValue(params.recoveryNote) && state.blockedFingerprints.length > 0) {
          state.failures = [];
          state.blockedFingerprints = [];
          state.consecutiveFailures = 0;
          if (state.stage === "BLOCKED") state.stage = state.previousStage ?? "NEW";
          state.blockedReason = undefined;
        }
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
        recoveryRecorded: Boolean(note && !status.code && !diff.code),
        projectPath,
        head: await gitHead(projectPath),
        gitStatus: status.stdout || status.stderr,
        diff: diff.stdout,
        state: publicState(state),
        finalReceipt: approvedBuildReceipt(state),
        buildExists,
        dataExists,
        progress: progress.slice(-5000),
        next: workflowNextInstruction(state),
      });
    },
  };
}
