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
  /**
   * Simulated Windows pointer acceleration (EPP) applied to RELATIVE moves:
   * the cursor travels delta * scale. A function receives the requested
   * delta so a magnitude-dependent curve can be fixtures-tested.
   */
  moveScale?: number | ((dx: number, dy: number) => { x: number; y: number });
  /** Landing error of an absolute positioning move, in pixels (default exact). */
  absError?: { x: number; y: number };
  /** Primary monitor size reported by the backend; undefined = unresolved. */
  primarySize?: { width: number; height: number };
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
  | { op: "moveRel"; dx: number; dy: number }
  | { op: "moveAbs"; x: number; y: number }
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
  // Mutable: relative/absolute moves update it so closed-loop corrections
  // observe their own landings, exactly like GetCursorPos does live.
  const cursor = { ...(options.cursorAt ?? { x: 100, y: 100 }) };
  const primarySize =
    "primarySize" in options ? options.primarySize : { width: 2560, height: 1440 };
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
      log.push({ op: "moveRel", dx, dy });
      if (options.failMoveOnCall === moveCalls) {
        return false;
      }
      const scale =
        typeof options.moveScale === "function"
          ? options.moveScale(dx, dy)
          : { x: options.moveScale ?? 1, y: options.moveScale ?? 1 };
      cursor.x += Math.round(dx * scale.x);
      cursor.y += Math.round(dy * scale.y);
      return true;
    },
    mouseMoveAbs: (x, y) => {
      log.push({ op: "moveAbs", x, y });
      if (
        primarySize === undefined ||
        x < 0 ||
        x >= primarySize.width ||
        y < 0 ||
        y >= primarySize.height
      ) {
        return false;
      }
      cursor.x = x + (options.absError?.x ?? 0);
      cursor.y = y + (options.absError?.y ?? 0);
      return true;
    },
    primaryMonitorSize: () => (primarySize === undefined ? undefined : { ...primarySize }),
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
    cursor,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
}

/**
 * Measured QA-node EPP curve (BL-010 probe, 2026-12-21): scaling grows with
 * delta magnitude (MouseSpeed=1, thresholds 6/10); small moves land ~1:1,
 * large moves ~3.3x. Used as the closed-loop convergence fixture.
 */
