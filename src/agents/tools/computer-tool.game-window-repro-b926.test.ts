// DIAGNOSTIC REPLICATION for ticket b92641518cdeff49 (computer-input-action-dispatch).
// Untracked diagnostic file — NOT for commit unless PD decides otherwise.
// Replicates the grant-filtered game-window tool surface (gateway side, the exact
// code path QA run 152d80bc exercised) with the real node/subject fixtures, and
// compares well-formed input calls against the corrupted-name calls QA reported.
import { afterEach, describe, expect, it } from "vitest";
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
const ACTIONS = [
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

  it("replication: QA corrupted-name INPUT calls are refused pre-dispatch with QA_GAME_WINDOW_MISMATCH", async () => {
    const tool = await boundTool();
    const hold = await tool.execute("hold1", {
      action: "hold_key",
      windowRefValue: windowRef,
      key: "w",
      durationSeconds: 0.8,
      deliveryModeValue: "foreground",
      observationIdValue: "obs-1",
    });
    expect(code(hold)).toBe("QA_GAME_WINDOW_MISMATCH");
    dump("HOLD_CORRUPTED", hold);
    const keyCall = await tool.execute("key1", {
      action: "key",
      windowRefValue: windowRef,
      key: "w",
    });
    expect(code(keyCall)).toBe("QA_GAME_WINDOW_MISMATCH");
    dump("KEY_CORRUPTED", keyCall);
    const click = await tool.execute("click1", {
      action: "left_click",
      windowRefValue: windowRef,
      coordinate: [300, 550],
    });
    expect(code(click)).toBe("QA_GAME_WINDOW_MISMATCH");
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
    expect(code(drag)).toBe("QA_GAME_WINDOW_MISMATCH");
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

  it("probe: correct windowRef with corrupted secondary names — mismatch check passes, then 'text required' (400)", async () => {
    const tool = await boundTool();
    // QA shape: windowRef correct but key/durationSeconds/deliveryModeValue corrupted.
    // The scope check passes; the wire builder then requires `text` (schema name for hold_key/key).
    await expect(
      tool.execute("hold2", {
        action: "hold_key",
        windowRef,
        key: "w",
        durationSeconds: 0.8,
      }),
    ).rejects.toThrow(/text required/);
  });

  it("probe2: correct windowRef+text with durationSeconds only — where does duration land?", async () => {
    const tool = await boundTool();
    const result = await tool.execute("hold3", {
      action: "hold_key",
      windowRef,
      text: "w",
      durationSeconds: 0.8,
    });
    dump("HOLD_DURATION_ONLY_SECONDS", result);
    // biome-ignore no-console: diagnostic replication output
    console.log(
      "WIRE hold_key(text,durationSeconds): " +
        JSON.stringify(readLastComputerActParams("hold_key") ?? null),
    );
    expect(code(result)).not.toBe("QA_GAME_WINDOW_MISMATCH");
  });
});
