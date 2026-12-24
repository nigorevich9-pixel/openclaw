// Ticket 6e7581271d72e573 (computer-tool-input-diagnostics): fail-fast schema
// strictness + mismatch diagnostics. QA runs 152d80bc and 81afc47e emitted
// confabulated parameter names (windowRefLocal, observationIdLocal, nodeLocal,
// targetLocal, durationSeconds, deliveryModeValue, and `key` instead of the
// declared `text`); harness schema validation silently dropped the unknown
// properties, and the game-window grant path turned that into a baffling
// QA_GAME_WINDOW_MISMATCH after repeated retries. The strictness check rejects
// unknown names before dispatch, with closest-declared suggestions derived
// from the declared schema properties: a prefix heuristic first, then a
// description-driven fallback for names the prefix heuristic cannot match
// (short confabulations like `key`, whose combo value lives in `text`).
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
  sessionKey: "agent:qa:subagent:run-strictness",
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

function detailsOf(result: { details?: unknown }): Record<string, unknown> {
  return result.details && typeof result.details === "object"
    ? (result.details as Record<string, unknown>)
    : {};
}

function messageOf(result: { details?: unknown }): string {
  const message = detailsOf(result).message;
  return typeof message === "string" ? message : "";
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

describe("6e7581271d72e573 strictness: confabulated parameter names fail fast", () => {
  it("rejects unknown names with closest-declared suggestions before any dispatch", async () => {
    const tool = createComputerTool();
    const result = await tool.execute("t1", {
      action: "hold_key",
      windowRefLocal: windowRef,
      observationIdLocal: "obs-1",
      nodeLocal: grant.node,
      targetLocal: "node",
    });
    expect(detailsOf(result).code).toBe("UNKNOWN_PARAMETER");
    const message = messageOf(result);
    expect(message).toContain("unknown parameter windowRefLocal; expected windowRef");
    expect(message).toContain("unknown parameter observationIdLocal; expected observationId");
    expect(message).toContain("unknown parameter nodeLocal; expected node");
    expect(message).toContain("unknown parameter targetLocal; expected target");
    // No confabulated call may reach the wire.
    let dispatched = true;
    try {
      readLastComputerActParams("hold_key");
    } catch {
      dispatched = false;
    }
    expect(dispatched).toBe(false);
  });

  it("suggests duration for durationSeconds and leaves genuinely unrelated names unsuggested", async () => {
    const tool = createComputerTool();
    const seconds = await tool.execute("t2", { action: "wait", durationSeconds: 2 });
    expect(detailsOf(seconds).code).toBe("UNKNOWN_PARAMETER");
    expect(String(detailsOf(seconds).message)).toContain(
      "unknown parameter durationSeconds; expected duration",
    );
    const delivery = await tool.execute("t3", {
      action: "hold_key",
      windowRef,
      text: "w",
      deliveryModeValue: "foreground",
    });
    expect(String(detailsOf(delivery).message)).toContain(
      "unknown parameter deliveryModeValue; expected deliveryMode",
    );
    // `key` is not a declared parameter (the key combo lives in `text`); the
    // prefix heuristic cannot match a 3-character name, so the description-driven
    // fallback suggests the unique parameter whose description mentions `key`.
    const keyCall = await tool.execute("t4", { action: "key", key: "w" });
    expect(String(detailsOf(keyCall).message)).toContain("unknown parameter key; expected text");
    expect(String(detailsOf(keyCall).message)).not.toContain("expected key");
  });

  it("leaves ambiguous description mentions unsuggested", async () => {
    const tool = createComputerTool();
    // "reference" is mentioned by both the windowRef and elementRef descriptions.
    const result = await tool.execute("t5", { action: "key", reference: "x" });
    expect(detailsOf(result).code).toBe("UNKNOWN_PARAMETER");
    const message = messageOf(result);
    expect(message).toContain("unknown parameter reference");
    expect(message).not.toContain("expected reference");
  });

  it("grant path: the QA corrupted-name shape is refused pre-dispatch with UNKNOWN_PARAMETER", async () => {
    const tool = await boundTool();
    const result = await tool.execute("hold1", {
      action: "hold_key",
      windowRefLocal: windowRef,
      observationIdLocal: "obs-1",
      nodeLocal: grant.node,
      targetLocal: "node",
      key: "w",
      durationSeconds: 0.8,
      deliveryModeValue: "foreground",
    });
    expect(detailsOf(result).code).toBe("UNKNOWN_PARAMETER");
    const message = messageOf(result);
    expect(message).toContain("unknown parameter windowRefLocal; expected windowRef");
    expect(message).toContain("unknown parameter observationIdLocal; expected observationId");
    expect(message).toContain("unknown parameter durationSeconds; expected duration");
    expect(message).toContain("unknown parameter deliveryModeValue; expected deliveryMode");
    expect(message).toContain("unknown parameter key");
    let dispatched = true;
    try {
      readLastComputerActParams("hold_key");
    } catch {
      dispatched = false;
    }
    expect(dispatched).toBe(false);
  });

  it("control: plain declared names still route onto the registered window wire", async () => {
    const tool = await boundTool();
    await tool.execute("hold", { action: "hold_key", windowRef, text: "w", duration: 0.8 });
    expect(readLastComputerActParams("hold_key")).toMatchObject({
      action: "hold_key",
      windowRef,
      keys: "w",
      durationMs: 800,
    });
  });
});

describe("6e7581271d72e573 diagnostics: mismatch echoes expected and received keys", () => {
  it("explains the expected windowRef and echoes received keys when windowRef is missing", async () => {
    const tool = await boundTool();
    const result = await tool.execute("hold2", { action: "hold_key", text: "w", duration: 0.8 });
    expect(detailsOf(result).code).toBe("QA_GAME_WINDOW_MISMATCH");
    const message = messageOf(result);
    expect(message).toContain("Expected the windowRef returned by list_windows");
    expect(message).toContain("received call keys: action, duration, text");
  });

  it("echoes received keys for a wrong plain windowRef value", async () => {
    const tool = await boundTool();
    const result = await tool.execute("hold3", {
      action: "hold_key",
      windowRef: "cua:v2:window:stale",
      text: "w",
      duration: 0.8,
    });
    expect(detailsOf(result).code).toBe("QA_GAME_WINDOW_MISMATCH");
    const message = messageOf(result);
    expect(message).toContain("Expected the windowRef returned by list_windows");
    expect(message).toContain("received call keys: action, duration, text, windowRef");
  });

  it("explains the unbound-window state before list_windows", async () => {
    resetComputerToolMocks();
    registerGameWindowSubjectResolver(async () => subject);
    const tool = createComputerTool({ gameWindow: grant });
    const result = await tool.execute("hold4", { action: "hold_key", windowRef, text: "w" });
    expect(detailsOf(result).code).toBe("QA_GAME_WINDOW_MISMATCH");
    const message = messageOf(result);
    expect(message).toContain("No registered window bound yet");
    expect(message).toContain("received call keys: action, text, windowRef");
  });
});
