// REL-3.1 stable IDs/sessions invariant tests (studio spec
// REL-3-1-STABLE-IDS-SPEC.md, PD-approved 2026-12-23). These tests name the
// failure class: a missing, malformed or dead managerSessionKey must fail
// loud; there is no fallback to agent:main:main, no label heuristic, and an
// inter-session sourceSession header is never a dispatch target.
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkflowState } from "./logic.ts";
import {
  MANAGER_SESSION_KEY_PATTERN,
  isManagerSessionKey,
  probeManagerSession,
  resolveLiveManagerDispatch,
  resolveManagerDispatch,
} from "./session-dispatch.ts";
import { wakeFor } from "./support.ts";

const PRODUCT = "D:\\Projects\\gemma4-1";
const LIVE_KEY = "agent:main:dashboard:f7bae0ec-47b2-4fd6-9f52-a9bda2134042";
const DEAD_KEY = "agent:main:dashboard:00000000-0000-4000-8000-000000000001";
const HEADER_KEY = "agent:main:dashboard:99999999-9999-4999-8999-999999999999";

type ProbeRecord = { agentId?: string; sessionKey: string };

function probeApi(options: {
  entry?: { status?: string };
  fail?: boolean;
  probes?: ProbeRecord[];
}) {
  return {
    runtime: {
      agent: {
        session: {
          getSessionEntryAsync: async (params: { agentId?: string; sessionKey: string }) => {
            options.probes?.push({ agentId: params.agentId, sessionKey: params.sessionKey });
            if (options.fail) {
              throw new Error("session store unavailable");
            }
            return options.entry;
          },
        },
      },
    },
  } as unknown as Parameters<typeof probeManagerSession>[0];
}

