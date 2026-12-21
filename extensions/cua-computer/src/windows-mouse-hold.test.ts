import { describe, expect, it } from "vitest";
import { createWindowsKeyHoldBackend, type WindowsPointerBackend } from "./windows-key-hold.js";
import {
  HOLD_MOUSE_MAX_DURATION_MS,
  holdMouseDrag,
  resolveScreenDragPoints,
  tapKeyChordVerified,
  type MouseDragAuditEntry,
} from "./windows-mouse-hold.js";

const TARGET_HWND = 0x123n;

type FakePointerOptions = {
  hwnd?: bigint | undefined;
  foregroundAt?: (now: number) => bigint;
  cursorAt?: { x: number; y: number };
  failButtonDown?: boolean;
  failMoveOnCall?: number;
  failKeyUp?: boolean;
  failKeyDownVks?: number[];
  originAt?: { x: number; y: number };
  rectAt?: { left: number; top: number; right: number; bottom: number };
  failOrigin?: boolean;
  failRect?: boolean;
};

type PointerLogEntry =
  | { op: "move"; dx: number; dy: number }
  | { op: "buttonDown"; button: string }
  | { op: "buttonUp"; button: string }
  | { op: "keyDown"; vk: number }
  | { op: "keyUp"; vk: number };

function createFakePointer(options: FakePointerOptions = {}) {
  const log: PointerLogEntry[] = [];
  let clock = 1000;
  let moveCalls = 0;
  // "hwnd" in options distinguishes an explicit undefined (unresolved) from the default.
  const hwnd = "hwnd" in options ? options.hwnd : TARGET_HWND;
  const cursor = options.cursorAt ?? { x: 100, y: 100 };
  const backend: WindowsPointerBackend = {
    foregroundHwnd: () => options.foregroundAt?.(clock) ?? TARGET_HWND,
    resolveWindowHwnd: () => hwnd,
    keyDown: (vk) => {
      log.push({ op: "keyDown", vk });
      return !(options.failKeyDownVks ?? []).includes(vk);
    },
    keyUp: (vk) => {
      log.push({ op: "keyUp", vk });
      return !options.failKeyUp;
    },
    cursorPosition: () => ({ ...cursor }),
    mouseMoveRel: (dx, dy) => {
      moveCalls += 1;
      log.push({ op: "move", dx, dy });
      return options.failMoveOnCall === undefined || moveCalls !== options.failMoveOnCall;
    },
    mouseButtonDown: (button) => {
      log.push({ op: "buttonDown", button });
      return !options.failButtonDown;
    },
    mouseButtonUp: (button) => {
      log.push({ op: "buttonUp", button });
      return !options.failKeyUp;
    },
    windowRect: () =>
      options.failRect
        ? undefined
        : (options.rectAt ?? { left: 1000, top: 500, right: 1800, bottom: 1100 }),
    clientOrigin: () =>
      options.failOrigin ? undefined : (options.originAt ?? { x: 1000, y: 500 }),
  };
  return {
    backend,
    log,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
}

function dragAuditCollector() {
  const entries: MouseDragAuditEntry[] = [];
  return { entries, audit: (entry: MouseDragAuditEntry) => void entries.push(entry) };
}

const BASE_DRAG = {
  pid: 42,
  windowId: 7,
  button: "right",
  fromX: 200,
  fromY: 200,
  toX: 500,
  toY: 200,
  durationMs: 200,
};

describe("holdMouseDrag", () => {
  it("positions the cursor, holds the button, and moves in relative steps summing exactly to the travel", async () => {
    const fake = createFakePointer({ cursorAt: { x: 100, y: 100 } });
    const audit = dragAuditCollector();
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
      audit: audit.audit,
    });
    // Cursor positioning move first (start is 200,200; cursor is 100,100).
    expect(fake.log[0]).toEqual({ op: "move", dx: 100, dy: 100 });
    // Button down before any gesture movement.
    expect(fake.log[1]).toEqual({ op: "buttonDown", button: "right" });
    const moves = fake.log.filter((entry) => entry.op === "move").slice(1);
    const sumX = moves.reduce((acc, entry) => acc + (entry.op === "move" ? entry.dx : 0), 0);
    const sumY = moves.reduce((acc, entry) => acc + (entry.op === "move" ? entry.dy : 0), 0);
    expect(sumX).toBe(300);
    expect(sumY).toBe(0);
    expect(result.movesSent).toBe(moves.length);
    // Button up is the last injection.
    expect(fake.log[fake.log.length - 1]).toEqual({ op: "buttonUp", button: "right" });
    expect(result.status).toBe("released");
    expect(result.releaseFailed).toBe(false);
    expect(audit.entries.at(-1)?.status).toBe("released");
  });

  it("holds modifiers alongside the button and releases in reverse order", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 } });
    await holdMouseDrag({
      ...BASE_DRAG,
      button: "left",
      modifiers: ["alt"],
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
    });
    const first = fake.log[0];
    expect(first.op).toBe("keyDown"); // alt (0xa4) held before the button.
    expect(fake.log[1]).toEqual({ op: "buttonDown", button: "left" });
    const last = fake.log[fake.log.length - 1];
    expect(last).toEqual({ op: "keyUp", vk: 0xa4 }); // modifier released after the button.
    expect(fake.log[fake.log.length - 2]).toEqual({ op: "buttonUp", button: "left" });
  });

  it("refuses an unresolved window before any injection", async () => {
    const fake = createFakePointer({ hwnd: undefined });
    const audit = dragAuditCollector();
    await expect(
      holdMouseDrag({
        ...BASE_DRAG,
        backend: fake.backend,
        now: fake.now,
        sleep: fake.sleep,
        audit: audit.audit,
      }),
    ).rejects.toThrow(/unique visible window handle/);
    expect(fake.log).toHaveLength(0);
    expect(audit.entries.at(-1)).toMatchObject({ status: "refused", reason: "window_unresolved" });
  });

  it("refuses a foreground mismatch before any injection (U2)", async () => {
    const fake = createFakePointer({ foregroundAt: () => 0x999n });
    const audit = dragAuditCollector();
    await expect(
      holdMouseDrag({
        ...BASE_DRAG,
        backend: fake.backend,
        now: fake.now,
        sleep: fake.sleep,
        audit: audit.audit,
      }),
    ).rejects.toThrow(/foreground/);
    expect(fake.log).toHaveLength(0);
    expect(audit.entries.at(-1)).toMatchObject({
      status: "refused",
      reason: "foreground_mismatch",
    });
  });

  it("releases the button on cancellation", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 } });
    const controller = new AbortController();
    const promise = holdMouseDrag({
      ...BASE_DRAG,
      durationMs: 1000,
      backend: fake.backend,
      now: fake.now,
      sleep: async (ms) => {
        await fake.sleep(ms);
        if (fake.now() >= 1000 + 200) {
          controller.abort();
        }
      },
      signal: controller.signal,
    });
    const result = await promise;
    expect(result.status).toBe("aborted");
    expect(result.reason).toBe("cancelled");
    expect(fake.log.some((entry) => entry.op === "buttonUp" && entry.button === "right")).toBe(
      true,
    );
  });

  it("keeps a transient focus switch alive but aborts on a stable one, releasing the button (U3)", async () => {
    let foreign = false;
    const fake = createFakePointer({
      cursorAt: { x: 200, y: 200 },
      foregroundAt: (now) => (foreign && now >= 1300 ? 0x999n : TARGET_HWND),
    });
    const audit = dragAuditCollector();
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      durationMs: 1000,
      debounceMs: 400,
      backend: fake.backend,
      now: fake.now,
      sleep: async (ms) => {
        // A transient mismatch (below debounce) must not abort; a stable one does.
        if (fake.now() >= 1200 && fake.now() < 1300) {
          foreign = true;
        }
        await fake.sleep(ms);
      },
      audit: audit.audit,
    });
    expect(result.status).toBe("aborted");
    expect(result.reason).toBe("focus_lost");
    expect(fake.log.some((entry) => entry.op === "buttonUp" && entry.button === "right")).toBe(
      true,
    );
    expect(audit.entries.at(-1)).toMatchObject({ status: "aborted", reason: "focus_lost" });
  });

  it("releases held modifiers when the button down fails", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 }, failButtonDown: true });
    const audit = dragAuditCollector();
    await expect(
      holdMouseDrag({
        ...BASE_DRAG,
        modifiers: ["alt"],
        backend: fake.backend,
        now: fake.now,
        sleep: fake.sleep,
        audit: audit.audit,
      }),
    ).rejects.toThrow(/button injection failed/);
    expect(fake.log.filter((entry) => entry.op === "keyUp")).toHaveLength(1);
    expect(fake.log.some((entry) => entry.op === "move" && entry.dx !== 100)).toBe(false);
    expect(audit.entries.at(-1)).toMatchObject({ status: "failed", reason: "injection_failed" });
  });

  it("releases button and modifiers when a movement injection fails mid-gesture", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 }, failMoveOnCall: 3 });
    const audit = dragAuditCollector();
    await expect(
      holdMouseDrag({
        ...BASE_DRAG,
        modifiers: ["alt"],
        backend: fake.backend,
        now: fake.now,
        sleep: fake.sleep,
        audit: audit.audit,
      }),
    ).rejects.toThrow(/movement injection failed/);
    // Positioning move (1) + first gesture move (2) succeed; call 3 fails.
    expect(fake.log.filter((entry) => entry.op === "buttonUp")).toHaveLength(1);
    expect(fake.log.filter((entry) => entry.op === "keyUp")).toHaveLength(1);
    expect(audit.entries.at(-1)).toMatchObject({ status: "failed", reason: "injection_failed" });
  });

  it("clamps the duration to the bounded maximum and refuses non-positive values", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 } });
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      durationMs: 999_999,
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
    });
    expect(result.durationMs).toBe(HOLD_MOUSE_MAX_DURATION_MS);
    await expect(
      holdMouseDrag({
        ...BASE_DRAG,
        durationMs: 0,
        backend: fake.backend,
        now: fake.now,
        sleep: fake.sleep,
      }),
    ).rejects.toThrow(/durationMs must be >0/);
    await expect(
      holdMouseDrag({
        ...BASE_DRAG,
        durationMs: -5,
        backend: fake.backend,
        now: fake.now,
        sleep: fake.sleep,
      }),
    ).rejects.toThrow(/durationMs must be >0/);
  });

  it("reports a failed release without hiding it", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 }, failKeyUp: true });
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
    });
    expect(result.status).toBe("released");
    expect(result.releaseFailed).toBe(true);
  });

  it("sends no gesture movement for a zero-delta drag but still holds and releases the button", async () => {
    const fake = createFakePointer({ cursorAt: { x: 300, y: 300 } });
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      fromX: 200,
      fromY: 200,
      toX: 200,
      toY: 200,
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
    });
    expect(result.movesSent).toBe(0);
    // Positioning move happens (cursor at 300,300 -> 200,200), no gesture moves.
    expect(fake.log.filter((entry) => entry.op === "move")).toHaveLength(1);
    expect(fake.log.some((entry) => entry.op === "buttonDown")).toBe(true);
    expect(fake.log.some((entry) => entry.op === "buttonUp")).toBe(true);
  });
});

