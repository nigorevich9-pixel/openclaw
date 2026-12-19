import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseHoldKeys } from "./actions.js";
import {
  HOLD_KEY_MAX_DURATION_MS,
  createWindowsKeyHoldBackend,
  holdKeys,
  vkForHoldKeyName,
  type HoldAuditEntry,
  type HoldKeyBackend,
} from "./windows-key-hold.js";

const TARGET_HWND = 0x123n;
const FOREIGN_HWND = 0x999n;

type FakeOptions = {
  hwnd?: bigint | undefined;
  foregroundAt?: (now: number) => bigint;
  failKeyDownVks?: number[];
  failKeyUp?: boolean;
};

function createFake(options: FakeOptions = {}) {
  const log: Array<{ op: "down" | "up"; vk: number }> = [];
  let clock = 1000;
  // "hwnd" in options distinguishes an explicit undefined (unresolved) from the default.
  const hwnd = "hwnd" in options ? options.hwnd : TARGET_HWND;
  const backend: HoldKeyBackend = {
    foregroundHwnd: () => options.foregroundAt?.(clock) ?? TARGET_HWND,
    resolveWindowHwnd: () => hwnd,
    keyDown: (vk) => {
      log.push({ op: "down", vk });
      return !(options.failKeyDownVks ?? []).includes(vk);
    },
    keyUp: (vk) => {
      log.push({ op: "up", vk });
      return !options.failKeyUp;
    },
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

function auditCollector() {
  const entries: HoldAuditEntry[] = [];
  return { entries, audit: (entry: HoldAuditEntry) => void entries.push(entry) };
}

describe("createWindowsKeyHoldBackend koffi registration", () => {
  // Regression for the runtime defect found on the QA node (QA run 374fa114):
  // koffi type names live in a process-global registry, so re-registering
  // KEYBDINPUT on every factory call made the second hold_key in one long-lived
  // runtime process fail with "Duplicate type name 'KEYBDINPUT'" before any
  // input was dispatched. The factory must register once per process and hand
  // out the same backend on repeated calls.
  it("does not re-register koffi types on repeated factory calls", async () => {
    if (process.platform !== "win32") {
      await expect(createWindowsKeyHoldBackend()).rejects.toThrow(/Windows-only/);
      return;
    }
    const first = await createWindowsKeyHoldBackend();
    const second = await createWindowsKeyHoldBackend();
    expect(second).toBe(first);
  });

  it("hands out a backend whose key surface is functional after repeated calls", async () => {
    if (process.platform !== "win32") {
      return;
    }
    await createWindowsKeyHoldBackend();
    const again = await createWindowsKeyHoldBackend();
    expect(typeof again.foregroundHwnd).toBe("function");
    expect(typeof again.keyDown).toBe("function");
    expect(typeof again.keyUp).toBe("function");
    // foregroundHwnd must be callable (user32 resolved) without throwing.
    expect(() => again.foregroundHwnd()).not.toThrow();
  });
});

describe("parseHoldKeys", () => {
  it("parses simultaneous keys and modifier chords", () => {
    expect(parseHoldKeys("w", "win32")).toEqual({ keys: ["w"], modifiers: [] });
    expect(parseHoldKeys("ctrl+w", "win32")).toEqual({ keys: ["w"], modifiers: ["ctrl"] });
    expect(parseHoldKeys("w,s", "win32")).toEqual({ keys: ["w", "s"], modifiers: [] });
    expect(parseHoldKeys("UP", "win32")).toEqual({ keys: ["up"], modifiers: [] });
    expect(parseHoldKeys("w,w", "win32")).toEqual({ keys: ["w"], modifiers: [] });
    expect(parseHoldKeys("alt ctrl w", "win32")).toEqual({
      keys: ["w"],
      modifiers: ["alt", "ctrl"],
    });
  });

  it("refuses empty, layout-dependent, and modifier-only holds", () => {
    expect(() => parseHoldKeys("", "win32")).toThrow(/at least one key/);
    expect(() => parseHoldKeys(undefined, "win32")).toThrow(/at least one key/);
    expect(() => parseHoldKeys("7", "win32")).toThrow(/layout/);
    expect(() => parseHoldKeys("ctrl+shift", "win32")).toThrow(/non-modifier/);
    expect(() => parseHoldKeys("nope!", "win32")).toThrow();
  });
});

describe("vkForHoldKeyName", () => {
  it("maps the validated set", () => {
    expect(vkForHoldKeyName("w")).toBe(0x57);
    expect(vkForHoldKeyName("a")).toBe(0x41);
    expect(vkForHoldKeyName("up")).toBe(0x26);
    expect(vkForHoldKeyName("right")).toBe(0x27);
    expect(vkForHoldKeyName("ctrl")).toBe(0xa2);
    expect(vkForHoldKeyName("shift")).toBe(0xa0);
    expect(vkForHoldKeyName("alt")).toBe(0xa4);
    expect(vkForHoldKeyName("meta")).toBe(0x5b);
    expect(vkForHoldKeyName("enter")).toBe(0x0d);
    expect(vkForHoldKeyName("space")).toBe(0x20);
    expect(vkForHoldKeyName("f5")).toBe(0x74);
    expect(vkForHoldKeyName("f12")).toBe(0x7b);
  });

  it("refuses unknown names", () => {
    expect(() => vkForHoldKeyName("f13")).toThrow(/COMPUTER_UNSUPPORTED_KEY/);
    expect(() => vkForHoldKeyName("semicolon")).toThrow(/COMPUTER_UNSUPPORTED_KEY/);
  });
});

describe("holdKeys bounds (U: (0, 10000])", () => {
  it("refuses non-positive and non-finite durations before any injection", async () => {
    for (const durationMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const fake = createFake();
      await expect(
        holdKeys({ ...fake, pid: 7, windowId: 99, keys: "w", durationMs }),
      ).rejects.toThrow(/COMPUTER_INVALID_REQUEST/);
      expect(fake.log).toEqual([]);
    }
  });

  it("clamps durations above the bound instead of emulating longer holds", async () => {
    const fake = createFake();
    const result = await holdKeys({
      ...fake,
      pid: 7,
      windowId: 99,
      keys: "w",
      durationMs: HOLD_KEY_MAX_DURATION_MS + 5_000,
    });
    expect(result.durationMs).toBe(HOLD_KEY_MAX_DURATION_MS);
    expect(result.status).toBe("released");
  });
});

describe("holdKeys refusals (U1 deny-by-default, U2 foreground)", () => {
  it("refuses an unresolved window handle without injecting", async () => {
    const fake = createFake({ hwnd: undefined });
    const { entries, audit } = auditCollector();
    await expect(
      holdKeys({ ...fake, pid: 7, windowId: 99, keys: "w", durationMs: 500, audit }),
    ).rejects.toThrow(/unique visible window handle/);
    expect(fake.log).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: "refused", reason: "window_unresolved" });
  });

  it("refuses a foreign foreground window before KEYDOWN", async () => {
    const fake = createFake({ foregroundAt: () => FOREIGN_HWND });
    const { entries, audit } = auditCollector();
    await expect(
      holdKeys({ ...fake, pid: 7, windowId: 99, keys: "w", durationMs: 500, audit }),
    ).rejects.toThrow(/COMPUTER_REFUSED_FOREGROUND/);
    expect(fake.log).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: "refused", reason: "foreground_mismatch" });
  });
});