function stateWith(overrides: Partial<WorkflowState>): WorkflowState {
  return {
    version: 1,
    projectPath: PRODUCT,
    stage: "NEW",
    compileVerified: false,
    buildVerified: false,
    qaVerified: false,
    qaFailed: false,
    consecutiveFailures: 0,
    failures: [],
    blockedFingerprints: [],
    updatedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

function dispatchApi(options: { steered?: boolean; entry?: { status?: string } }) {
  const errors: string[] = [];
  const warns: string[] = [];
  const steeredKeys: string[] = [];
  const enqueued: Array<{ sessionKey: string; message: string }> = [];
  const probes: ProbeRecord[] = [];
  const api = {
    logger: {
      debug: () => {},
      info: () => {},
      warn: (text: string) => warns.push(text),
      error: (text: string) => errors.push(text),
    },
    session: {
      workflow: {
        steerActiveRun: async ({ sessionKey }: { sessionKey: string; text: string }) => {
          steeredKeys.push(sessionKey);
          return { steered: options.steered ?? false };
        },
        scheduleSessionTurn: async () => {
          throw new Error("must not schedule unauthenticated automation");
        },
      },
    },
    runtime: {
      agent: {
        session: {
          getSessionEntryAsync: async (params: { agentId?: string; sessionKey: string }) => {
            probes.push({ agentId: params.agentId, sessionKey: params.sessionKey });
            return options.entry;
          },
        },
      },
      system: {
        captureSessionEventTarget: async () => ({}),
        enqueueSessionEvent: (message: string, opts: { sessionKey?: string }) => {
          enqueued.push({ sessionKey: opts.sessionKey ?? "", message });
          return {
            accepted: Promise.resolve({ ok: true }),
            settled: Promise.resolve({ status: "completed" }),
          };
        },
      },
    },
  } as unknown as Parameters<typeof wakeFor>[0];
  return { api, errors, warns, steeredKeys, enqueued, probes };
}

test("manager key format accepts only recorded dashboard keys", () => {
  assert.equal(isManagerSessionKey(LIVE_KEY), true);
  assert.equal(MANAGER_SESSION_KEY_PATTERN.test(LIVE_KEY), true);
  for (const bad of [
    "agent:main:main",
    "agent:main:dashboard:test",
    "agent:main:dashboard:f7bae0ec",
    "manager",
    "agent:Main:dashboard:f7bae0ec-47b2-4fd6-9f52-a9bda2134042",
    "",
    undefined,
  ]) {
    assert.equal(isManagerSessionKey(bad as string | undefined), false, String(bad));
  }
});

test("missing or malformed manager key fails loud without probing any session", async () => {
  const probes: ProbeRecord[] = [];
  const api = probeApi({ entry: { status: "running" }, probes });
  const missing = resolveManagerDispatch({ projectPath: PRODUCT });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "NO_MANAGER_SESSION_KEY");
  assert.match(missing.finding, /Never substitute agent:main:main/);
  const malformed = resolveManagerDispatch({
    projectPath: PRODUCT,
    managerSessionKey: "agent:main:main",
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, "MALFORMED_MANAGER_SESSION_KEY");
  // Invalid state never reaches the liveness probe: no substitute is searched.
  const live = await resolveLiveManagerDispatch(api, { projectPath: PRODUCT });
  assert.equal(live.ok, false);
  assert.equal(live.code, "NO_MANAGER_SESSION_KEY");
  assert.equal(probes.length, 0);
});

test("dead manager key is a fail-loud finding, never a substituted target", async () => {
  const probes: ProbeRecord[] = [];
  const dead = await resolveLiveManagerDispatch(probeApi({ probes }), {
    projectPath: PRODUCT,
    managerSessionKey: DEAD_KEY,
  });
  assert.equal(dead.ok, false);
  assert.equal(dead.code, "DEAD_MANAGER_SESSION_KEY");
  assert.ok(dead.finding.includes(DEAD_KEY));
  assert.match(dead.finding, /Never substitute agent:main:main/);
  assert.deepEqual(probes, [{ agentId: "main", sessionKey: DEAD_KEY }]);
  // An unprobeable store is not dispatchable either; it never guesses a target.
  const unprobeable = await resolveLiveManagerDispatch(probeApi({ fail: true }), {
    projectPath: PRODUCT,
    managerSessionKey: LIVE_KEY,
  });
  assert.equal(unprobeable.ok, false);
  assert.equal(unprobeable.code, "DEAD_MANAGER_SESSION_KEY");
});

test("live manager key dispatches to the exact recorded key", async () => {
  const result = await resolveLiveManagerDispatch(probeApi({ entry: { status: "running" } }), {
    projectPath: PRODUCT,
    managerSessionKey: LIVE_KEY,
  });
  assert.deepEqual(result, { ok: true, sessionKey: LIVE_KEY });
});

test("resolution reads recorded state only; header-shaped text is not a target", () => {
  // Simulates stale header text carried in an unrelated state field and a
  // bound developer key: neither may become the manager dispatch target.
  const state = {
    projectPath: PRODUCT,
    managerSessionKey: LIVE_KEY,
    developerSessionKey: "agent:developer:dashboard:11111111-2222-4333-8444-555555555555",
    lastError: `sourceSession=${HEADER_KEY} dispatch here`,
  };
  assert.deepEqual(resolveManagerDispatch(state), { ok: true, sessionKey: LIVE_KEY });
});

test("wakeFor refuses a dead manager key with a fail-loud finding and wakes nothing", async () => {
  const { api, errors, steeredKeys, enqueued } = dispatchApi({ steered: false });
  await wakeFor(
    api,
    stateWith({ managerSessionKey: DEAD_KEY }),
    "manager",
    `sourceSession=${HEADER_KEY} dispatch here`,
  );
  assert.equal(errors.length, 1);
  const firstError = errors[0];
  assert.ok(firstError);
  assert.match(firstError, /dispatch refused/);
  assert.ok(firstError.includes(DEAD_KEY));
  assert.equal(steeredKeys.length, 0);
  assert.equal(enqueued.length, 0);
});

test("wakeFor dispatches to the recorded live manager key, ignoring header text", async () => {
  const { api, errors, steeredKeys, probes } = dispatchApi({
    steered: true,
    entry: { status: "running" },
  });
  await wakeFor(
    api,
    stateWith({ managerSessionKey: LIVE_KEY }),
    "manager",
    `sourceSession=${HEADER_KEY} dispatch here`,
  );
  assert.equal(errors.length, 0);
  assert.deepEqual(steeredKeys, [LIVE_KEY]);
  assert.deepEqual(probes, [{ agentId: "main", sessionKey: LIVE_KEY }]);
});

test("an unbound developer wakes the live manager with a spawn instruction", async () => {
  const { api, steeredKeys, enqueued } = dispatchApi({
    steered: false,
    entry: { status: "running" },
  });
  await wakeFor(api, stateWith({ managerSessionKey: LIVE_KEY }), "developer", "QA failed");
  assert.deepEqual(steeredKeys, [LIVE_KEY]);
  assert.equal(enqueued.length, 1);
  const firstEnqueued = enqueued[0];
  assert.ok(firstEnqueued);
  assert.equal(firstEnqueued.sessionKey, LIVE_KEY);
  assert.match(firstEnqueued.message, /Spawn agentId "developer"/);
});
