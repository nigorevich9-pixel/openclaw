import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { finalizationDecision, recoveryInstruction } from "./finalization.ts";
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
});