describe("holdKeys lifecycle", () => {
  it("holds the full duration, releases in reverse order, and audits timestamps", async () => {
    const fake = createFake();
    const { entries, audit } = auditCollector();
    const result = await holdKeys({
      ...fake,
      pid: 7,
      windowId: 99,
      keys: "alt ctrl w",
      durationMs: 500,
      audit,
    });
    expect(result).toMatchObject({
      status: "released",
      keys: ["w"],
      modifiers: ["alt", "ctrl"],
      durationMs: 500,
      releaseFailed: false,
    });
    // Modifiers press first, keys release in reverse order.
    expect(fake.log).toEqual([
      { op: "down", vk: 0xa4 },
      { op: "down", vk: 0xa2 },
      { op: "down", vk: 0x57 },
      { op: "up", vk: 0x57 },
      { op: "up", vk: 0xa2 },
      { op: "up", vk: 0xa4 },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: "released",
      pid: 7,
      windowId: 99,
      hwnd: TARGET_HWND.toString(),
      keys: ["w"],
      modifiers: ["alt", "ctrl"],
      durationMs: 500,
      keyDownAt: 1000,
      keyUpAt: 1500,
    });
  });

  it("keeps a healthy hold alive through a transient focus change (U3 debounce)", async () => {
    // Foreground is foreign only within [1200, 1400): shorter than the 400 ms
    // debounce band, like a fullscreen transition.
    const fake = createFake({
      foregroundAt: (now) => (now >= 1200 && now < 1400 ? FOREIGN_HWND : TARGET_HWND),
    });
    const { entries, audit } = auditCollector();
    const result = await holdKeys({
      ...fake,
      pid: 7,
      windowId: 99,
      keys: "w",
      durationMs: 2000,
      audit,
    });
    expect(result.status).toBe("released");
    expect(entries[0]?.status).toBe("released");
    expect(fake.log.filter((entry) => entry.op === "up")).toHaveLength(1);
  });

  it("releases early on a stable focus loss (U3) and audits the reason", async () => {
    // Foreign from t=1200 onward: the mismatch is stable past the debounce.
    const fake = createFake({ foregroundAt: (now) => (now >= 1200 ? FOREIGN_HWND : TARGET_HWND) });
    const { entries, audit } = auditCollector();
    const result = await holdKeys({
      ...fake,
      pid: 7,
      windowId: 99,
      keys: "w,s",
      durationMs: 5000,
      audit,
    });
    expect(result).toMatchObject({ status: "aborted", reason: "focus_lost" });
    expect(result.releaseFailed).toBe(false);
    // Both pressed keys were released despite the early abort.
    const downs = fake.log.filter((entry) => entry.op === "down").map((entry) => entry.vk);
    const ups = fake.log.filter((entry) => entry.op === "up").map((entry) => entry.vk);
    expect(ups).toEqual(downs.toReversed());
    expect(entries[0]).toMatchObject({ status: "aborted", reason: "focus_lost" });
  });

  it("releases every pressed key when an injection fails mid-hold", async () => {
    const fake = createFake({ failKeyDownVks: [0x57] }); // w fails after ctrl pressed
    const { entries, audit } = auditCollector();
    await expect(
      holdKeys({ ...fake, pid: 7, windowId: 99, keys: "ctrl w", durationMs: 500, audit }),
    ).rejects.toThrow(/injection failed/);
    expect(fake.log).toEqual([
      { op: "down", vk: 0xa2 },
      { op: "down", vk: 0x57 },
      { op: "up", vk: 0xa2 },
    ]);
    expect(entries[0]).toMatchObject({ status: "failed", reason: "injection_failed" });
  });

  it("treats a sleep interruption as cancellation and still releases (U4)", async () => {
    const fake = createFake();
    const controller = new AbortController();
    const { entries, audit } = auditCollector();
    const pending = holdKeys({
      ...fake,
      pid: 7,
      windowId: 99,
      keys: "w",
      durationMs: 5000,
      signal: controller.signal,
      audit,
      sleep: async () => {
        controller.abort();
        throw controller.signal.reason ?? new Error("aborted");
      },
    });
    const result = await pending;
    expect(result).toMatchObject({ status: "aborted", reason: "cancelled" });
    expect(fake.log.filter((entry) => entry.op === "up")).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: "aborted", reason: "cancelled" });
  });

  it("reports a failed release honestly instead of hiding it", async () => {
    const fake = createFake({ failKeyUp: true });
    const { entries, audit } = auditCollector();
    const result = await holdKeys({
      ...fake,
      pid: 7,
      windowId: 99,
      keys: "w",
      durationMs: 100,
      audit,
    });
    expect(result.status).toBe("released");
    expect(result.releaseFailed).toBe(true);
    expect(entries[0]).toMatchObject({ status: "released", releaseFailed: true });
  });

  it("never lets a failing audit sink break the hold", async () => {
    const fake = createFake();
    const result = await holdKeys({
      ...fake,
      pid: 7,
      windowId: 99,
      keys: "w",
      durationMs: 100,
      audit: () => {
        throw new Error("audit sink down");
      },
    });
    expect(result.status).toBe("released");
    expect(fake.log.filter((entry) => entry.op === "up")).toHaveLength(1);
  });
});

describe("hold_key entry-point hygiene (A2)", () => {
  it("ships no standalone executable entry for the helper", () => {
    const packageJson = JSON.parse(
      fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json"),
        "utf8",
      ),
    ) as { bin?: unknown };
    expect(packageJson.bin).toBeUndefined();
  });
});