describe("tapKeyChordVerified", () => {
  it("delivers a foreground-verified chord: modifiers down, key down, key up, modifier up", async () => {
    const fake = createFakePointer();
    const result = await tapKeyChordVerified({
      backend: fake.backend,
      pid: 42,
      windowId: 7,
      chord: "alt+w",
    });
    expect(fake.log).toEqual([
      { op: "keyDown", vk: 0xa4 },
      { op: "keyDown", vk: 0x57 },
      { op: "keyUp", vk: 0x57 },
      { op: "keyUp", vk: 0xa4 },
    ]);
    expect(result).toMatchObject({
      status: "released",
      keys: ["w"],
      modifiers: ["alt"],
      releaseFailed: false,
    });
  });

  it("refuses a foreground mismatch before any injection", async () => {
    const fake = createFakePointer({ foregroundAt: () => 0x999n });
    await expect(
      tapKeyChordVerified({ backend: fake.backend, pid: 42, windowId: 7, chord: "w" }),
    ).rejects.toThrow(/foreground/);
    expect(fake.log).toHaveLength(0);
  });

  it("releases pressed keys when a later injection in the chord fails", async () => {
    const fake = createFakePointer({ failKeyDownVks: [0x57] });
    await expect(
      tapKeyChordVerified({ backend: fake.backend, pid: 42, windowId: 7, chord: "alt+w" }),
    ).rejects.toThrow(/injection failed/);
    // alt went down and must be released; w never went down.
    expect(fake.log.filter((entry) => entry.op === "keyUp")).toEqual([{ op: "keyUp", vk: 0xa4 }]);
  });

  it("reports a failed key release without hiding it", async () => {
    const fake = createFakePointer({ failKeyUp: true });
    const result = await tapKeyChordVerified({
      backend: fake.backend,
      pid: 42,
      windowId: 7,
      chord: "w",
    });
    expect(result.releaseFailed).toBe(true);
    expect(result.status).toBe("released");
  });
});

