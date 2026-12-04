import assert from "node:assert/strict";
import test from "node:test";
import { developerRecoveryContext, reconcileDeveloperList } from "./developer-recovery.ts";
import { emptyState } from "./logic.ts";

test("a killed registry child with no session-entry status releases exactly its binding", () => {
  const state = {
    ...emptyState("D:/Projects/Game"),
    managerSessionKey: "manager",
    developerSessionKey: "child",
    developerRunId: "run",
    developerStallReason: "Pipeline stalled",
    lastError: "PIPELINE_UNAVAILABLE",
  };
  const row = { sessionKey: "child", runId: "run", status: "killed" };
  const data = {
    status: "ok",
    action: "list",
    requesterSessionKey: "manager",
    active: [],
    recent: [row],
  };
  const recovered = reconcileDeveloperList(state, { details: data });
  assert.ok(recovered);
  assert.equal(recovered.developerSessionKey, undefined);
  assert.equal(recovered.recoveryPending, true);
  assert.match(developerRecoveryContext(recovered), /Pipeline stalled/);
  assert.equal(reconcileDeveloperList(state, { details: { ...data, active: [row] } }), undefined);
  assert.equal(
    reconcileDeveloperList(state, { details: { ...data, recent: [{ ...row, runId: "old" }] } }),
    undefined,
  );
  assert.equal(
    reconcileDeveloperList(state, { details: { ...data, requesterSessionKey: "other" } }),
    undefined,
  );
  assert.equal(reconcileDeveloperList(state, { details: { ...data, recent: [] } }), undefined);
  assert.equal(
    reconcileDeveloperList(state, { result: { content: [{ text: JSON.stringify(data) }] } })
      ?.lastChildOutcome,
    "killed",
  );
});

test("deferred dispatch envelope retains the exact registry result", () => {
  const state = {
    ...emptyState("D:/Projects/Game"),
    managerSessionKey: "manager",
    developerSessionKey: "child",
  };
  const data = {
    status: "ok",
    action: "list",
    requesterSessionKey: "manager",
    active: [],
    recent: [{ sessionKey: "child", runId: "run", status: "killed" }],
  };
  const wrapped = {
    content: [
      {
        text: JSON.stringify({
          tool: { name: "subagents" },
          result: { content: [{ text: JSON.stringify(data) }] },
        }),
      },
    ],
  };
  assert.equal(reconcileDeveloperList(state, wrapped)?.lastChildOutcome, "killed");
});