const EPP_CURVE = (dx: number, dy: number) => {
  const magnitude = Math.max(Math.abs(dx), Math.abs(dy));
  const scale =
    magnitude <= 6 ? 1 : magnitude <= 10 ? 1.2 : magnitude < 50 ? 1.8 : magnitude < 200 ? 2.5 : 3.3;
  return { x: scale, y: scale };
};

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
  it("positions with one absolute move, holds the button, and travels in closed-loop relative steps", async () => {
    const fake = createFakePointer({ cursorAt: { x: 100, y: 100 } });
    const audit = dragAuditCollector();
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
      audit: audit.audit,
    });
    // Positioning is ONE absolute move (exact 1:1 under pointer acceleration).
    expect(fake.log[0]).toEqual({ op: "moveAbs", x: 200, y: 200 });
    // Button down before any gesture movement.
    expect(fake.log[1]).toEqual({ op: "buttonDown", button: "right" });
    // The held travel stays relative (state-polled games sample real deltas)
    // and lands the cursor exactly on the target.
    const gestureMoves = fake.log.filter((entry) => entry.op === "moveRel");
    expect(gestureMoves.length).toBeGreaterThan(0);
    expect(fake.log.filter((entry) => entry.op === "moveAbs")).toHaveLength(1);
    expect(fake.cursor.x).toBe(500);
    expect(fake.cursor.y).toBe(200);
    expect(result.movesSent).toBe(gestureMoves.length);
    // Button up is the last injection.
    expect(fake.log[fake.log.length - 1]).toEqual({ op: "buttonUp", button: "right" });
    expect(result.status).toBe("released");
    expect(result.releaseFailed).toBe(false);
    expect(audit.entries.at(-1)?.status).toBe("released");
  });

  it("converges onto the exact target under the measured EPP curve (scale-learned corrections)", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 }, moveScale: EPP_CURVE });
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      durationMs: 400,
      toX: 500,
      toY: 260,
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
    });
    expect(result.status).toBe("released");
    expect(result.releaseFailed).toBe(false);
    // Placement within the 1 px tolerance despite 1.0x-3.3x acceleration.
    expect(Math.abs(fake.cursor.x - 500)).toBeLessThanOrEqual(1);
    expect(Math.abs(fake.cursor.y - 260)).toBeLessThanOrEqual(1);
    // The held travel was delivered as relative moves (game-delta semantics).
    expect(fake.log.filter((entry) => entry.op === "moveRel").length).toBeGreaterThan(0);
    expect(fake.log[fake.log.length - 1]).toEqual({ op: "buttonUp", button: "right" });
  });

  it("does not oscillate under a constant 3.3x acceleration (raw residual resend diverges for k>2)", async () => {
    const fake = createFakePointer({ cursorAt: { x: 200, y: 200 }, moveScale: 3.3 });
    const result = await holdMouseDrag({
      ...BASE_DRAG,
      durationMs: 400,
      backend: fake.backend,
      now: fake.now,
      sleep: fake.sleep,
    });
    expect(result.status).toBe("released");
    expect(Math.abs(fake.cursor.x - 500)).toBeLessThanOrEqual(1);
    expect(fake.cursor.y).toBe(200);
  });

  it("positions outside the primary monitor with bounded closed-loop relative moves", async () => {
    // Absolute normalization covers the primary desktop only; (200,200) is
    // outside a 150x150 primary, so positioning must fall back to relative.
    const fake = createFakePointer({
      cursorAt: { x: 100, y: 100 },
      primarySize: { width: 150, height: 150 },
    });
    await holdMouseDrag({ ...BASE_DRAG, backend: fake.backend, now: fake.now, sleep: fake.sleep });
    expect(fake.log.some((entry) => entry.op === "moveAbs")).toBe(false);
    // Positioning fell back to closed-loop relative moves: the first
    // correction (100,100) from (100,100) lands exactly on the start, so
    // the button goes down right after.
    expect(fake.log[0]).toEqual({ op: "moveRel", dx: 100, dy: 100 });
    expect(fake.log[1]).toEqual({ op: "buttonDown", button: "right" });
    // The gesture then completes to the target.
    expect(fake.cursor.x).toBe(500);
    expect(fake.cursor.y).toBe(200);
  });

  it("falls back to closed-loop relative positioning when the absolute landing misses the tolerance", async () => {
    const fake = createFakePointer({ cursorAt: { x: 100, y: 100 }, absError: { x: 60, y: 0 } });
    await holdMouseDrag({ ...BASE_DRAG, backend: fake.backend, now: fake.now, sleep: fake.sleep });
    // Absolute move attempted first and landed at (260,200) (60 px x-error,
    // y exact); the residual to the start (200,200) is (-60,0) and the
    // relative correction followed BEFORE the button went down.
    expect(fake.log[0]).toEqual({ op: "moveAbs", x: 200, y: 200 });
    expect(fake.log[1]).toEqual({ op: "moveRel", dx: -60, dy: 0 });
    expect(fake.log[2]).toEqual({ op: "buttonDown", button: "right" });
  });

  it("refuses to start the gesture when positioning cannot be achieved (nothing is held)", async () => {
    const fake = createFakePointer({
      cursorAt: { x: 100, y: 100 },
      primarySize: undefined, // absolute unavailable
      failMoveOnCall: 1, // the relative positioning move fails
    });
    const audit = dragAuditCollector();
    await expect(
      holdMouseDrag({
        ...BASE_DRAG,
        backend: fake.backend,
        now: fake.now,
        sleep: fake.sleep,
        audit: audit.audit,
      }),
    ).rejects.toThrow(/positioning failed/);
    expect(fake.log.some((entry) => entry.op === "buttonDown")).toBe(false);
    expect(audit.entries.at(-1)).toMatchObject({ status: "failed", reason: "injection_failed" });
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
    expect(first?.op).toBe("keyDown"); // alt (0xa4) held before the button.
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
    // Cursor already at the start: no positioning or gesture movement at all.
    expect(
      fake.log.filter((entry) => entry.op === "moveRel" || entry.op === "moveAbs"),
    ).toHaveLength(0);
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
    // The first two gesture moves succeed; the third fails (cursor starts at
    // the drag origin, so there is no positioning move).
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
    // Positioning happens (cursor at 300,300 -> 200,200) via the absolute
    // move; the zero travel produces no gesture moves.
    expect(fake.log.filter((entry) => entry.op === "moveAbs")).toHaveLength(1);
    expect(fake.log.filter((entry) => entry.op === "moveRel")).toHaveLength(0);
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
    expect(typeof first.mouseMoveAbs).toBe("function");
    expect(typeof first.primaryMonitorSize).toBe("function");
    expect(typeof first.mouseButtonDown).toBe("function");
    expect(typeof first.mouseButtonUp).toBe("function");
    expect(typeof first.windowRect).toBe("function");
    expect(typeof first.clientOrigin).toBe("function");
    // user32 is resolved without throwing.
    expect(() => first.cursorPosition()).not.toThrow();
    // The primary monitor size resolves in the same pixel space as the cursor.
    const size = first.primaryMonitorSize();
    expect(size !== undefined && size.width > 0 && size.height > 0).toBe(true);
    // Out-of-primary absolute targets fail closed without injecting.
    expect(first.mouseMoveAbs(-1, 0)).toBe(false);
    expect(first.mouseMoveAbs(size?.width ?? 0, 0)).toBe(false);
    // An invalid handle fails closed (undefined), never throws into a gesture.
    expect(first.windowRect(0n)).toBeUndefined();
    expect(first.clientOrigin(0n)).toBeUndefined();
  });
});
