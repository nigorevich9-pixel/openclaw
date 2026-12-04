import assert from "node:assert/strict";
import test from "node:test";
import { emptyState } from "./logic.ts";
import { stalledDeveloper, WATCHDOG_IDLE_MS, WATCHDOG_INTERVAL_MS } from "./watchdog.ts";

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
