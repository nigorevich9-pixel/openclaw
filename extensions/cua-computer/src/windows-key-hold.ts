// Bounded sustained key hold for the Windows game-window path.
// Ticket 508cbc6211604b31, repair spec knowledge-base/specs/HOLD-KEY-WINDOWS-BACKEND.md.
// Ticket b220dc27dbee08ff (BL-010) extends the same in-process backend with a
// mouse surface (button hold + pointer-acceleration-proof movement + foreground-verified taps):
// the pinned driver wire reports ok:true for foreground drags while state-polled
// games receive nothing, so sustained pointer input shares these U1-U4 guarantees.
// Movement semantics (BL-010 EPP repair): positioning uses one ABSOLUTE move
// (exact 1:1 under Windows pointer acceleration, which scales relative moves
// by a magnitude-dependent factor); the held travel stays RELATIVE so
// state-polled games keep sampling real deltas, corrected closed-loop.
//
// The pinned cua-driver (0.37.0, verified unchanged through 0.77.1) exposes key
// taps only; state-polled games sample held key state and taps do not move them.
// This module owns a bounded hold with genuine release guarantees:
//   U1: the backend is in-process only; the sole entry point is the computer
//       tool's grant-filtered window-targeted path (no CLI, no PATH resolution).
//   U2: the granted window must be foreground before KEYDOWN and re-checked
//       before KEYUP, so injected keys never land in a foreign window.
//   U3: focus-loss release uses a debounce window so a transient HWND change
//       (Unity fullscreen Alt+Enter) does not abort a healthy hold.
//   U4: KEYUP is emitted on every exit path (deadline, cancellation, focus
//       loss, injection failure, sleep interruption). A native-layer crash
//       without finally execution remains a documented residual risk; the QA
//       protocol adds a pre-run stuck-key check.
// Sustained input is never emulated with taps (F1), and grants are never
// bypassed: holdKeys only runs for a window resolved from the grant-filtered
// frame state.

import { parseHoldKeys } from "./actions.js";

export const HOLD_KEY_MAX_DURATION_MS = 10_000;
// U3 debounce bounds are ~300-500 ms; 400 ms is the middle of the band.
export const HOLD_KEY_FOCUS_DEBOUNCE_MS = 400;
export const HOLD_KEY_POLL_MS = 50;

const KEYEVENTF_EXTENDEDKEY = 0x0001;
const KEYEVENTF_KEYUP = 0x0002;
const INPUT_KEYBOARD = 1;
const INPUT_MOUSE = 0;
const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_ABSOLUTE = 0x8000;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;
const MAPVK_VK_TO_VSC = 0;
// MapVirtualKeyW packs the extended-key bit at 0x01000000.
const MAPVK_EXTENDED_MASK = 0x01000000;

const VK_MODIFIERS: Readonly<Record<string, number>> = Object.freeze({
  ctrl: 0xa2, // LCONTROL
  shift: 0xa0, // LSHIFT
  alt: 0xa4, // LMENU
  meta: 0x5b, // LWIN
});

const VK_NAMED: Readonly<Record<string, number>> = Object.freeze({
  enter: 0x0d,
  tab: 0x09,
  escape: 0x1b,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  capslock: 0x14,
  numlock: 0x90,
});

export type HoldKeyBackend = {
  /** Current foreground window handle, or 0n when none. */
  foregroundHwnd(): bigint;
  /**
   * Resolve the unique visible top-level window handle for a process. The
   * grant-filtered windowId is tried first as a direct handle; enumeration
   * must find exactly one visible window of the process, otherwise undefined.
   */
  resolveWindowHwnd(pid: number, windowId: number): bigint | undefined;
  /** Inject one key down; false when the injection was not delivered. */
  keyDown(vk: number): boolean;
  /** Inject one key up; false when the injection was not delivered. */
  keyUp(vk: number): boolean;
};

export type MouseButtonName = "left" | "right" | "middle";

