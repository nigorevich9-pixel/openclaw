import assert from "node:assert/strict";
import test from "node:test";
import {
  developerRecoveryContext,
  reconcileChildList,
  terminalQa,
  qaRejection,
} from "./developer-recovery.ts";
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
  const recovered = reconcileChildList(state, { details: data });
  assert.ok(recovered);
  assert.equal(recovered.developerSessionKey, undefined);
  assert.equal(recovered.recoveryPending, true);
  assert.match(developerRecoveryContext(recovered), /Pipeline stalled/);
  assert.equal(reconcileChildList(state, { details: { ...data, active: [row] } }), undefined);
  assert.equal(
    reconcileChildList(state, { details: { ...data, recent: [{ ...row, runId: "old" }] } }),
    undefined,
  );
  assert.equal(
    reconcileChildList(state, { details: { ...data, requesterSessionKey: "other" } }),
    undefined,
  );
  assert.equal(reconcileChildList(state, { details: { ...data, recent: [] } }), undefined);
  assert.equal(
    reconcileChildList(state, { result: { content: [{ text: JSON.stringify(data) }] } })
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
  assert.equal(reconcileChildList(state, wrapped)?.lastChildOutcome, "killed");
});

test("a terminal QA run releases its slot even while delivery is pending", () => {
  const state = {
    ...emptyState("game"),
    managerSessionKey: "manager",
    qaSessionKey: "qa",
    qaRunId: "run",
  };
  const row = { sessionKey: "qa", runId: "run", status: "failed", deliveryStatus: "pending" };
  const data = {
    action: "list",
    status: "ok",
    requesterSessionKey: "manager",
    recent: [row],
    active: [],
  };
  assert.equal(reconcileChildList(state, { details: data })?.qaSessionKey, undefined);
  assert.ok(reconcileChildList(state, { details: data }));
  assert.equal(reconcileChildList(state, { details: { ...data, active: [row] } }), undefined);
  assert.equal(reconcileChildList({ ...state, qaRunId: "new" }, { details: data }), undefined);
});

test("five QA terminal runs without a verdict block infrastructure instead of invalidating the build", () => {
  let state = { ...emptyState("game"), buildVerified: true, buildId: "build", exeSha256: "hash" };
  for (let i = 0; i < 5; i++) state = { ...state, ...terminalQa(state) };
  assert.equal(state.stage, "BLOCKED");
  assert.equal(state.buildVerified, true);
  assert.equal(state.qaFailed, false);
  assert.equal(state.exeSha256, "hash");
  assert.equal(terminalQa({ ...state, qaVerified: true }).qaInfrastructureFailures, 0);
});

test("five identical QA frame rejections block without discarding build", () => {
  let state = { ...emptyState("game"), buildVerified: true };
  for (let i = 0; i < 5; i++) state = { ...state, ...qaRejection(state, "QA_FRAME_INVALID") };
  assert.equal(state.stage, "BLOCKED");
  assert.equal(state.buildVerified, true);
  assert.equal(state.qaFailed, false);
});
