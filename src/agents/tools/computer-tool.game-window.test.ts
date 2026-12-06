import { afterEach, describe, expect, it } from "vitest";
import {
  matchingGameWindow,
  readGameWindowSubject,
  registerGameWindowSubjectResolver,
  resetGameWindowSubjectResolverForTests,
} from "../../plugins/game-window-computer-grant.js";
import { createComputerTool } from "./computer-tool.js";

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
