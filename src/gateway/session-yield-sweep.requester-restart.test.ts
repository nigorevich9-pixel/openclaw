import assert from "node:assert";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import {
  compactSubagentRunForMemory,
  subagentRuns,
} from "../agents/subagents/registry/subagent-registry-memory.js";
import { resolveSessionYieldWait } from "../agents/subagents/registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadExactSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { startGatewayMaintenanceTimers } from "./server-maintenance.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";
import { sweepUnreachableSessionYields } from "./session-yield-sweep.js";
import { createGatewayMaintenanceStateForTest } from "./test-helpers.maintenance-state.js";

// mock-isolation: This reproduction does not own device-pair expiry workers.
vi.mock("../infra/device-bootstrap.js", () => ({
  startDevicePairSetupMaintenance: vi.fn(async () => 0),
}));

// P0.2 reproduction: a parked REQUESTER that is itself a registered subagent run
// (the control-3d-f1-manager incident, 2026-12-21) must not be failed by the
// yield sweep after a Gateway restart while its child QA run still owes the
// requester a completion or a registry-owned recovery wake.
//
// The registry rows below model the post-restart state: the production restore
// path (restoreSubagentRunsFromDisk in subagent-registry-persistence.ts) keeps
// the whole record through the JSON payload codec, compacts it for memory
// (compactSubagentRunForMemory) and retires completion authority for retained
// history rows. simulateRestartRestore applies exactly that transform.

// Runtime-generated ids: identifier-like literals get redacted on file write in
// this environment (observed 2026-12-24), which silently collided run ids and
// invalidated earlier repro runs. randomUUID keeps every id distinct and stable
// within one process.
const MANAGER_SESSION_KEY = "agent:main:subagent:parked-requester";
const MANAGER_RUN_ID = randomUUID();
const MANAGER_SESSION_ID = randomUUID();
const LIFECYCLE_REVISION = randomUUID();
const CHILD_RUN_ID = randomUUID();
const CHILD_SESSION_KEY = "agent:main:subagent:qa-child";
const STALE_WAKE_RUN_ID = randomUUID();

const seededRunIds: string[] = [];

afterEach(() => {
  for (const runId of seededRunIds.splice(0)) {
    subagentRuns.delete(runId);
  }
  resetProcessRegistryForTests();
  vi.restoreAllMocks();
});

function managerOwnRunRecord(): SubagentRunRecord {
  // markSubagentRunPausedAfterYield leaves: terminal execution without outcome,
  // pauseReason "sessions_yield", delivery cleared.
  return createSubagentRunRecord({
    runId: MANAGER_RUN_ID,
    childSessionKey: MANAGER_SESSION_KEY,
    childAgentId: "main",
    childSessionIdentity: {
      sessionId: MANAGER_SESSION_ID,
      lifecycleRevision: LIFECYCLE_REVISION,
    },
    requesterSessionKey: "agent:main:main",
    requesterAgentId: "main",
    completionTarget: "parent",
    expectsCompletionMessage: true,
    pauseReason: "sessions_yield",
    startedAt: 100,
    endedAt: 120,
  });
}

function qaChildRecord(
  // Partial: call sites override fields of the fixed child identity; runId stays
  // owned by the helper (a required Pick<…, "runId"> made every call site fail
  // strict typecheck and flagged the explicit runId as overwritten by the spread).
  overrides: Partial<Parameters<typeof createSubagentRunRecord>[0]>,
): SubagentRunRecord {
  return createSubagentRunRecord({
    runId: CHILD_RUN_ID,
    childSessionKey: CHILD_SESSION_KEY,
    childAgentId: "main",
    requesterSessionKey: MANAGER_SESSION_KEY,
    requesterAgentId: "main",
    expectsCompletionMessage: true,
    ...overrides,
  });
}

function simulateRestartRestore(...records: SubagentRunRecord[]): void {
  for (const record of records) {
    const retained = compactSubagentRunForMemory(record);
    subagentRuns.set(retained.runId, retained);
    // Retained history rows never own completion after a restart.
    subagentRuns.retireCompletionAuthority(retained);
    seededRunIds.push(retained.runId);
  }
}

