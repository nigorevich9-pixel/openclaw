// DIAGNOSTIC REPLICATION for ticket b92641518cdeff49 (computer-input-action-dispatch).
// Replicates the grant-filtered game-window tool surface (gateway side, the exact
// code path QA run 152d80bc exercised) with the real node/subject fixtures, and
// compares well-formed input calls against the corrupted-name calls QA reported.
//
// UPDATED 2026-12-19 for ticket 6e7581271d72e573: the fail-fast strictness fix
// intentionally changes the behavior this file originally documented. Corrupted
// parameter names no longer reach the grant mismatch check (silent drop ->
// QA_GAME_WINDOW_MISMATCH after retries); they are now rejected up front with
// UNKNOWN_PARAMETER and closest-declared suggestions. The corrupted-name shapes
// and the "nothing reaches the wire" invariant are preserved as the regression
// record; see computer-tool.unknown-param-strictness.test.ts for the fix tests.
import { afterEach, describe, expect, it } from "vitest";
import type { ComputerUseV2ActionName } from "../../plugins/computer-use-contract.js";
import {
  registerGameWindowSubjectResolver,
  resetGameWindowSubjectResolverForTests,
} from "../../plugins/game-window-computer-grant.js";
import {
  callGatewayToolMock,
  createComputerTool,
  listNodesMock,
  macComputerNode,
  readLastComputerActParams,
  resetComputerToolMocks,
  v2Descriptor,
} from "./computer-tool.test-helpers.js";

const grant = {
  node: "Local-Unity-QA-User",
  agentId: "qa",
  sessionKey: "agent:qa:subagent:run-b926-repro",
};
const subject = {
  projectPath: "D:/Projects/sandbox-3d-prototype",
  exePath: "D:/Projects/sandbox-3d-prototype/Builds/Windows-1797484879032/sandbox-3d-prototype.exe",
  exeSha256: "9806abde4a406ed68647e9505852c49f6aa72a372f4f084e2aa2821affea57a2",
  pid: 57544,
  windowId: 7080956,
};
const windowRef = "cua:v2:window:sandbox-3d";
const ACTIONS: ComputerUseV2ActionName[] = [
  "list_windows",
  "bring_to_front",
  "get_window_state",
  "hold_key",
  "key",
  "left_click",
  "left_click_drag",
];

afterEach(() => {
  resetGameWindowSubjectResolverForTests();
});

function code(result: { details?: unknown }): string {
  const details = result.details;
  return details && typeof details === "object" && "code" in details ? String(details.code) : "";
}

async function boundTool() {
  resetComputerToolMocks();
  registerGameWindowSubjectResolver(async () => subject);
  const tool = createComputerTool({ gameWindow: grant });
  listNodesMock.mockResolvedValue([
    macComputerNode({
      platform: "windows",
      displayName: grant.node,
      computerUse: v2Descriptor(ACTIONS),
    }),
  ]);
  callGatewayToolMock.mockResolvedValueOnce({
    payload: {
      ok: true,
      details: { windows: [{ windowRef, pid: subject.pid, windowId: subject.windowId }] },
    },
  });
  await tool.execute("list", { action: "list_windows" });
  return tool;
}

function dump(label: string, result: { details?: unknown; content?: unknown }) {
  // biome-ignore no-console: diagnostic replication output
  console.log(label + " DETAILS: " + JSON.stringify(result.details ?? null));
  // biome-ignore no-console: diagnostic replication output
  console.log(label + " CONTENT: " + JSON.stringify(result.content ?? null));
}

