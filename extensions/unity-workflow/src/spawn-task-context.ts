import { readFile } from "node:fs/promises";
import path from "node:path";
import { developerRecoveryContext } from "./developer-recovery.js";
import { hasVisualCriteria } from "./evidence.js";
import { workflowDir } from "./io.js";
import { developerRecipePointers } from "./knowledge.js";
import type { WorkflowState } from "./logic.js";
import { spawnScopeNote, type SpawnScope } from "./spawn-scope.js";
import { prepareSpawnTask } from "./support.js";

// REL-3.1 line-cap ratchet: the sessions_spawn task-context builder and params
// rewrite extracted verbatim from index.ts so the plugin entry stays within
// the 700-line cap. Behavior is unchanged.

export type SpawnTaskNotesInput = {
  spawnProject: string;
  agentId: string;
  label?: string;
  state: WorkflowState | undefined;
  admittedScope: SpawnScope;
  criteria: string;
};

export function spawnTaskNotes(input: SpawnTaskNotesInput): string[] {
  const { spawnProject, agentId, label, state: stateForSpawn, admittedScope, criteria } = input;
  const docs = workflowDir(spawnProject);
  const context = `Assigned product root: ${spawnProject}. Developer owns physical project initialization if absent (unity_create_project with exact name and parent). Studio is instructions only. Read ${path.join(docs, "ACCEPTANCE_CRITERIA.md")} and ${path.join(docs, "TASK_PROGRESS.md")}; inspect existing work first. ${agentId === "qa" ? `Test exact recorded build ${stateForSpawn?.buildPath ?? "none"} (buildId ${stateForSpawn?.buildId ?? "none"}); on FAIL call workflow_advance stage QA_FAILED with buildId, defect and playerLog (fresh error excerpt or explicit reason unavailable).` : stateForSpawn?.qaFailed ? "Read the fresh QA Player.log and diagnose the concrete cause before rebuilding." : ""}`;
  return [
    context,
    label === "studio-capability-qa"
      ? "DIAGNOSTIC ONLY: report capability evidence to Manager; do not call workflow_advance or record a product verdict. Existing grant and build restrictions apply."
      : "",
    spawnScopeNote(admittedScope) ?? "",
    agentId === "qa" && stateForSpawn?.lastEditorFrame
      ? `Reference Game View for this build: ${path.resolve(spawnProject, stateForSpawn.lastEditorFrame)} (native size: ${stateForSpawn.editorViewport ?? "read PNG dimensions"}).`
      : "",
    stateForSpawn?.managerRecovery?.checkpoint === stateForSpawn?.stage &&
    stateForSpawn?.managerRecovery?.attempts.at(-1)
      ? `Manager recovery plan: ${JSON.stringify(stateForSpawn.managerRecovery.attempts.at(-1))}. Follow this changed strategy; do not repeat the prior failure.`
      : "",
    agentId === "developer"
      ? developerRecipePointers(stateForSpawn, hasVisualCriteria(criteria))
      : "",
    agentId === "developer"
      ? "Use the acceptance viewport (default 1280x720). Set a fixed Game View and matching standalone PlayerSettings window size before building. Check the actual Game View pixel dimensions, save an unscaled PNG. For a returned visual defect, also launch the rebuilt EXE at that viewport and check the reported region before handing it to independent QA. At each visual check record workflow_advance EDITOR_VERIFIED with scenePath and screenshotPath. For an incomplete frame send passed=false and defect immediately. On success describe every visible criterion in visualEvidence."
      : "Read D:/Projects/unity-game-studio/workflows/windows-game-qa/SKILL.md. Use its repo launcher with -ReferenceFrame set to the absolute verified Game View PNG when available. After a successful verdict stop your player and run the documented project-specific Editor cleanup. Launch with -OutDir <project>/Logs/QA. For static criteria use only launcher and view_image; no computer or file.fetch needed. For interactive criteria the owner game-window grant allows computer list_windows, bring_to_front, get_window_state, left_click, right_click, left_click_drag, type, and key on the registered player window only. right_click and left_click_drag do not hold a button. Check the current node capability and owner grant before using sustained input. Unsupported or denied input is BLOCKED, not a product defect. Launch before checking focus. Focus that windowRef and inspect a fresh observation before input. Never close unrelated windows. After splash use -Action capture -ManifestPath on the same node, inspect returned PNG; submit its path as beforeScreenshot (not the sidecar). On tooling failure report BLOCKED, not QA_FAILED.",
    "For interactive criteria, record EDITOR_VERIFIED on committed source with scenePath, screenshotPath, beforeScreenshot, afterScreenshot and interactionEvidence before build. QA report exact buildId; use stage QA_FAILED for a negative verdict. Consult the shared KB before implementation and record hypotheses and results.",
    agentId === "developer" ? developerRecoveryContext(stateForSpawn) : "",
    agentId === "developer"
      ? `For prior attempts read ${path.join(docs, "RECOVERY_HISTORY.md")} if needed.`
      : "",
  ];
}

export type SpawnTaskDecision =
  | { block: true; blockReason: string }
  | { params: Record<string, unknown> };

export async function spawnTaskDecision(input: {
  spawnProject: string;
  agentId: string;
  label?: string;
  task?: string;
  toolName?: string;
  params: Record<string, unknown>;
  state: WorkflowState | undefined;
  admittedScope: SpawnScope;
}): Promise<SpawnTaskDecision | undefined> {
  const {
    spawnProject,
    agentId,
    label,
    task,
    toolName,
    params,
    state: stateForSpawn,
    admittedScope,
  } = input;
  const docs = workflowDir(spawnProject);
  const criteria = await readFile(path.join(docs, "ACCEPTANCE_CRITERIA.md"), "utf8").catch(
    () => "",
  );
  if (!criteria.trim()) {
    return {
      block: true,
      blockReason: `Write ${path.join(docs, "ACCEPTANCE_CRITERIA.md")} before spawning. Then sessions_spawn ${JSON.stringify({ agentId, mode: "run", task: "Implement or verify the assigned acceptance criteria" })}.`,
    };
  }
  const prepared = prepareSpawnTask(
    task ?? "",
    spawnTaskNotes({ spawnProject, agentId, label, state: stateForSpawn, admittedScope, criteria })
      .filter(Boolean)
      .join("\n"),
  );
  if (toolName === "sessions_spawn") {
    const { message: _message, ...rest } = params;
    return { params: { ...rest, task: prepared } };
  }
  const key = params.args ? "args" : "arguments";
  const { message: _message, ...args } = params[key] as Record<string, unknown>;
  return {
    params: {
      ...params,
      [key]: { ...args, task: prepared },
    },
  };
}