async function seedParkedManagerSession() {
  const target = {
    agentId: "main",
    sessionKey: MANAGER_SESSION_KEY,
    sessionId: MANAGER_SESSION_ID,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  await replaceSessionEntry(target, {
    sessionId: target.sessionId,
    updatedAt: 100,
    lifecycleRevision: LIFECYCLE_REVISION,
    activeWriterRunId: MANAGER_RUN_ID,
    createdVia: "spawn" as const,
    spawnedBy: "agent:main:main",
  });
  for (const event of [
    { ts: 100, data: { phase: "start", startedAt: 100 } },
    {
      ts: 120,
      data: { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
    },
  ]) {
    await persistGatewaySessionLifecycleEvent({
      sessionKey: MANAGER_SESSION_KEY,
      agentId: "main",
      event: { ...event, runId: MANAGER_RUN_ID, sessionId: target.sessionId },
    });
  }
  const loaded = loadExactSessionEntry(target);
  assert.ok(loaded, "parked manager session entry must exist");
  expect(loaded.entry.status).toBeUndefined();
  expect(loaded.entry.lifecycleRunId).toBe(MANAGER_RUN_ID);
  return { target, entry: loaded.entry };
}

describe("parked subagent requester after Gateway restart (P0.2)", () => {
  it("control: an unreachable parked session with no registry rows is failed", async () =>
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const { target, entry } = await seedParkedManagerSession();
      const context = createContext([], () => cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const projection = createSessionRowProjectionFixture({
        cfg,
        store: { [MANAGER_SESSION_KEY]: entry },
        storePath: target.storePath,
      });
      bindSessionRowProjection(context, () => projection);
      try {
        await sweepUnreachableSessionYields(resolveGatewayContext, new AbortController().signal);
        const settled = loadExactSessionEntry(target);
        assert.ok(settled);
        expect(settled.entry.status).toBe("failed");
        expect(settled.entry.lastRunError).toContain("no registered continuation");
      } finally {
        projection.dispose();
      }
    }));

  it("control: a yield-batch wake owed by a restored running child keeps the requester", async () =>
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const { target, entry } = await seedParkedManagerSession();
      simulateRestartRestore(
        managerOwnRunRecord(),
        qaChildRecord({
          execution: { status: "running", startedAt: 110 },
          requesterSettleWake: {
            status: "pending",
            attemptCount: 0,
            requesterYieldBatch: true,
            requesterRunId: MANAGER_RUN_ID,
            batchRunIds: [CHILD_RUN_ID],
          },
        }),
      );
      const context = createContext([], () => cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const projection = createSessionRowProjectionFixture({
        cfg,
        store: { [MANAGER_SESSION_KEY]: entry },
        storePath: target.storePath,
      });
      bindSessionRowProjection(context, () => projection);
      const clock = createGatewaySchedulerClock();
      const timers = startGatewayMaintenanceTimers({
        ...createGatewayMaintenanceStateForTest(),
        scheduler: createTestGatewayScheduler(clock.clock),
        resolveGatewayContext,
      });
      try {
        await clock.advanceBy(60_000);
        const settled = loadExactSessionEntry(target);
        assert.ok(settled);
        expect(settled.entry.status).toBeUndefined();
      } finally {
        await timers.stopPeriodicTasks();
        await timers.skillUsageCleanup();
        projection.dispose();
      }
    }));

  // GAP B: the child reached terminal before the restart and still owes its
  // completion delivery, but its yield-batch wake was already consumed. The
  // requester's own waiting run makes ownWait resolve, and the early return
  // never consults the owed-children fallback below it.
  it("GAP B: a terminal child with pending delivery and no wake keeps the requester", async () =>
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const { target, entry } = await seedParkedManagerSession();
      simulateRestartRestore(
        managerOwnRunRecord(),
        qaChildRecord({ startedAt: 110, endedAt: 115 }),
      );
      const context = createContext([], () => cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const projection = createSessionRowProjectionFixture({
        cfg,
        store: { [MANAGER_SESSION_KEY]: entry },
        storePath: target.storePath,
      });
      bindSessionRowProjection(context, () => projection);
      const clock = createGatewaySchedulerClock();
      const timers = startGatewayMaintenanceTimers({
        ...createGatewayMaintenanceStateForTest(),
        scheduler: createTestGatewayScheduler(clock.clock),
        resolveGatewayContext,
      });
      try {
        await clock.advanceBy(60_000);
        const settled = loadExactSessionEntry(target);
        assert.ok(settled);
        // Correct behavior: the child still owes the requester its completion.
        expect(settled.entry.status).toBeUndefined();
      } finally {
        await timers.stopPeriodicTasks();
        await timers.skillUsageCleanup();
        projection.dispose();
      }
    }));

  // GAP A race: the child was running when the process stopped. Its restoration
  // recovery (settleRestartInterruptedSubagentRun) owes the requester a wake,
  // but the session sweep can tick before that recovery settles the child.
  it("GAP A: a restored running child without a wake keeps the requester", async () =>
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const { target, entry } = await seedParkedManagerSession();
      simulateRestartRestore(
        managerOwnRunRecord(),
        qaChildRecord({ execution: { status: "running", startedAt: 110 } }),
      );
      const context = createContext([], () => cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const projection = createSessionRowProjectionFixture({
        cfg,
        store: { [MANAGER_SESSION_KEY]: entry },
        storePath: target.storePath,
      });
      bindSessionRowProjection(context, () => projection);
      const clock = createGatewaySchedulerClock();
      const timers = startGatewayMaintenanceTimers({
        ...createGatewayMaintenanceStateForTest(),
        scheduler: createTestGatewayScheduler(clock.clock),
        resolveGatewayContext,
      });
      try {
        await clock.advanceBy(60_000);
        const settled = loadExactSessionEntry(target);
        assert.ok(settled);
        // Correct behavior: registry recovery still owes the requester a wake.
        expect(settled.entry.status).toBeUndefined();
      } finally {
        await timers.stopPeriodicTasks();
        await timers.skillUsageCleanup();
        projection.dispose();
      }
    }));

  // GAP C identity: the child's retained wake belongs to an earlier requester
  // cohort (requesterRunId of a previous manager turn), so the yield-batch scan
  // for the current run skips it even though the child still owes delivery.
  it("GAP C: a stale-cohort wake beside a pending delivery keeps the requester", async () =>
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const { target, entry } = await seedParkedManagerSession();
      simulateRestartRestore(
        managerOwnRunRecord(),
        qaChildRecord({
          startedAt: 110,
          endedAt: 115,
          requesterSettleWake: {
            status: "pending",
            attemptCount: 1,
            requesterYieldBatch: true,
            requesterRunId: STALE_WAKE_RUN_ID,
            batchRunIds: [CHILD_RUN_ID],
          },
        }),
      );
      const context = createContext([], () => cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const projection = createSessionRowProjectionFixture({
        cfg,
        store: { [MANAGER_SESSION_KEY]: entry },
        storePath: target.storePath,
      });
      bindSessionRowProjection(context, () => projection);
      const clock = createGatewaySchedulerClock();
      const timers = startGatewayMaintenanceTimers({
        ...createGatewayMaintenanceStateForTest(),
        scheduler: createTestGatewayScheduler(clock.clock),
        resolveGatewayContext,
      });
      try {
        await clock.advanceBy(60_000);
        const settled = loadExactSessionEntry(target);
        assert.ok(settled);
        // Correct behavior: the child's pending delivery still wakes the requester.
        expect(settled.entry.status).toBeUndefined();
      } finally {
        await timers.stopPeriodicTasks();
        await timers.skillUsageCleanup();
        projection.dispose();
      }
    }));

  it("diagnostic: resolveSessionYieldWait classifies each restored shape", async () =>
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const { entry } = await seedParkedManagerSession();
      const wait = (child: SubagentRunRecord) => {
        for (const runId of seededRunIds.splice(0)) {
          subagentRuns.delete(runId);
        }
        simulateRestartRestore(managerOwnRunRecord(), child);
        return resolveSessionYieldWait(MANAGER_SESSION_KEY, entry, "main");
      };
      const withWake = wait(
        qaChildRecord({
          execution: { status: "running", startedAt: 110 },
          requesterSettleWake: {
            status: "pending",
            attemptCount: 0,
            requesterYieldBatch: true,
            requesterRunId: MANAGER_RUN_ID,
            batchRunIds: [CHILD_RUN_ID],
          },
        }),
      );
      const terminalOwed = wait(qaChildRecord({ startedAt: 110, endedAt: 115 }));
      const runningNoWake = wait(
        qaChildRecord({ execution: { status: "running", startedAt: 110 } }),
      );
      const staleCohort = wait(
        qaChildRecord({
          startedAt: 110,
          endedAt: 115,
          requesterSettleWake: {
            status: "pending",
            attemptCount: 1,
            requesterYieldBatch: true,
            requesterRunId: STALE_WAKE_RUN_ID,
            batchRunIds: [CHILD_RUN_ID],
          },
        }),
      );
      // Correct behavior for every shape: a reachable wake or an owed settlement.
      expect({ withWake, terminalOwed, runningNoWake, staleCohort }).toEqual({
        withWake: "waiting",
        terminalOwed: "waiting",
        runningNoWake: "waiting",
        staleCohort: "waiting",
      });
    }));
});
