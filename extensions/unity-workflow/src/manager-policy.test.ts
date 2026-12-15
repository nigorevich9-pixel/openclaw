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
  assert.ok(managerBlockReason("unity_create_project", {}, undefined));
  assert.ok(
    managerBlockReason("dispatch_action", { id: "unity_create_project", args: {} }, undefined),
  );
  assert.ok(managerBlockReason("exec", { command: "unity projects create Game" }, undefined));
});
test("manager can yield for a live child but not wait for a terminal one", () => {
  const active = { ...state, developerSessionKey: "child" };
  assert.equal(managerBlockReason("sessions_yield", {}, active), undefined);
  assert.equal(managerBlockReason("agents_wait", {}, active), undefined);
  assert.match(managerBlockReason("sessions_yield", {}, state) ?? "", /developer/i);
  assert.match(managerBlockReason("subagents", { action: "wait" }, state) ?? "", /developer/i);
});
test("manager can delegate and write acceptance criteria before physical creation", () => {
  for (const tool of [
    "read",
    "tool_search",
    "tool_describe",
    "sessions_spawn",
    "subagents",
    "workflow_inspect",
    "workflow_recover",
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
test("manager can read and update Knowledge memory before QA passes", () => {
  for (const tool of [
    "knowledge_grep",
    "knowledge_record",
    "knowledge_remember",
    "knowledge_save_page",
    "knowledge_correct",
    "knowledge_supersede",
  ]) {
    assert.equal(managerBlockReason(tool, {}, state), undefined, tool);
    assert.equal(
      managerBlockReason("dispatch_action", { id: "plugin:knowledge:" + tool, args: {} }, state),
      undefined,
      tool,
    );
  }
  assert.equal(
    managerBlockReason(
      "knowledge_remember",
      {
        requestId: "7f3a1c2e-9b4d-4e8a-a1f6-2c5d8e3b7a94",
        attribution: "Manager session",
        excerpt: "QA passed",
        items: [{ kind: "event", text: "QA passed", subject: "qwen4-6" }],
      },
      state,
    ),
    undefined,
  );
  for (const tool of ["knowledge_attach_file", "knowledge_attach", "knowledge_publish_batch"]) {
    assert.match(managerBlockReason(tool, {}, state) ?? "", /orchestration-only/, tool);
  }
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
