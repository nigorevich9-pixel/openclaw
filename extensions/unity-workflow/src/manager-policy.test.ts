import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { workflowDir } from "./io.ts";
import { emptyState } from "./logic.ts";
import { managerBlockReason } from "./manager-policy.ts";

const state = emptyState(path.resolve("D:/Projects/new-game"));
test("manager cannot execute production work even before project creation", () => {
  for (const tool of [
    "exec",
    "process",
    "unity_create_project",
    "unity_execute_script",
    "unity_build_windows",
    "workflow_advance",
    "computer",
    "nodes",
  ]) {
    assert.ok(managerBlockReason(tool, {}, state), tool);
    assert.ok(
      managerBlockReason("dispatch_action", { id: "plugin:" + tool, args: {} }, state),
      tool,
    );
  }
  assert.ok(
    managerBlockReason("write", { path: path.join(state.projectPath, "SetupScene.cs") }, state),
  );
  assert.ok(
    managerBlockReason("edit", { path: path.join(state.projectPath, "Assets", "Game.cs") }, state),
  );
});
test("manager can delegate and write acceptance criteria before physical creation", () => {
  for (const tool of [
    "read",
    "tool_search",
    "tool_describe",
    "sessions_spawn",
    "subagents",
    "workflow_inspect",
  ]) {
    assert.equal(managerBlockReason(tool, {}, state), undefined, tool);
  }
  assert.equal(
    managerBlockReason(
      "dispatch_action",
      { id: "sessions_spawn", args: { agentId: "developer" } },
      state,
    ),
    undefined,
  );
  assert.equal(
    managerBlockReason(
      "write",
      { path: path.join(workflowDir(state.projectPath), "ACCEPTANCE_CRITERIA.md") },
      state,
    ),
    undefined,
  );
  assert.ok(
    managerBlockReason(
      "write",
      { path: path.join(workflowDir(state.projectPath), "unity-workflow.json") },
      state,
    ),
  );
});
test("only verified QA permits manager knowledge-base updates, not implementation", () => {
  const params = {
    path: path.resolve("D:/Projects/unity-game-studio/knowledge-base/projects/new-game.md"),
  };
  assert.ok(managerBlockReason("write", params, state));
  const accepted = {
    ...state,
    qaVerified: true,
    buildVerified: true,
    buildPath: "game.exe",
    buildId: "id",
    commitSha: "sha",
    exeSha256: "hash",
  };
  assert.equal(managerBlockReason("write", params, accepted), undefined);
  assert.ok(managerBlockReason("exec", {}, accepted));
});
