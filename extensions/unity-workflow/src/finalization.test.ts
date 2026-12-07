import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  blockUnresolvedManager,
  developerFinalizationDecision,
  finalizationDecision,
  recoveryInstruction,
} from "./finalization.ts";
import { workflowDir } from "./io.ts";
import { emptyState } from "./logic.ts";

const root = path.resolve("project-parent", "shape-clicker");
const state = emptyState(root);
const approved = {
  ...state,
  stage: "QA_PASSED" as const,
  buildVerified: true,
  qaVerified: true,
  buildPath: "D:\\Projects\\shape-clicker\\Builds\\new\\shape-clicker.exe",
  buildId: "new",
  commitSha: "commit",
  exeSha256: "hash",
};
test("finalization refuses silent abandonment but not active children or actual blocked state", () => {
  assert.equal(finalizationDecision(state, "NO_REPLY", false)?.action, "revise");
  assert.equal(
    finalizationDecision({ ...state, developerSessionKey: "dev" }, "NO_REPLY", false),
    undefined,
  );
  assert.equal(
    finalizationDecision({ ...state, qaSessionKey: "qa" }, "NO_REPLY", false),
    undefined,
  );
  assert.equal(finalizationDecision({ ...state, stage: "BLOCKED" }, "blocked", false), undefined);
});

test("manager must try recovery instead of abandoning a blocked Developer workflow", () => {
  const blocked = {
    ...state,
    stage: "BLOCKED" as const,
    previousStage: "NEW" as const,
    developerIncompleteRuns: 3,
    blockedReason: "Developer ended 3 consecutive runs without a verified milestone or build.",
  };
  assert.match(
    finalizationDecision(blocked, "blocked", false)?.retry?.instruction ?? "",
    /workflow_recover/,
  );
  assert.match(recoveryInstruction(blocked, "blocked", true) ?? "", /workflow_recover/);
});
test("a text-only Developer response gets one actionable retry, not a verified task outcome", () => {
  const messages = [
    { role: "user", content: "Implement the scene" },
    {
      role: "assistant",
      content: [{ type: "text", text: "First, let me check the project: </tool_call>" }],
    },
  ];
  const decision = developerFinalizationDecision(state, messages);
  assert.equal(decision?.action, "revise");
  assert.equal(decision?.action === "revise" ? decision.retry.maxAttempts : undefined, 1);
  assert.equal(
    developerFinalizationDecision({ ...state, buildVerified: true }, messages),
    undefined,
  );
  assert.equal(
    developerFinalizationDecision(state, [
      ...messages,
      { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
    ]),
    undefined,
  );
});
test("QA-approved path is authoritative and machine receipt includes build identity", () => {
  assert.equal(
    finalizationDecision(
      approved,
      "SUCCESS D:\\Projects\\shape-clicker\\Builds\\old\\shape-clicker.exe",
      true,
    )?.action,
    "revise",
  );
  const result = finalizationDecision(approved, `SUCCESS: ${approved.buildPath}`, true);
  assert.equal(result?.action, "continue");
  assert.match(result?.finalPresentation?.blocks[0]?.text ?? "", /Build ID: new/);
});
test("workflow documents are outside the Unity product root", () => {
  assert.equal(
    workflowDir(root),
    path.join(path.dirname(root), ".unity-workflows", "shape-clicker"),
  );
});

test("terminal fallback wakes silent uncompleted manager and corrects stale delivery, without waking active children", () => {
  assert.match(recoveryInstruction(state, "NO_REPLY", true) ?? "", /workflow_inspect/);
  assert.match(recoveryInstruction(approved, "NO_REPLY", true) ?? "", /Build ID: new/);
  assert.match(
    recoveryInstruction(
      approved,
      "SUCCESS D:\\Projects\\shape-clicker\\Builds\\old\\shape-clicker.exe",
      true,
    ) ?? "",
    /Build ID: new/,
  );
  assert.equal(recoveryInstruction(approved, `SUCCESS: ${approved.buildPath}`, true), undefined);
  assert.equal(recoveryInstruction({ ...state, qaSessionKey: "qa" }, "NO_REPLY", true), undefined);
  assert.match(
    recoveryInstruction(state, "BLOCKED: waiting for Developer", true) ?? "",
    /sessions_spawn/,
  );
  const blocked = blockUnresolvedManager(state);
  assert.equal(blocked.stage, "BLOCKED");
  assert.match(blocked.blockedReason ?? "", /SPAWN_DEVELOPER/);
  assert.match(recoveryInstruction(blocked, "anything", true) ?? "", /workflow_recover/);
});

test("verified Developer gets authoritative handoff without more model report generation", () => {
  const result = developerFinalizationDecision(
    { ...approved, qaVerified: false, lastEditorFrame: "Logs/frame.png" },
    [],
    true,
  );
  assert.equal(result?.action, "continue");
  assert.match(
    (result?.action === "continue" ? result.finalPresentation.blocks[0]?.text : "") ?? "",
    /BUILD_VERIFIED.*READY_FOR_QA/,
  );
  assert.match(
    (result?.action === "continue" ? result.finalPresentation.blocks[0]?.text : "") ?? "",
    /Logs\/frame.png/,
  );
});
