// Bounded sustained pointer gestures for the Windows game-window path.
// Ticket b220dc27dbee08ff (BL-010): the pinned cua-driver wire reports
// ok:true for foreground mouse drags while state-polled games receive
// nothing, and discrete taps drop intermittently on a focus race. This
// module routes those gestures through the in-process Windows backend
// (shared koffi registration with windows-key-hold.ts) with the same
// guarantees the key hold established:
//   U1: in-process only; the sole entry point is the computer tool's
//       grant-filtered window-targeted path (no CLI, no PATH resolution).
//   U2: the granted window must be foreground before the button down (or
//       before a tap) and is re-checked during the gesture, so injected
//       pointer/key events never land in a foreign window.
//   U3: focus-loss release uses a debounce window so a transient HWND change
//       does not abort a healthy gesture.
//   U4: the button (and any held modifiers) are released on every exit path
//       (deadline, cancellation, focus loss, injection failure). A
//       native-layer crash without finally execution remains the same
//       documented residual risk as the key hold.
// Movement is RELATIVE (MOUSEEVENTF_MOVE without ABSOLUTE) with per-step
// deltas that sum exactly to the requested travel: state-polled games
// sample mouse deltas while the button is held, which absolute teleport
// pairs and tap-only wires do not provide.

import { parseKeyChord } from "./actions.js";
import {
  HOLD_KEY_FOCUS_DEBOUNCE_MS,
  HOLD_KEY_MAX_DURATION_MS,
  HOLD_KEY_POLL_MS,
  vkForHoldKeyName,
  type MouseButtonName,
  type WindowsPointerBackend,
} from "./windows-key-hold.js";

export const HOLD_MOUSE_MAX_DURATION_MS = HOLD_KEY_MAX_DURATION_MS;

export type MouseDragAuditEntry = {
  pid: number;
  windowId: number;
  hwnd: string;
  button: MouseButtonName;
  modifiers: string[];
  durationMs: number;
  status: "released" | "aborted" | "refused" | "failed";
  reason?: string;
  buttonDownAt?: number;
  buttonUpAt?: number;
  movesSent?: number;
  releaseFailed?: boolean;
};

export type ScreenDragPoints = { fromX: number; fromY: number; toX: number; toY: number };

/**
 * Convert window-path drag coordinates into screen pixels for the in-process
 * backend. The window-targeted wire carries image/client pixels of the
 * observation (zoom-origin observations keep the driver wire; the from_zoom
 * scaling stack is deliberately not reproduced in-process). Conversion is
 * client-origin based and the result is containment-checked against the
 * window frame rect: a gesture whose points would press outside the granted
 * window is refused instead of misfiring into a foreign application.
 */
export function resolveScreenDragPoints(options: {
  backend: Pick<WindowsPointerBackend, "resolveWindowHwnd" | "clientOrigin" | "windowRect">;
  pid: number;
  windowId: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}): ScreenDragPoints {
  const hwnd = options.backend.resolveWindowHwnd(options.pid, options.windowId);
  if (hwnd === undefined || hwnd === 0n) {
    throw new Error(
      "COMPUTER_INVALID_REQUEST: mouse drag could not resolve a unique visible window handle for the granted process; refresh list_windows and retry",
    );
  }
  const origin = options.backend.clientOrigin(hwnd);
  if (!origin) {
    throw new Error(
      "COMPUTER_INVALID_REQUEST: mouse drag could not resolve the window client origin; refresh list_windows and retry",
    );
  }
  const rect = options.backend.windowRect(hwnd);
  if (!rect) {
    throw new Error(
      "COMPUTER_INVALID_REQUEST: mouse drag could not resolve the window bounds; refresh list_windows and retry",
    );
  }
  const points: ScreenDragPoints = {
    fromX: origin.x + options.fromX,
    fromY: origin.y + options.fromY,
    toX: origin.x + options.toX,
    toY: origin.y + options.toY,
  };
  const inside = (x: number, y: number) =>
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  if (!inside(points.fromX, points.fromY) || !inside(points.toX, points.toY)) {
    throw new Error(
      "COMPUTER_INVALID_REQUEST: mouse drag points fall outside the granted window under the window-pixel interpretation; refresh the observation and retry",
    );
  }
  return points;
}

export type HoldMouseDragOptions = {
  backend: WindowsPointerBackend;
  pid: number;
  windowId: number;
  button: string;
  /** Start and end points in native (physical) screen pixels. */
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  /** Requested gesture duration in milliseconds; clamped to HOLD_MOUSE_MAX_DURATION_MS. */
  durationMs: number;
  /** Already-normalized modifier names (e.g. "alt") held alongside the button. */
  modifiers?: string[];
  signal?: AbortSignal;
  audit?: (entry: MouseDragAuditEntry) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  debounceMs?: number;
  pollMs?: number;
};

export type HoldMouseDragResult = {
  status: "released" | "aborted";
  reason?: "focus_lost" | "cancelled";
  button: MouseButtonName;
  modifiers: string[];
  durationMs: number;
  movesSent: number;
  releaseFailed: boolean;
};

