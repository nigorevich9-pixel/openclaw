import { afterEach, describe, expect, it } from "vitest";
import {
  matchingGameWindow,
  readGameWindowSubject,
  registerGameWindowSubjectResolver,
  resetGameWindowSubjectResolverForTests,
} from "../../plugins/game-window-computer-grant.js";
import {
  callGatewayToolMock,
  createComputerTool,
  listNodesMock,
  macComputerNode,
  readActionEnum,
  readLastComputerActParams,
  resetComputerToolMocks,
  v2Descriptor,
} from "./computer-tool.test-helpers.js";

const grant = {
  node: "Local-Unity-QA-User",
  agentId: "qa",
  sessionKey: "agent:qa:subagent:run",
};
const sha = "a".repeat(64);
const subject = {
  projectPath: "D:/Projects/night-shapes-math-clicker",
  exePath: "D:/Projects/night-shapes-math-clicker/Builds/Game.exe",
  exeSha256: sha,
  pid: 4242,
  windowId: 77,
};

function code(result: { details?: unknown }): string {
  const details = result.details;
  return details && typeof details === "object" && "code" in details ? String(details.code) : "";
}

afterEach(() => {
  resetGameWindowSubjectResolverForTests();
});

describe("scoped game window computer tool", () => {
  it("offers focus only for the current player and forwards its exact window reference", async () => {
    resetComputerToolMocks();
    let player = subject;
    registerGameWindowSubjectResolver(async () => player);
    const tool = createComputerTool({ gameWindow: grant });
    expect(readActionEnum(tool)).toContain("bring_to_front");
    const windowRef = "cua:v2:window:player";
    const focus = { action: "bring_to_front", windowRef };
    expect(code(await tool.execute("early", { ...focus }))).toBe("QA_GAME_WINDOW_MISMATCH");
    listNodesMock.mockResolvedValue([
      macComputerNode({
        platform: "windows",
        displayName: grant.node,
        computerUse: v2Descriptor(["list_windows", "bring_to_front", "kill_app"]),
      }),
    ]);
    const windows = [{ windowRef, pid: subject.pid, windowId: subject.windowId, minimized: true }];
    callGatewayToolMock.mockResolvedValueOnce({ payload: { ok: true, details: { windows } } });
    const listed = await tool.execute("list", { action: "list_windows" });
    expect(listed.details).toMatchObject({ windows });
    expect(JSON.stringify(listed.content)).not.toContain("kill_app");
    expect(code(await tool.execute("other", { ...focus, windowRef: "cua:v2:window:other" }))).toBe(
      "QA_GAME_WINDOW_MISMATCH",
    );
    expect(code(await tool.execute("node", { ...focus, node: "another" }))).toBe(
      "QA_GAME_WINDOW_NODE",
    );
    expect(code(await tool.execute("close", { action: "kill_app", windowRef }))).toBe(
      "QA_GAME_WINDOW_ACTION",
    );
    await tool.execute("focus", { ...focus });
    expect(readLastComputerActParams("bring_to_front")).toEqual(focus);
    // No window observation capability: do not fall back to a desktop capture.
    expect(callGatewayToolMock).toHaveBeenCalledTimes(2);
    const unavailable = await tool.execute("observe", { action: "get_window_state", windowRef });
    expect(unavailable.details).toMatchObject({
      reason: "action_unavailable",
      availableActions: ["list_windows", "bring_to_front"],
    });
    player = { ...subject, windowId: 99 };
    expect(code(await tool.execute("stale", focus))).toBe("QA_GAME_WINDOW_MISMATCH");
  });

  it("refuses desktop actions, other nodes, and an unbound build", async () => {
    const tool = createComputerTool({ gameWindow: grant });
    expect(code(await tool.execute("shot", { action: "screenshot" }))).toBe(
      "QA_GAME_WINDOW_ACTION",
    );
    expect(
      code(await tool.execute("other-node", { action: "list_windows", node: "Session-0" })),
    ).toBe("QA_GAME_WINDOW_NODE");
    expect(code(await tool.execute("list", { action: "list_windows" }))).toBe(
      "QA_GAME_WINDOW_UNBOUND",
    );
  });

  it("advertises the bounded hold_key on the grant and refuses it before the window is bound", async () => {
    const tool = createComputerTool({ gameWindow: grant });
    const actions = readActionEnum(tool);
    expect(actions).toContain("right_click");
    expect(actions).toContain("left_click_drag");
    // hold_key is part of the grant allowlist: the bounded Windows key hold.
    expect(actions).toContain("hold_key");
    expect(tool.description).toContain("hold_key");
    expect(tool.description).toContain("always releases");
    // Without list_windows the build is unbound: no window can be granted.
    const unbound = await tool.execute("hold", { action: "hold_key", text: "w", duration: 0.5 });
    expect(code(unbound)).toBe("QA_GAME_WINDOW_UNBOUND");
  });

  it("routes a bounded hold_key with duration onto the registered window wire", async () => {
    resetComputerToolMocks();
    registerGameWindowSubjectResolver(async () => subject);
    const tool = createComputerTool({ gameWindow: grant });
    const windowRef = "cua:v2:window:player";
    listNodesMock.mockResolvedValue([
      macComputerNode({
        platform: "windows",
        displayName: grant.node,
        computerUse: v2Descriptor([
          "list_windows",
          "bring_to_front",
          "get_window_state",
          "hold_key",
        ]),
      }),
    ]);
    callGatewayToolMock.mockResolvedValueOnce({
      payload: {
        ok: true,
        details: {
          windows: [{ windowRef, pid: subject.pid, windowId: subject.windowId }],
        },
      },
    });
    await tool.execute("list", { action: "list_windows" });
    // A foreign windowRef never reaches the wire.
    expect(
      code(
        await tool.execute("wrong-window", {
          action: "hold_key",
          windowRef: "cua:v2:window:other",
          text: "w",
          duration: 0.5,
        }),
      ),
    ).toBe("QA_GAME_WINDOW_MISMATCH");
    await tool.execute("hold", {
      action: "hold_key",
      windowRef,
      text: "ctrl+w",
      duration: 1.5,
    });
    expect(readLastComputerActParams("hold_key")).toMatchObject({
      action: "hold_key",
      windowRef,
      keys: "ctrl+w",
      durationMs: 1500,
    });
  });

  it("lands a bounded right-button drag with duration on the registered window wire", async () => {
    resetComputerToolMocks();
    registerGameWindowSubjectResolver(async () => subject);
    const tool = createComputerTool({ gameWindow: grant });
    const windowRef = "cua:v2:window:player";
    listNodesMock.mockResolvedValue([
      macComputerNode({
        platform: "windows",
        displayName: grant.node,
        computerUse: v2Descriptor([
          "list_windows",
          "bring_to_front",
          "get_window_state",
          "left_click_drag",
        ]),
      }),
    ]);
    callGatewayToolMock.mockResolvedValueOnce({
      payload: {
        ok: true,
        details: {
          windows: [{ windowRef, pid: subject.pid, windowId: subject.windowId }],
        },
      },
    });
    await tool.execute("list", { action: "list_windows" });
    await tool.execute("orbit", {
      action: "left_click_drag",
      windowRef,
      startCoordinate: [100, 100],
      coordinate: [140, 120],
      button: "right",
      duration: 1.5,
    });
    expect(readLastComputerActParams("left_click_drag")).toMatchObject({
      action: "left_click_drag",
      windowRef,
      fromX: 100,
      fromY: 100,
      x: 140,
      y: 120,
      button: "right",
      durationMs: 1500,
    });
  });

  it("refuses a click until list_windows returns the registered window", async () => {
    registerGameWindowSubjectResolver(async () => subject);
    const tool = createComputerTool({ gameWindow: grant });
    expect(
      code(await tool.execute("click", { action: "left_click", windowRef: "cua:v2:window:other" })),
    ).toBe("QA_GAME_WINDOW_MISMATCH");
  });

  it("matches only the registered process and window", () => {
    expect(readGameWindowSubject({ ...subject, pid: 0 })).toBeUndefined();
    expect(readGameWindowSubject({ ...subject, exeSha256: "short" })).toBeUndefined();
    const windows = [
      { windowRef: "cua:v2:window:editor", pid: 10, windowId: 77, title: "Unity" },
      { windowRef: "cua:v2:window:game", pid: 4242, windowId: 77, title: "Night Shapes" },
      { windowRef: "cua:v2:window:other", pid: 4242, windowId: 88, title: "Other" },
    ];
    expect(matchingGameWindow(windows, subject)?.windowRef).toBe("cua:v2:window:game");
  });
});
