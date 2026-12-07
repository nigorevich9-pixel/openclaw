import assert from "node:assert/strict";
import test from "node:test";
import { emptyState, markDeveloperProgress } from "./logic.ts";
import {
  stalledDeveloper,
  managerWaitNudge,
  WATCHDOG_IDLE_MS,
  WATCHDOG_HANDOFF_MS,
  watchdogSignal,
  WATCHDOG_INTERVAL_MS,
  WATCHDOG_PROGRESS_MS,
} from "./watchdog.ts";

test("watchdog threshold is independent of tool completion and resets on progress or replacement", () => {
  const now = Date.parse("2026-12-04T13:00:00Z");
  const state = {
    ...emptyState("D:/Projects/Game"),
    managerSessionKey: "agent:main:dashboard:manager",
    developerSessionKey: "agent:developer:subagent:child",
    developerRunId: "run-1",
    developerLastActivity: new Date(now).toISOString(),
  };
  assert.equal(WATCHDOG_INTERVAL_MS, 30_000);
  assert.equal(stalledDeveloper(state, now + WATCHDOG_IDLE_MS - 1), undefined);
  const stalled = stalledDeveloper(state, now + WATCHDOG_IDLE_MS);
  assert.ok(stalled);
  assert.equal(stalledDeveloper(state, now + WATCHDOG_IDLE_MS + 30_000), stalled);
  assert.equal(
    stalledDeveloper(
      { ...state, developerLastActivity: new Date(now + 1000).toISOString() },
      now + WATCHDOG_IDLE_MS,
    ),
    undefined,
  );
  assert.notEqual(
    stalledDeveloper({ ...state, developerRunId: "run-2" }, now + WATCHDOG_IDLE_MS),
    stalled,
  );
  assert.equal(
    stalledDeveloper({ ...state, developerSessionKey: undefined }, now + WATCHDOG_IDLE_MS),
    undefined,
  );
});

test("busy developer without new milestone stalls, repeated milestone does not reset timer", () => {
  const now = Date.now();
  const state = {
    ...emptyState("game"),
    managerSessionKey: "manager",
    developerSessionKey: "developer",
    developerRunId: "run",
    developerLastActivity: new Date(now).toISOString(),
    developerLastProgress: new Date(now - WATCHDOG_PROGRESS_MS).toISOString(),
    developerMilestones: ["compiled"],
  };
  const stalled = stalledDeveloper(state, now);
  assert.ok(stalled);
  assert.equal(stalledDeveloper(markDeveloperProgress(state, "compiled"), now), stalled);
  assert.equal(stalledDeveloper(markDeveloperProgress(state, "EDITOR_VERIFIED"), now), undefined);
});

test("busy-polling manager receives a stall prompt even during active wait loop", () => {
  const now = Date.now();
  const state = {
    ...emptyState("game"),
    managerSessionKey: "manager",
    developerSessionKey: "developer",
    developerRunId: "run",
    developerLastActivity: new Date(now).toISOString(),
    developerLastProgress: new Date(now - WATCHDOG_PROGRESS_MS).toISOString(),
  };
  const notified = new Map<string, string>();
  assert.match(
    managerWaitNudge("subagents", { action: "wait" }, state, notified, now) ?? "",
    /watchdog/,
  );
  assert.equal(managerWaitNudge("subagents", { action: "wait" }, state, notified, now), undefined);
  assert.equal(managerWaitNudge("subagents", { action: "list" }, state, notified, now), undefined);
  assert.match(
    managerWaitNudge(
      "dispatch_action",
      { id: "core:subagents", args: { action: "wait" } },
      { ...state, developerRunId: "new" },
      notified,
      now,
    ) ?? "",
    /watchdog/,
  );
});

test("sessions_yield is nudged once and a verified build is not diagnosed as stalled development", () => {
  const now = Date.now();
  const state = {
    ...emptyState("game"),
    managerSessionKey: "manager",
    developerSessionKey: "developer",
    developerRunId: "run",
    developerLastProgress: new Date(now - WATCHDOG_PROGRESS_MS).toISOString(),
  };
  assert.match(managerWaitNudge("sessions_yield", {}, state, new Map(), now) ?? "", /watchdog/);
  assert.equal(stalledDeveloper({ ...state, buildVerified: true }, now), undefined);
});

test("a verified build waiting on a developer report has a separate bounded handoff signal", () => {
  const now = Date.now();
  const state = {
    ...emptyState("game"),
    managerSessionKey: "manager",
    developerSessionKey: "developer",
    developerRunId: "run",
    buildVerified: true,
    buildId: "build-1",
    developerLastProgress: new Date(now).toISOString(),
  };
  assert.equal(watchdogSignal(state, now + WATCHDOG_HANDOFF_MS - 1), undefined);
  assert.match(watchdogSignal(state, now + WATCHDOG_HANDOFF_MS) ?? "", /handoff/);
  assert.match(
    managerWaitNudge("sessions_yield", {}, state, new Map(), now + WATCHDOG_HANDOFF_MS) ?? "",
    /BUILD_VERIFIED/,
  );
  assert.equal(
    watchdogSignal({ ...state, developerSessionKey: undefined }, now + WATCHDOG_HANDOFF_MS),
    undefined,
  );
});