export type KeyTapAuditEntry = {
  pid: number;
  windowId: number;
  hwnd: string;
  keys: string[];
  modifiers: string[];
  status: "released" | "refused" | "failed";
  reason?: string;
  releaseFailed?: boolean;
};

export type TapKeyChordOptions = {
  backend: WindowsPointerBackend;
  pid: number;
  windowId: number;
  /** Chord string parsed by parseKeyChord ("w", "alt+w"). */
  chord: string;
  audit?: (entry: KeyTapAuditEntry) => void;
};

export type TapKeyChordResult = {
  status: "released";
  keys: string[];
  modifiers: string[];
  releaseFailed: boolean;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error ? signal.reason : new Error("mouse gesture sleep aborted"),
      );
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Hold one mouse button for a bounded duration while moving the cursor from
 * (fromX,fromY) to (toX,toY) in per-step relative deltas. Returns only after
 * the button and every modifier are released (or release failed, which is
 * reported, never hidden). Refusals and injection failures throw; early
 * terminations (focus loss, cancellation) return status "aborted".
 */
export async function holdMouseDrag(options: HoldMouseDragOptions): Promise<HoldMouseDragResult> {
  const { backend, pid, windowId } = options;
  const { durationMs: rawDuration } = options;
  if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
    throw new Error("COMPUTER_INVALID_REQUEST: mouse drag durationMs must be >0");
  }
  const durationMs = Math.min(Math.round(rawDuration), HOLD_MOUSE_MAX_DURATION_MS);
  const button = options.button as MouseButtonName;
  const modifiers = options.modifiers ?? [];
  const modifierVks = modifiers.map((name) => vkForHoldKeyName(name));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const debounceMs = options.debounceMs ?? HOLD_KEY_FOCUS_DEBOUNCE_MS;
  const pollMs = options.pollMs ?? HOLD_KEY_POLL_MS;
  const emit = (entry: MouseDragAuditEntry) => {
    try {
      options.audit?.(entry);
    } catch {
      // Intentionally silent: audit must never break a gesture.
    }
  };

  const hwnd = backend.resolveWindowHwnd(pid, windowId);
  const base = {
    pid,
    windowId,
    hwnd: hwnd?.toString() ?? "unresolved",
    button,
    modifiers,
    durationMs,
  };
  if (hwnd === undefined || hwnd === 0n) {
    emit({ ...base, status: "refused", reason: "window_unresolved" });
    throw new Error(
      "COMPUTER_INVALID_REQUEST: mouse drag could not resolve a unique visible window handle for the granted process; refresh list_windows and retry",
    );
  }
  // U2: foreground verification before any injection.
  if (backend.foregroundHwnd() !== hwnd) {
    emit({ ...base, status: "refused", reason: "foreground_mismatch" });
    throw new Error(
      "COMPUTER_REFUSED_FOREGROUND: mouse drag requires the granted window to be foreground; bring_to_front first",
    );
  }

  // Position the cursor at the drag start with one relative move (DPI-safe:
  // no ABSOLUTE normalization, works across monitors). Failure here is a
  // pre-gesture injection failure: nothing is held yet.
  const cursor = backend.cursorPosition();
  const positionDx = options.fromX - cursor.x;
  const positionDy = options.fromY - cursor.y;
  if ((positionDx !== 0 || positionDy !== 0) && !backend.mouseMoveRel(positionDx, positionDy)) {
    emit({ ...base, status: "failed", reason: "injection_failed" });
    throw new Error(
      "COMPUTER_DRIVER_ERROR: mouse drag cursor positioning failed; nothing was held",
    );
  }

  const downModifiers: number[] = [];
  let buttonDown = false;
  let buttonDownAt: number | undefined;
  let buttonUpAt: number | undefined;
  let movesSent = 0;
  let releaseFailed = false;

  const release = () => {
    if (buttonUpAt !== undefined) {
      return;
    }
    // U4: reverse order (button first, then modifiers), best effort. A stray
    // release toward a foreign foreground window is a no-op for an app that
    // never received the matching press.
    if (buttonDown) {
      if (!backend.mouseButtonUp(button)) {
        releaseFailed = true;
      }
    }
    for (const vk of downModifiers.toReversed()) {
      if (!backend.keyUp(vk)) {
        releaseFailed = true;
      }
    }
    downModifiers.length = 0;
    buttonUpAt = now();
  };

  let status: HoldMouseDragResult["status"] = "released";
  let reason: HoldMouseDragResult["reason"];
  try {
    for (const vk of modifierVks) {
      if (!backend.keyDown(vk)) {
        release();
        emit({ ...base, status: "failed", reason: "injection_failed", movesSent });
        throw new Error(
          "COMPUTER_DRIVER_ERROR: mouse drag modifier injection failed; held state was released",
        );
      }
      downModifiers.push(vk);
    }
    if (!backend.mouseButtonDown(button)) {
      release();
      emit({ ...base, status: "failed", reason: "injection_failed", movesSent });
      throw new Error(
        "COMPUTER_DRIVER_ERROR: mouse drag button injection failed; held state was released",
      );
    }
    buttonDown = true;
    buttonDownAt = now();
    const startAt = buttonDownAt;
    const deadline = startAt + durationMs;
    const totalDx = options.toX - options.fromX;
    const totalDy = options.toY - options.fromY;
    let sentDx = 0;
    let sentDy = 0;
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
      // Proportional interpolation; rounding targets keep the accumulated
      // integer deltas exact so the travel sums to (toX-fromX, toY-fromY).
      const progress = Math.min(1, (now() - startAt) / durationMs);
      const targetDx = Math.round(totalDx * progress);
      const targetDy = Math.round(totalDy * progress);
      const stepDx = targetDx - sentDx;
      const stepDy = targetDy - sentDy;
      if (stepDx !== 0 || stepDy !== 0) {
        if (!backend.mouseMoveRel(stepDx, stepDy)) {
          release();
          emit({
            ...base,
            status: "failed",
            reason: "injection_failed",
            ...(buttonDownAt !== undefined ? { buttonDownAt } : {}),
            ...(buttonUpAt !== undefined ? { buttonUpAt } : {}),
            movesSent,
            ...(releaseFailed ? { releaseFailed: true } : {}),
          });
          throw new Error(
            "COMPUTER_DRIVER_ERROR: mouse drag movement injection failed; held state was released",
          );
        }
        sentDx = targetDx;
        sentDy = targetDy;
        movesSent += 1;
      }
      // U3: only a STABLE foreground change aborts; transient switches keep
      // the gesture alive.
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
    // U4 fail-safe: whatever the path, the button and modifiers are released.
    release();
  }
  emit({
    ...base,
    status,
    ...(reason ? { reason } : {}),
    ...(buttonDownAt !== undefined ? { buttonDownAt } : {}),
    ...(buttonUpAt !== undefined ? { buttonUpAt } : {}),
    movesSent,
    ...(releaseFailed ? { releaseFailed: true } : {}),
  });
  return {
    status: reason === undefined ? "released" : "aborted",
    ...(reason ? { reason } : {}),
    button,
    modifiers,
    durationMs,
    movesSent,
    releaseFailed,
  };
}

