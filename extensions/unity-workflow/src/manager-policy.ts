import path from "node:path";
import { approvedBuildReceipt } from "./finalization.js";
import { workflowDir } from "./io.js";
import type { WorkflowState } from "./logic.js";
import { nested, stringValue } from "./support.js";

// Manager owns orchestration and acceptance, never production execution.
export function managerBlockReason(
  tool: string,
  params: Record<string, unknown>,
  state: WorkflowState,
): string | undefined {
  const action =
    tool === "dispatch_action" ? (stringValue(params.id) ?? "").split(/[:/]/).at(-1) : tool;
  if (
    [
      "read",
      "workflow_inspect",
      "sessions_spawn",
      "sessions_list",
      "sessions_history",
      "sessions_send",
      "subagents",
      "session_status",
      "tool_search",
      "tool_describe",
    ].includes(action ?? "")
  )
    return;
  if (action === "write" || action === "edit") {
    const target =
      stringValue(params.path) ??
      stringValue(params.file_path) ??
      stringValue(nested(params, "path")) ??
      stringValue(nested(params, "file_path"));
    if (target && path.isAbsolute(target)) {
      const normalized = path.resolve(target).toLowerCase();
      const docs = workflowDir(state.projectPath);
      if (
        ["ACCEPTANCE_CRITERIA.md", "TASK_PROGRESS.md"].some(
          (file) => normalized === path.join(docs, file).toLowerCase(),
        )
      )
        return;
      if (approvedBuildReceipt(state)) {
        const kb = path.resolve("D:/Projects/unity-game-studio/knowledge-base").toLowerCase();
        if (normalized.startsWith(kb + path.sep) && normalized.endsWith(".md")) return;
      }
    }
  }
  return "Manager is orchestration-only: delegate project creation, code, shell commands, knowledge searches and testing to Developer or QA. Use workflow_inspect, child reports and external acceptance/progress files.";
}