/**
 * The sustained-pointer surface added for ticket b220dc27dbee08ff. It shares
 * one cached koffi registration with the key backend (the INPUT union already
 * carries MOUSEINPUT), so no second type registration can collide.
 */
export type WindowsPointerBackend = HoldKeyBackend & {
  /** Current cursor position in physical screen pixels. */
  cursorPosition(): { x: number; y: number };
  /** Inject one relative cursor move (no ABSOLUTE flag); false when undelivered. */
  mouseMoveRel(dx: number, dy: number): boolean;
  /**
   * Inject one ABSOLUTE cursor move to a physical screen-pixel target
   * (MOUSEEVENTF_MOVE|MOUSEEVENTF_ABSOLUTE, normalized against the primary
   * monitor). Absolute moves land 1:1 regardless of Windows pointer
   * acceleration, which scales relative moves by a magnitude-dependent
   * factor. False when undelivered or when the target is outside the
   * primary monitor (absolute normalization covers the primary desktop).
   */
  mouseMoveAbs(x: number, y: number): boolean;
  /**
   * Primary monitor size in the same screen-pixel space as
   * cursorPosition(), or undefined when it cannot be resolved. Lets the
   * caller decide whether an absolute move can represent the target.
   */
  primaryMonitorSize(): { width: number; height: number } | undefined;
  /** Inject one mouse button down; false when the injection was not delivered. */
  mouseButtonDown(button: MouseButtonName): boolean;
  /** Inject one mouse button up; false when the injection was not delivered. */
  mouseButtonUp(button: MouseButtonName): boolean;
  /**
   * Window frame rect in the same screen-pixel space as cursorPosition(), or
   * undefined when the rect cannot be resolved. Used to containment-check a
   * converted gesture so a button-down never lands in a foreign window.
   */
  windowRect(
    hwnd: bigint,
  ): { left: number; top: number; right: number; bottom: number } | undefined;
  /**
   * Client-area origin (0,0) in screen pixels, or undefined on failure. The
   * window-path wire carries image/client pixels; the in-process backend
   * converts them with this origin before injecting screen-space movement.
   */
  clientOrigin(hwnd: bigint): { x: number; y: number } | undefined;
};

const MOUSE_BUTTON_FLAGS: Readonly<Record<MouseButtonName, { down: number; up: number }>> =
  Object.freeze({
    left: Object.freeze({ down: MOUSEEVENTF_LEFTDOWN, up: MOUSEEVENTF_LEFTUP }),
    right: Object.freeze({ down: MOUSEEVENTF_RIGHTDOWN, up: MOUSEEVENTF_RIGHTUP }),
    middle: Object.freeze({ down: MOUSEEVENTF_MIDDLEDOWN, up: MOUSEEVENTF_MIDDLEUP }),
  });

/** Button flag pair for a mouse button name; throws on unknown names. */
export function mouseButtonFlags(button: string): { down: number; up: number } {
  const flags = MOUSE_BUTTON_FLAGS[button as MouseButtonName];
  if (!flags) {
    throw new Error(`COMPUTER_INVALID_REQUEST: unknown mouse button ${JSON.stringify(button)}`);
  }
  return flags;
}

export type HoldAuditEntry = {
  pid: number;
  windowId: number;
  hwnd: string;
  keys: string[];
  modifiers: string[];
  durationMs: number;
  status: "released" | "aborted" | "refused" | "failed";
  reason?: string;
  keyDownAt?: number;
  keyUpAt?: number;
  releaseFailed?: boolean;
};