describe("b92641518cdeff49 replication: grant-filtered INPUT dispatch", () => {
  it("control: well-formed input calls route onto the registered window wire", async () => {
    const tool = await boundTool();
    await tool.execute("hold", { action: "hold_key", windowRef, text: "w", duration: 0.8 });
    expect(readLastComputerActParams("hold_key")).toMatchObject({
      action: "hold_key",
      windowRef,
      keys: "w",
      durationMs: 800,
    });
    await tool.execute("drag", {
      action: "left_click_drag",
      windowRef,
      startCoordinate: [300, 500],
      coordinate: [340, 520],
      button: "right",
      duration: 1.5,
    });
    expect(readLastComputerActParams("left_click_drag")).toMatchObject({
      action: "left_click_drag",
      windowRef,
      fromX: 300,
      fromY: 500,
      x: 340,
      y: 520,
      button: "right",
      durationMs: 1500,
    });
    await tool.execute("key", { action: "key", windowRef, text: "w" });
    // biome-ignore no-console: diagnostic replication output
    console.log("WIRE key: " + JSON.stringify(readLastComputerActParams("key") ?? null));
    await tool.execute("click", { action: "left_click", windowRef, coordinate: [300, 550] });
    // biome-ignore no-console: diagnostic replication output
    console.log(
      "WIRE left_click: " + JSON.stringify(readLastComputerActParams("left_click") ?? null),
    );
  });

  it("replication: QA corrupted-name INPUT calls are refused pre-dispatch with UNKNOWN_PARAMETER (strictness, 6e7581271d72e573)", async () => {
    const tool = await boundTool();
    const hold = await tool.execute("hold1", {
      action: "hold_key",
      windowRefValue: windowRef,
      key: "w",
      durationSeconds: 0.8,
      deliveryModeValue: "foreground",
      observationIdValue: "obs-1",
    });
    expect(code(hold)).toBe("UNKNOWN_PARAMETER");
    dump("HOLD_CORRUPTED", hold);
    const keyCall = await tool.execute("key1", {
      action: "key",
      windowRefValue: windowRef,
      key: "w",
    });
    expect(code(keyCall)).toBe("UNKNOWN_PARAMETER");
    dump("KEY_CORRUPTED", keyCall);
    const click = await tool.execute("click1", {
      action: "left_click",
      windowRefValue: windowRef,
      coordinate: [300, 550],
    });
    expect(code(click)).toBe("UNKNOWN_PARAMETER");
    dump("CLICK_CORRUPTED", click);
    const drag = await tool.execute("drag1", {
      action: "left_click_drag",
      windowRefValue: windowRef,
      startCoordinate: [300, 500],
      coordinate: [340, 520],
      button: "right",
      durationSeconds: 1.5,
      deliveryModeValue: "foreground",
    });
    expect(code(drag)).toBe("UNKNOWN_PARAMETER");
    dump("DRAG_CORRUPTED", drag);
    // Nothing may reach the wire: no input dispatch at all (matches "details.route never born").
    // readLastComputerActParams is action-specific: it throws when no hold_key request was made.
    let dispatched = true;
    try {
      readLastComputerActParams("hold_key");
    } catch {
      dispatched = false;
    }
    expect(dispatched).toBe(false);
    // biome-ignore no-console: diagnostic replication output
    console.log("WIRE_AFTER_CORRUPTED hold_key dispatched: " + String(dispatched));
  });

  it("probe: correct windowRef with corrupted secondary names — now fail-fast UNKNOWN_PARAMETER (was: silent drop, then 'text required')", async () => {
    const tool = await boundTool();
    // Original QA shape: windowRef correct but key/durationSeconds corrupted.
    // Old behavior: strictness silently dropped `key`/`durationSeconds`, the scope
    // check passed, and the wire builder failed with 'text required' (400). With
    // 6e7581271d72e573 the unknown names are rejected up front instead.
    const result = await tool.execute("hold2", {
      action: "hold_key",
      windowRef,
      key: "w",
      durationSeconds: 0.8,
    });
    expect(code(result)).toBe("UNKNOWN_PARAMETER");
    dump("HOLD_PROBE_STRICTNESS", result);
  });

  it("probe2: correct windowRef+text with durationSeconds only — now fail-fast UNKNOWN_PARAMETER (was: duration silently dropped)", async () => {
    const tool = await boundTool();
    // Old behavior: `durationSeconds` was silently dropped and the call ran with
    // the default duration. With 6e7581271d72e573 it is rejected with a
    // closest-declared suggestion (expected duration).
    const result = await tool.execute("hold3", {
      action: "hold_key",
      windowRef,
      text: "w",
      durationSeconds: 0.8,
    });
    expect(code(result)).toBe("UNKNOWN_PARAMETER");
    dump("HOLD_DURATION_ONLY_SECONDS", result);
    let dispatched = true;
    try {
      readLastComputerActParams("hold_key");
    } catch {
      dispatched = false;
    }
    expect(dispatched).toBe(false);
  });
});
