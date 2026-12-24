import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  driver,
  execution as openExecution,
  type ComputerExecution,
} from "./commands.test-helpers.js";
import {
  CUA_DRIVER_CONTRACT_FIXTURES as fixtures,
  cuaToolResult,
} from "./cua-driver-contract.test-fixtures.js";

// Ticket P0.4 (Option C): the in-process Win32 sustained-drag receipt must
// report the requested gesture vector (deltaPx) and flag a zero-delta hold
// explicitly, so "movesSent:0 with an honest ok:true" can no longer hide a
// mis-parameterised drag for days. The real koffi backend is replaced with a
// fake so the receipt assembly is deterministic on any host. The fake cursor
// is mutable: placement and closed-loop corrections verify their own landing,
// exactly like GetCursorPos does live.
const { pointer } = vi.hoisted(() => ({ pointer: { x: 100, y: 100 } }));
vi.mock("./windows-key-hold.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./windows-key-hold.js")>();
  return {
    ...actual,
    createWindowsKeyHoldBackend: async () => ({
      foregroundHwnd: () => 0x123n,
      resolveWindowHwnd: () => 0x123n,
      keyDown: () => true,
      keyUp: () => true,
      cursorPosition: () => ({ ...pointer }),
      mouseMoveRel: (dx: number, dy: number) => {
        pointer.x += dx;
        pointer.y += dy;
        return true;
      },
      mouseMoveAbs: (x: number, y: number) => {
        pointer.x = x;
        pointer.y = y;
        return true;
      },
      primaryMonitorSize: () => ({ width: 2560, height: 1440 }),
      mouseButtonDown: () => true,
      mouseButtonUp: () => true,
      windowRect: () => ({ left: 1000, top: 500, right: 1800, bottom: 1100 }),
      clientOrigin: () => ({ x: 1000, y: 500 }),
    }),
  };
});

const windowPoint = { x: 20, y: 30 };

function windowDriver() {
  const native = driver();
  native.callTool.mockImplementation(async (name) => {
    if (name === "list_windows") {
      return cuaToolResult(fixtures.listWindows);
    }
    if (name === "get_window_state") {
      return cuaToolResult({ ...fixtures.windowState }, { image: true });
    }
    return cuaToolResult({});
  });
  return native;
}

async function execution(...args: Parameters<typeof openExecution>) {
  const computer = await openExecution(...args);
  onTestFinished(() => computer.close("completion"));
  return computer;
}

async function windowTarget(computer: ComputerExecution) {
  const windowRef = await computer.window();
  const { observation } = await computer.observe(windowRef);
  return { windowRef, observationId: observation.observationId };
}

type DragReceipt = {
  ok: boolean;
  details: {
    action: string;
    status: string;
    button: string;
    durationMs: number;
    movesSent: number;
    deltaPx: { dx: number; dy: number };
    warning?: string;
  };
};

describe("cua-computer in-process drag receipt (ticket P0.4)", () => {
  it("reports the requested gesture vector in deltaPx for a moving drag", async () => {
    const { session } = windowDriver();
    const computer = await execution(session, "win32");
    const target = await windowTarget(computer);
    const receipt = await computer.read<DragReceipt>("left_click_drag", {
      ...target,
      ...windowPoint,
      fromX: 10,
      fromY: 15,
      durationMs: 300,
      deliveryMode: "foreground",
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.details.status).toBe("released");
    // Screen-space endpoints share the client origin, so the reported vector
    // equals the requested window-space delta (20-10, 30-15).
    expect(receipt.details.deltaPx).toEqual({ dx: 10, dy: 15 });
    expect(receipt.details.warning).toBeUndefined();
    expect(receipt.details.movesSent).toBeGreaterThan(0);
  });

  it("flags a zero-delta hold with deltaPx and an explicit warning", async () => {
    const { session } = windowDriver();
    const computer = await execution(session, "win32");
    const target = await windowTarget(computer);
    const receipt = await computer.read<DragReceipt>("left_click_drag", {
      ...target,
      ...windowPoint,
      fromX: 20,
      fromY: 30,
      durationMs: 300,
      deliveryMode: "foreground",
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.details.deltaPx).toEqual({ dx: 0, dy: 0 });
    expect(receipt.details.movesSent).toBe(0);
    expect(receipt.details.warning).toMatch(/zero-delta drag/);
  });
});