export type HoldKeysOptions = {
  backend: HoldKeyBackend;
  pid: number;
  windowId: number;
  /** Hold keys string ("w", "ctrl+w", "w,s"); modifiers are held alongside. */
  keys: string;
  /** Requested hold duration in milliseconds; clamped to HOLD_KEY_MAX_DURATION_MS. */
  durationMs: number;
  signal?: AbortSignal;
  audit?: (entry: HoldAuditEntry) => void;
  /** Injectable clock and sleep make debounce and release paths unit-testable. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  debounceMs?: number;
  pollMs?: number;
};

export type HoldKeysResult = {
  status: "released" | "aborted";
  reason?: "focus_lost" | "cancelled";
  keys: string[];
  modifiers: string[];
  durationMs: number;
  releaseFailed: boolean;
};

export function vkForHoldKeyName(name: string): number {
  const lowered = name.toLowerCase();
  const modifier = VK_MODIFIERS[lowered];
  if (modifier !== undefined) {
    return modifier;
  }
  const named = VK_NAMED[lowered];
  if (named !== undefined) {
    return named;
  }
  if (/^[a-z]$/.test(lowered)) {
    return 0x41 + (lowered.charCodeAt(0) - 0x61);
  }
  const functionKey = /^f([1-9]|1[0-2])$/.exec(lowered);
  if (functionKey) {
    return 0x70 + (Number(functionKey[1]) - 1);
  }
  throw new Error(`COMPUTER_UNSUPPORTED_KEY: unknown hold key ${JSON.stringify(name)}`);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("hold_key sleep aborted"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Hold the parsed key set for a bounded duration against one resolved window.
 * Returns only after every injected key has been released (or release failed,
 * which is reported, never hidden). Refusals and injection failures throw;
 * early terminations (focus loss, cancellation) return status "aborted".
 */
export async function holdKeys(options: HoldKeysOptions): Promise<HoldKeysResult> {
  const { backend, pid, windowId } = options;
  const { durationMs: rawDuration } = options;
  if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
    throw new Error("COMPUTER_INVALID_REQUEST: hold_key durationMs must be >0");
  }
  const durationMs = Math.min(Math.round(rawDuration), HOLD_KEY_MAX_DURATION_MS);
  const { keys, modifiers } = parseHoldKeys(options.keys, "win32");
  const vks = [
    ...modifiers.map((name) => vkForHoldKeyName(name)),
    ...keys.map((name) => vkForHoldKeyName(name)),
  ];
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const debounceMs = options.debounceMs ?? HOLD_KEY_FOCUS_DEBOUNCE_MS;
  const pollMs = options.pollMs ?? HOLD_KEY_POLL_MS;
  const emit = (entry: HoldAuditEntry) => {
    // Audit must never break a hold: a failing sink is swallowed after the
    // release guarantees for this call have already run.
    try {
      options.audit?.(entry);
    } catch {
      // Intentionally silent.
    }
  };

  const hwnd = backend.resolveWindowHwnd(pid, windowId);
  const base = {
    pid,
    windowId,
    hwnd: hwnd?.toString() ?? "unresolved",
    keys,
    modifiers,
    durationMs,
  };
  if (hwnd === undefined || hwnd === 0n) {
    emit({ ...base, status: "refused", reason: "window_unresolved" });
    throw new Error(
      "COMPUTER_INVALID_REQUEST: hold_key could not resolve a unique visible window handle for the granted process; refresh list_windows and retry",
    );
  }
  // U2: foreground verification before KEYDOWN.
  if (backend.foregroundHwnd() !== hwnd) {
    emit({ ...base, status: "refused", reason: "foreground_mismatch" });
    throw new Error(
      "COMPUTER_REFUSED_FOREGROUND: hold_key requires the granted window to be foreground; bring_to_front first",
    );
  }

  const down: number[] = [];
  let keyDownAt: number | undefined;
  let keyUpAt: number | undefined;
  let releaseFailed = false;
  const release = () => {
    if (keyUpAt !== undefined) {
      return;
    }
    // U4: release on every exit path, best-effort in reverse order. A stray
    // KEYUP toward a foreign foreground window is a no-op for an app that
    // never received the matching KEYDOWN.
    for (const vk of down.toReversed()) {
      if (!backend.keyUp(vk)) {
        releaseFailed = true;
      }
    }
    down.length = 0;
    keyUpAt = now();
  };

  let status: HoldKeysResult["status"] = "released";
  let reason: HoldKeysResult["reason"];
  try {
    for (const vk of vks) {
      if (!backend.keyDown(vk)) {
        release();
        emit({
          ...base,
          status: "failed",
          reason: "injection_failed",
          ...(keyDownAt !== undefined ? { keyDownAt } : {}),
          ...(keyUpAt !== undefined ? { keyUpAt } : {}),
          ...(releaseFailed ? { releaseFailed: true } : {}),
        });
        throw new Error(
          "COMPUTER_DRIVER_ERROR: hold_key injection failed; held keys were released",
        );
      }
      down.push(vk);
    }
    keyDownAt = now();
    const deadline = keyDownAt + durationMs;
    let mismatchSince: number | undefined;
    while (now() < deadline) {
      const remaining = deadline - now();
      try {
        await sleep(Math.min(pollMs, remaining), options.signal);
      } catch {
        // Sleep interruption (abort) is a cancellation, not a driver error.
        reason = "cancelled";
        break;
      }
      if (options.signal?.aborted) {
        reason = "cancelled";
        break;
      }
      // U3: only a STABLE foreground change aborts; transient switches
      // (fullscreen transitions) keep the hold alive.
      if (backend.foregroundHwnd() === hwnd) {
        mismatchSince = undefined;
        continue;
      }
      mismatchSince ??= now();
      if (now() - mismatchSince >= debounceMs) {
        status = "aborted";
        reason = "focus_lost";
        break;
      }
    }
    if (reason === undefined && now() >= deadline) {
      status = "released";
    } else if (status === "released" && reason !== undefined) {
      status = "aborted";
    }
  } finally {
    // U4 fail-safe: whatever the path, every pressed key is released.
    release();
  }
  emit({
    ...base,
    status,
    ...(reason ? { reason } : {}),
    ...(keyDownAt !== undefined ? { keyDownAt } : {}),
    ...(keyUpAt !== undefined ? { keyUpAt } : {}),
    ...(releaseFailed ? { releaseFailed: true } : {}),
  });
  return {
    status: reason === undefined ? "released" : "aborted",
    ...(reason ? { reason } : {}),
    keys,
    modifiers,
    durationMs,
    releaseFailed,
  };
}