describe("resolveScreenDragPoints", () => {
  const BASE_POINTS = {
    pid: 42,
    windowId: 7,
    fromX: 100,
    fromY: 100,
    toX: 400,
    toY: 300,
  };

  it("converts window-pixel points through the client origin", () => {
    const fake = createFakePointer({ originAt: { x: 1000, y: 500 } });
    const points = resolveScreenDragPoints({ backend: fake.backend, ...BASE_POINTS });
    expect(points).toEqual({ fromX: 1100, fromY: 600, toX: 1400, toY: 800 });
  });

  it("refuses a converted point outside the window frame instead of misfiring", () => {
    const fake = createFakePointer({ rectAt: { left: 1000, top: 500, right: 1200, bottom: 700 } });
    // (400,300) client pixels lands at screen (1400,800) - outside the rect.
    expect(() => resolveScreenDragPoints({ backend: fake.backend, ...BASE_POINTS })).toThrow(
      /outside the granted window/,
    );
  });

  it("refuses an unresolved window before any conversion", () => {
    const fake = createFakePointer({ hwnd: undefined });
    expect(() => resolveScreenDragPoints({ backend: fake.backend, ...BASE_POINTS })).toThrow(
      /unique visible window handle/,
    );
  });

  it("refuses when the client origin or the window bounds cannot be resolved", () => {
    const noOrigin = createFakePointer({ failOrigin: true });
    expect(() => resolveScreenDragPoints({ backend: noOrigin.backend, ...BASE_POINTS })).toThrow(
      /client origin/,
    );
    const noRect = createFakePointer({ failRect: true });
    expect(() => resolveScreenDragPoints({ backend: noRect.backend, ...BASE_POINTS })).toThrow(
      /window bounds/,
    );
  });

  it("accepts points exactly on the frame's inner bounds (half-open rect)", () => {
    const fake = createFakePointer({ rectAt: { left: 1000, top: 500, right: 1800, bottom: 1100 } });
    const points = resolveScreenDragPoints({
      backend: fake.backend,
      pid: 42,
      windowId: 7,
      fromX: 0,
      fromY: 0,
      toX: 799,
      toY: 599,
    });
    expect(points).toEqual({ fromX: 1000, fromY: 500, toX: 1799, toY: 1099 });
  });
});

describe("createWindowsKeyHoldBackend pointer surface", () => {
  it("hands out the same cached backend with a functional pointer surface", async () => {
    if (process.platform !== "win32") {
      await expect(createWindowsKeyHoldBackend()).rejects.toThrow(/Windows-only/);
      return;
    }
    const first = await createWindowsKeyHoldBackend();
    const second = await createWindowsKeyHoldBackend();
    expect(second).toBe(first);
    expect(typeof first.cursorPosition).toBe("function");
    expect(typeof first.mouseMoveRel).toBe("function");
    expect(typeof first.mouseButtonDown).toBe("function");
    expect(typeof first.mouseButtonUp).toBe("function");
    expect(typeof first.windowRect).toBe("function");
    expect(typeof first.clientOrigin).toBe("function");
    // user32 is resolved without throwing.
    expect(() => first.cursorPosition()).not.toThrow();
    // An invalid handle fails closed (undefined), never throws into a gesture.
    expect(first.windowRect(0n)).toBeUndefined();
    expect(first.clientOrigin(0n)).toBeUndefined();
  });
});
