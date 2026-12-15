import path from "node:path";
import { approvedBuildReceipt } from "./finalization.js";
import { workflowDir } from "./io.js";
import { workflowNextInstruction, type WorkflowState } from "./logic.js";
import { nested, shellCommand, stringValue } from "./support.js";

// Shared Knowledge memory. The manager records outcomes and reads them on later
// runs. Workspace file ingestion and bulk publish stay blocked.
const MANAGER_KNOWLEDGE = new Set([
  "knowledge_status",
  "knowledge_grep",
  "knowledge_lookup",
  "knowledge_record",
  "knowledge_records",
  "knowledge_connections",
  "knowledge_history",
  "knowledge_timeline",
  "knowledge_chronicle_day",
  "knowledge_chronicle_since",
  "knowledge_chronicle_last_seen",
  "knowledge_ontology",
  "knowledge_diagnostics",
  "knowledge_evidence_read",
  "knowledge_mutation",
  "knowledge_revision",
  "knowledge_remember",
  "knowledge_correct",
  "knowledge_supersede",
  "knowledge_withdraw",
  "knowledge_resume",
  "knowledge_save_page",
  "knowledge_create_claim",
  "knowledge_edit_body",
]);

// Manager owns orchestration and acceptance, never production execution.
export function managerBlockReason(
  tool: string,
  params: Record<string, unknown>,
  state?: WorkflowState,
): string | undefined {
  const action =
    tool === "dispatch_action" ? (stringValue(params.id) ?? "").split(/[:/]/).at(-1) : tool;
  const production =
    action?.startsWith("unity_") ||
    action === "workflow_advance" ||
    /\bunity(?:\.exe)?\b/i.test(shellCommand(tool, params) ?? "");
  // Even the first Unity production call must not bypass the Manager role.
  if (!state && !production) {
    return;
  }
  if (
    state &&
    (action === "sessions_yield" ||
      action === "agents_wait" ||
      (action === "subagents" && (params.action ?? nested(params, "action")) === "wait"))
  ) {
    return state.developerSessionKey || state.qaSessionKey
      ? undefined
      : workflowNextInstruction(state);
  }
  if (
    [
      "read",
      "workflow_inspect",
      "workflow_recover",
      "sessions_spawn",
      "sessions_list",
      "sessions_history",
      "sessions_send",
      "subagents",
      "session_status",
      "tool_search",
      "tool_describe",
    ].includes(action ?? "") ||
    MANAGER_KNOWLEDGE.has(action ?? "")
  )
    return;
  if (state && (action === "write" || action === "edit")) {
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
      if (path.basename(normalized) === "acceptance_criteria.md") {
        return `Assigned product is ${state.projectPath}. Write ${path.join(docs, "ACCEPTANCE_CRITERIA.md")} before spawning Developer.`;
      }
      if (approvedBuildReceipt(state)) {
        const kb = path.resolve("D:/Projects/unity-game-studio/knowledge-base").toLowerCase();
        if (normalized.startsWith(kb + path.sep) && normalized.endsWith(".md")) return;
      }
    }
  }
  return "Manager is orchestration-only: delegate project creation, code, shell commands and testing to Developer or QA. Use workflow_inspect, child reports, external acceptance/progress files, and Knowledge memory (knowledge_remember, knowledge_grep).";
}