/**
 * One foreground-verified discrete key chord (tap). The driver wire drops
 * taps intermittently on a focus race; verifying the granted window is
 * foreground before injection converts a silent miss into an explicit
 * refusal and delivers the tap through the same cached backend.
 */
export async function tapKeyChordVerified(options: TapKeyChordOptions): Promise<TapKeyChordResult> {
  const { backend, pid, windowId } = options;
  const { key, modifiers } = parseKeyChord(options.chord, "win32");
  const vks = [...modifiers.map((name) => vkForHoldKeyName(name)), vkForHoldKeyName(key)];
  const emit = (entry: KeyTapAuditEntry) => {
    try {
      options.audit?.(entry);
    } catch {
      // Intentionally silent.
    }
  };

  const hwnd = backend.resolveWindowHwnd(pid, windowId);
  const base = { pid, windowId, hwnd: hwnd?.toString() ?? "unresolved", keys: [key], modifiers };
  if (hwnd === undefined || hwnd === 0n) {
    emit({ ...base, status: "refused", reason: "window_unresolved" });
    throw new Error(
      "COMPUTER_INVALID_REQUEST: key tap could not resolve a unique visible window handle for the granted process; refresh list_windows and retry",
    );
  }
  if (backend.foregroundHwnd() !== hwnd) {
    emit({ ...base, status: "refused", reason: "foreground_mismatch" });
    throw new Error(
      "COMPUTER_REFUSED_FOREGROUND: key tap requires the granted window to be foreground; bring_to_front first",
    );
  }

  const down: number[] = [];
  // U4 fail-safe helper: release every pressed key (best effort) and report
  // whether any release failed. Clearing `down` makes repeat calls no-ops.
  const releasePressedKeys = (): boolean => {
    let failed = false;
    for (const vk of down.toReversed()) {
      if (!backend.keyUp(vk)) {
        failed = true;
      }
    }
    down.length = 0;
    return failed;
  };
  let releaseFailed: boolean;
  try {
    for (const vk of vks) {
      if (!backend.keyDown(vk)) {
        // Release whatever went down before reporting the failure.
        releaseFailed = releasePressedKeys();
        emit({
          ...base,
          status: "failed",
          reason: "injection_failed",
          ...(releaseFailed ? { releaseFailed: true } : {}),
        });
        throw new Error(
          "COMPUTER_DRIVER_ERROR: key tap injection failed; pressed keys were released",
        );
      }
      down.push(vk);
    }
    releaseFailed = releasePressedKeys();
  } catch (error) {
    // U4 fail-safe: an unexpected throw must still release pressed keys. The
    // keyDown-failure path already released and cleared, so this is a no-op
    // there; only genuine unexpected failures reach a live release.
    releasePressedKeys();
    throw error;
  }
  emit({ ...base, status: "released", ...(releaseFailed ? { releaseFailed: true } : {}) });
  return { status: "released", keys: [key], modifiers, releaseFailed };
}
