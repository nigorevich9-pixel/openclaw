import assert from "node:assert/strict";
import test from "node:test";
import { observerPlanTool } from "./observer-plan.ts";

test("planning belongs to Observer chat, never the automated judge or other roles", () => {
  for (const agentId of ["main", "developer", "qa"]) {
    assert.equal(observerPlanTool({ agentId, sessionKey: "agent:observer:main" }), null);
  }
  for (const sessionKey of [
    undefined,
    "agent:main:main",
    "agent:observer:night-shapes",
    "agent:observer:subagent:abc",
    "agent:observer:cron:abc",
  ]) {
    assert.equal(observerPlanTool({ agentId: "observer", sessionKey }), null);
  }
  assert.equal(
    observerPlanTool({ agentId: "observer", sessionKey: "agent:observer:main" })?.name,
    "observer_plan",
  );
});