/**
 * Windows in-process backend over user32 (koffi FFI). Loaded lazily and only
 * on win32; there is no standalone executable or PATH-resolved entry point.
 *
 * koffi type names live in a process-global registry, and the node runtime is
 * long-lived across tool calls: registering on every factory call made the
 * second hold_key in one process fail with "Duplicate type name 'KEYBDINPUT'"
 * before any input was dispatched. The backend is therefore cached per process
 * (types registered exactly once), and the type names carry an
 * OPENCLAW_CUA_ prefix so unrelated koffi consumers in the same process
 * cannot collide with them either.
 */
let windowsKeyHoldBackendPromise: Promise<WindowsPointerBackend> | undefined;
// True once koffi type registration has started in this process. A failed
// init after that point may have left types in the process-global koffi
// registry, so dropping the cache would let a retry collide with "Duplicate
// type name" and mask the root error; the rejected promise is kept instead so
// every later call reports the same root cause. Only a failure before the
// first registration (koffi import/load) is safe to retry.
let windowsKeyHoldRegistrationStarted = false;

export async function createWindowsKeyHoldBackend(): Promise<WindowsPointerBackend> {
  if (process.platform !== "win32") {
    throw new Error("COMPUTER_UNSUPPORTED_ACTION: hold_key is Windows-only");
  }
  windowsKeyHoldBackendPromise ??= initWindowsKeyHoldBackend().catch((error: unknown) => {
    if (!windowsKeyHoldRegistrationStarted) {
      windowsKeyHoldBackendPromise = undefined;
    }
    throw error;
  });
  return windowsKeyHoldBackendPromise;
}

