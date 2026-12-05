import { appendFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { loadState, projectForSession, saveState, workflowDir } from "./io.js";
import { canManagerRecover, MANAGER_UNBLOCK_LIMIT, workflowNextInstruction } from "./logic.js";
import { jsonResult, publicState, stringValue, underProjects } from "./support.js";

// The assigned Manager owns recovery, but cannot manufacture production evidence.
export function recoverTool(ctx: { agentId?: string; sessionKey?: string }) {
  return {
    name: "workflow_recover",
    label: "Recover blocked Unity workflow",
    description:
      "Assigned Manager only. Review failed runs and change the recovery strategy, then unblock without advancing or verifying any stage. Also works before the product folder exists. Limited to three distinct recovery plans per checkpoint.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        failureKind: Type.Union([
          Type.Literal("model"),
          Type.Literal("infrastructure"),
          Type.Literal("development"),
          Type.Literal("orchestration"),
          Type.Literal("unknown"),
        ]),
        diagnosis: Type.String({
          description: "Concrete evidence from failed runs or tool errors.",
        }),
        strategy: Type.String({
          description: "What will be done differently on the next attempt.",
        }),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      const bound = await projectForSession(ctx.sessionKey);
      if (
        ctx.agentId !== "main" ||
        !ctx.sessionKey ||
        !underProjects(projectPath) ||
        !bound ||
        path.resolve(bound).toLowerCase() !== projectPath.toLowerCase()
      ) {
        return jsonResult({
          ok: false,
          reason: "Only the assigned Manager may recover this workflow.",
        });
      }
      const state = await loadState(bound);
      if (state.managerSessionKey !== ctx.sessionKey) {
        return jsonResult({
          ok: false,
          reason: "Only the current assigned Manager may recover this workflow.",
        });
      }
      const failureKind = stringValue(params.failureKind);
      const diagnosis = stringValue(params.diagnosis)?.trim();
      const strategy = stringValue(params.strategy)?.trim();
      if (
        !failureKind ||
        !["model", "infrastructure", "development", "orchestration", "unknown"].includes(
          failureKind,
        ) ||
        !diagnosis ||
        !strategy ||
        diagnosis.length > 2000 ||
        strategy.length > 2000
      ) {
        return jsonResult({
          ok: false,
          reason:
            "Provide failureKind, factual diagnosis and a changed strategy (each up to 2000 characters).",
        });
      }
      if (!canManagerRecover(state)) {
        return jsonResult({
          ok: false,
          reason:
            "Recovery requires a blocked, unfinished workflow with no active child and an available recovery plan budget.",
          state: publicState(state),
        });
      }
      const checkpoint = state.previousStage ?? "NEW";
      const attempts =
        state.managerRecovery?.checkpoint === checkpoint ? state.managerRecovery.attempts : [];
      const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
      if (attempts.some((attempt) => normalize(attempt.strategy) === normalize(strategy))) {
        return jsonResult({
          ok: false,
          reason:
            "This recovery strategy has already been tried at this checkpoint. Diagnose the failure and change the actual approach.",
          state: publicState(state),
        });
      }
      const next = {
        ...state,
        stage: checkpoint,
        previousStage: undefined,
        blockedReason: undefined,
        developerIncompleteRuns: 0,
        qaInfrastructureFailures: 0,
        qaRejectionCode: undefined,
        qaRejectionCount: 0,
        consecutiveFailures: 0,
        failures: [],
        blockedFingerprints: [],
        recoveryPending: !state.buildVerified,
        recoveryReviewed: true,
        managerRecovery: {
          checkpoint,
          attempts: [...attempts, { failureKind, diagnosis, strategy }],
        },
        updatedAt: new Date().toISOString(),
      };
      await appendFile(
        path.join(workflowDir(bound), "RECOVERY_HISTORY.md"),
        `\n## Manager recovery ${next.updatedAt} (${attempts.length + 1}/${MANAGER_UNBLOCK_LIMIT})\nPrevious blocker: ${state.blockedReason}\nCheckpoint: ${checkpoint}\nFailure kind: ${failureKind}\nDiagnosis: ${diagnosis}\nChanged strategy: ${strategy}\nPrevious counters: Developer=${state.developerIncompleteRuns ?? 0}, QA=${state.qaInfrastructureFailures ?? 0}, tool failures=${state.consecutiveFailures}\n`,
        "utf8",
      );
      await saveState(next);
      return jsonResult({
        ok: true,
        state: publicState(next),
        next: workflowNextInstruction(next),
      });
    },
  };
}