async function initWindowsKeyHoldBackend(): Promise<WindowsPointerBackend> {
  const module = await import("koffi");
  const koffi = module.default ?? module;
  const user32 = koffi.load("user32.dll");

  windowsKeyHoldRegistrationStarted = true;
  const KEYBDINPUT = koffi.struct("OPENCLAW_CUA_KEYBDINPUT", {
    wVk: "uint16",
    wScan: "uint16",
    dwFlags: "uint32",
    time: "uint32",
    dwExtraInfo: "void*",
  });
  const MOUSEINPUT = koffi.struct("OPENCLAW_CUA_MOUSEINPUT", {
    dx: "int32",
    dy: "int32",
    mouseData: "uint32",
    dwFlags: "uint32",
    time: "uint32",
    dwExtraInfo: "void*",
  });
  const INPUT_UNION = koffi.union("OPENCLAW_CUA_INPUT_UNION", { ki: KEYBDINPUT, mi: MOUSEINPUT });
  const INPUT = koffi.struct("OPENCLAW_CUA_INPUT", { type: "uint32", data: INPUT_UNION });
  const inputSize = koffi.sizeof(INPUT);

  const POINT = koffi.struct("OPENCLAW_CUA_POINT", { x: "int32", y: "int32" });
  const RECT = koffi.struct("OPENCLAW_CUA_RECT", {
    left: "int32",
    top: "int32",
    right: "int32",
    bottom: "int32",
  });

  const GetForegroundWindow = user32.func("GetForegroundWindow", "void*", []);
  const GetCursorPos = user32.func("GetCursorPos", "bool", [koffi.pointer(POINT)]);
  const GetSystemMetrics = user32.func("GetSystemMetrics", "int32", ["int32"]);
  const GetWindowRect = user32.func("GetWindowRect", "bool", ["void*", koffi.pointer(RECT)]);
  const ClientToScreen = user32.func("ClientToScreen", "bool", ["void*", koffi.pointer(POINT)]);
  const SendInput = user32.func("SendInput", "int32", ["uint32", koffi.pointer(INPUT), "int32"]);
  const IsWindow = user32.func("IsWindow", "bool", ["void*"]);
  const IsWindowVisible = user32.func("IsWindowVisible", "bool", ["void*"]);
  const GetWindowThreadProcessId = user32.func("GetWindowThreadProcessId", "uint32", [
    "void*",
    koffi.pointer("uint32"),
  ]);
  const MapVirtualKeyW = user32.func("MapVirtualKeyW", "uint32", ["uint32", "uint32"]);
  // Callback type for EnumWindows. Two koffi rules apply (node_modules/koffi/
  // doc/callbacks.md): the proto must carry a unique OPENCLAW_CUA_ name (the
  // type registry is process-global), and a raw proto CANNOT be used as a
  // func parameter - koffi requires a POINTER to the callback type (otherwise
  // "Type X cannot be used as a parameter", for anonymous or named protos).
  // __stdcall is the documented Windows API convention for such callbacks.
  const ENUM_PROC = koffi.proto("__stdcall", "OPENCLAW_CUA_ENUM_PROC", "bool", ["void*", "void*"]);
  const ENUM_PROC_PTR = koffi.pointer("OPENCLAW_CUA_ENUM_PROC_PTR", ENUM_PROC);
  const EnumWindows = user32.func("EnumWindows", "bool", [ENUM_PROC_PTR, "void*"]);

  const pidOf = (hwnd: bigint): number => {
    const out = Buffer.alloc(4);
    GetWindowThreadProcessId(hwnd, out);
    return out.readUInt32LE(0);
  };

  const inject = (vk: number, keyUp: boolean): boolean => {
    const mapped = MapVirtualKeyW(vk, MAPVK_VK_TO_VSC);
    const scan = mapped & 0xff;
    const extended = (mapped & MAPVK_EXTENDED_MASK) !== 0 ? KEYEVENTF_EXTENDEDKEY : 0;
    const input = {
      type: INPUT_KEYBOARD,
      data: {
        ki: {
          wVk: vk,
          wScan: scan,
          dwFlags: extended | (keyUp ? KEYEVENTF_KEYUP : 0),
          time: 0,
          dwExtraInfo: 0,
        },
      },
    };
    return SendInput(1, input, inputSize) === 1;
  };

  const injectMouse = (dwFlags: number, dx: number, dy: number): boolean => {
    const input = {
      type: INPUT_MOUSE,
      data: {
        mi: { dx, dy, mouseData: 0, dwFlags, time: 0, dwExtraInfo: 0 },
      },
    };
    return SendInput(1, input, inputSize) === 1;
  };

  return {
    foregroundHwnd() {
      const hwnd = GetForegroundWindow();
      return hwnd === null || hwnd === undefined ? 0n : BigInt(hwnd);
    },
    resolveWindowHwnd(pid, windowId) {
      if (Number.isSafeInteger(windowId) && windowId > 0) {
        const candidate = BigInt(windowId);
        if (IsWindow(candidate) && pidOf(candidate) === pid) {
          return candidate;
        }
      }
      const matches: bigint[] = [];
      const callback = koffi.register((hwnd: unknown) => {
        const handle = BigInt(hwnd as number);
        if (IsWindowVisible(handle) && pidOf(handle) === pid) {
          matches.push(handle);
        }
        return true;
      }, ENUM_PROC_PTR);
      try {
        EnumWindows(callback, 0);
      } finally {
        koffi.unregister(callback);
      }
      return matches.length === 1 ? matches[0] : undefined;
    },
    keyDown(vk) {
      return inject(vk, false);
    },
    keyUp(vk) {
      return inject(vk, true);
    },
    cursorPosition() {
      const point = Buffer.alloc(8);
      GetCursorPos(point);
      return { x: point.readInt32LE(0), y: point.readInt32LE(4) };
    },
    windowRect(hwnd) {
      const rect = Buffer.alloc(16);
      if (!GetWindowRect(hwnd, rect)) {
        return undefined;
      }
      return {
        left: rect.readInt32LE(0),
        top: rect.readInt32LE(4),
        right: rect.readInt32LE(8),
        bottom: rect.readInt32LE(12),
      };
    },
    clientOrigin(hwnd) {
      // Zero-initialized buffer carries the (0,0) client point.
      const point = Buffer.alloc(8);
      if (!ClientToScreen(hwnd, point)) {
        return undefined;
      }
      return { x: point.readInt32LE(0), y: point.readInt32LE(4) };
    },
    mouseMoveRel(dx, dy) {
      return injectMouse(MOUSEEVENTF_MOVE, dx, dy);
    },
    mouseMoveAbs(x, y) {
      const width = GetSystemMetrics(SM_CXSCREEN);
      const height = GetSystemMetrics(SM_CYSCREEN);
      if (width <= 0 || height <= 0 || x < 0 || x >= width || y < 0 || y >= height) {
        return false;
      }
      // Normalized device coordinates (0..65535 across the primary desktop).
      // GetSystemMetrics and GetCursorPos stay consistent within the
      // process DPI context (both virtualized when unaware, both physical
      // when aware); the 1:1 landing was verified (error <= 1 px) in both
      // contexts on the QA node (BL-010 EPP probe, 2026-12-21).
      const nx = Math.round((x * 65536) / width);
      const ny = Math.round((y * 65536) / height);
      return injectMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, nx, ny);
    },
    primaryMonitorSize() {
      const width = GetSystemMetrics(SM_CXSCREEN);
      const height = GetSystemMetrics(SM_CYSCREEN);
      if (width <= 0 || height <= 0) {
        return undefined;
      }
      return { width, height };
    },
    mouseButtonDown(button) {
      return injectMouse(mouseButtonFlags(button).down, 0, 0);
    },
    mouseButtonUp(button) {
      return injectMouse(mouseButtonFlags(button).up, 0, 0);
    },
  };
}
