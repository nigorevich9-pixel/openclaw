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
// Movement semantics (rev. BL-010 EPP repair): positioning uses ONE
// ABSOLUTE move (MOUSEEVENTF_MOVE|ABSOLUTE) which is exact 1:1 even with
// Windows pointer acceleration enabled - EPP scales relative moves
// 1.0x-3.3x by delta magnitude (measured on the QA node), which is what
// mispositioned the old relative-move button-down into a foreign window.
// Nothing is held yet, so game-delta semantics are not needed there. The
// held travel stays RELATIVE (MOUSEEVENTF_MOVE without ABSOLUTE) because
// state-polled games sample real mouse deltas while the button is held,
// but every correction is closed-loop: the cursor position is read back
// and the residual to the interpolated target is compensated with a
// scale-learned relative delta, so pointer acceleration can neither
// displace the button-down nor leave the final placement short of
// (toX,toY).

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
  /** Ticket P0.4 (Option C): requested gesture vector for drag receipts. */
  receiptMovement: DragReceiptMovement;
  releaseFailed: boolean;
};

export type DragReceiptMovement = {
  /** Requested endpoint-minus-origin vector in the gesture's pixel space. */
  deltaPx: { dx: number; dy: number };
  /** Set only for a zero-delta hold, which cannot generate mouse.delta. */
  warning?: string;
};

/**
 * Ticket P0.4 (Option C): describe the requested drag vector for the receipt.
 * A zero vector means the button is held without pointer movement; state-polling
 * games receive no mouse.delta, so the receipt says so instead of reporting an
 * honest ok:true for a gesture that cannot move the camera or the capsule.
 */
export function dragReceiptMovement(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): DragReceiptMovement {
  const dx = toX - fromX;
  const dy = toY - fromY;
  return {
    deltaPx: { dx, dy },
    ...(dx === 0 && dy === 0
      ? {
          warning:
            "zero-delta drag: the button was held without pointer movement; no mouse.delta was generated",
        }
      : {}),
  };
}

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
 * Final-placement tolerance in physical pixels per axis. GetCursorPos is
 * pixel-granular and the verified absolute landing error is <= 1 px, so 1 px
 * is the honest accuracy bound of the whole gesture.
 */
const POSITION_TOLERANCE_PX = 1;
/** Bounded closed-loop relative positioning attempts before declaring failure. */
const POSITION_MAX_ATTEMPTS = 6;
/** Bounded settle attempts after the deadline so the last corrections land. */
const SETTLE_MAX_ATTEMPTS = 8;
// Pointer-acceleration scale estimate bounds. The measured QA-node EPP curve
// spans 1.0x-3.3x; the bounds keep a bad single measurement from producing an
// absurd correction without ever excluding the plausible range.
const SCALE_MIN = 0.25;
const SCALE_MAX = 8;

function withinPlacementTolerance(x: number, y: number, targetX: number, targetY: number): boolean {
  return (
    Math.abs(x - targetX) <= POSITION_TOLERANCE_PX && Math.abs(y - targetY) <= POSITION_TOLERANCE_PX
  );
}

/**
 * Learn the pointer-acceleration scale from one move's measured landing.
 * Invalid measurements (zero sent delta, no movement, non-finite) keep the
 * previous estimate; the result is clamped to the plausible EPP band.
 */
function clampScaleEstimate(sent: number, actual: number, previous: number): number {
  if (sent === 0) {
    return previous;
  }
  const measured = actual / sent;
  if (!Number.isFinite(measured) || measured <= 0) {
    return previous;
  }
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, measured));
}

/**
 * One relative correction delta for a residual: pre-divided by the learned
 * pointer-acceleration scale so the move lands ON the residual instead of k
 * times it. A raw residual resend oscillates and diverges for k>2 (each
 * round overshoots by k-1); a residual of at least 1 px always yields a move
 * of at least 1 px toward the target.
 */
function correctionDelta(residual: number, scaleEstimate: number): number {
  if (residual === 0) {
    return 0;
  }
  const scaled = Math.round(residual / scaleEstimate);
  return scaled !== 0 ? scaled : Math.sign(residual);
}

/**
 * Bounded closed-loop relative positioning onto (targetX,targetY): each
 * attempt reads the cursor, pre-divides the residual by the learned
 * pointer-acceleration scale and sends ONE relative move, then measures
 * where it landed (next attempt start; the poll cadence is the settle
 * window) before planning the next correction. Returns true when the cursor
 * reaches the tolerance band, false when the attempts or injections ran out
 * (the caller decides how to report that). Used for the pre-gesture
 * positioning fallback (targets outside the primary monitor, which absolute
 * normalization cannot represent) - never while a button is held.
 */
async function settleCursorRelative(
  backend: Pick<WindowsPointerBackend, "cursorPosition" | "mouseMoveRel">,
  targetX: number,
  targetY: number,
  maxAttempts: number,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<boolean> {
  let scaleEstimateX = 1;
  let scaleEstimateY = 1;
  let lastSentX = 0;
  let lastSentY = 0;
  let lastCursor: { x: number; y: number } | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const cursor = backend.cursorPosition();
    if (lastCursor !== undefined) {
      scaleEstimateX = clampScaleEstimate(lastSentX, cursor.x - lastCursor.x, scaleEstimateX);
      scaleEstimateY = clampScaleEstimate(lastSentY, cursor.y - lastCursor.y, scaleEstimateY);
    }
    if (withinPlacementTolerance(cursor.x, cursor.y, targetX, targetY)) {
      return true;
    }
    const deltaX = correctionDelta(targetX - cursor.x, scaleEstimateX);
    const deltaY = correctionDelta(targetY - cursor.y, scaleEstimateY);
    if (!backend.mouseMoveRel(deltaX, deltaY)) {
      return false;
    }
    lastSentX = deltaX;
    lastSentY = deltaY;
    lastCursor = cursor;
    // Let the injected move land before measuring it: SendInput delivery is
    // asynchronous to the caller. The poll cadence is the settle window.
    await sleep(HOLD_KEY_POLL_MS);
  }
  const final = backend.cursorPosition();
  return withinPlacementTolerance(final.x, final.y, targetX, targetY);
}

/**
 * Hold one mouse button for a bounded duration while moving the cursor from
 * (fromX,fromY) to (toX,toY): one absolute positioning move before the
 * button goes down, then closed-loop relative travel (scale-learned
 * corrections against the interpolated target) with a bounded settle tail.
 * Returns only after the button and every modifier are released (or release
 * failed, which is reported, never hidden). Refusals and injection failures
 * throw; early terminations (focus loss, cancellation) return status "aborted".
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

  // Position the cursor at the drag start BEFORE any button goes down. One
  // ABSOLUTE move is exact 1:1 even with Windows pointer acceleration
  // enabled (EPP scales relative moves 1.0x-3.3x by delta magnitude - the
  // measured QA-node curve that mispositioned the old relative-move
  // button-down into a foreign window). Nothing is held yet, so
  // game-delta semantics are not needed here. Absolute normalization covers
  // the primary monitor only; outside it (or when the absolute landing
  // misses the tolerance), fall back to bounded closed-loop relative
  // positioning. Failure here is a pre-gesture injection failure: nothing
  // is held yet.
  const start = backend.cursorPosition();
  if (start.x !== options.fromX || start.y !== options.fromY) {
    const size = backend.primaryMonitorSize();
    const absoluteUsable =
      size !== undefined &&
      options.fromX >= 0 &&
      options.fromX < size.width &&
      options.fromY >= 0 &&
      options.fromY < size.height;
    let positioned = false;
    if (absoluteUsable && backend.mouseMoveAbs(options.fromX, options.fromY)) {
      const landed = backend.cursorPosition();
      positioned = withinPlacementTolerance(landed.x, landed.y, options.fromX, options.fromY);
    }
    if (!positioned) {
      positioned = await settleCursorRelative(
        backend,
        options.fromX,
        options.fromY,
        POSITION_MAX_ATTEMPTS,
        sleep,
      );
    }
    if (!positioned) {
      emit({ ...base, status: "failed", reason: "injection_failed" });
      throw new Error(
        "COMPUTER_DRIVER_ERROR: mouse drag cursor positioning failed; nothing was held",
      );
    }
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
    // Closed-loop travel state: the pointer-acceleration scale is learned
    // from each correction's measured landing, and every poll steers the
    // ACTUAL cursor at the time-interpolated target instead of open-loop
    // summing planned deltas. Under EPP the planned deltas no longer equal
    // the cursor travel; the residual feedback is what makes the placement
    // exact despite acceleration.
    let scaleEstimateX = 1;
    let scaleEstimateY = 1;
    let lastSentX = 0;
    let lastSentY = 0;
    let lastCursor: { x: number; y: number } | undefined;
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
      const cursor = backend.cursorPosition();
      // Learn the scale from the previous correction move: it has landed by
      // now (the poll cadence is the settle window).
      if (lastCursor !== undefined) {
        scaleEstimateX = clampScaleEstimate(lastSentX, cursor.x - lastCursor.x, scaleEstimateX);
        scaleEstimateY = clampScaleEstimate(lastSentY, cursor.y - lastCursor.y, scaleEstimateY);
      }
      lastCursor = cursor;
      // Proportional interpolation: the target is time-based; the residual
      // (target - actual cursor) is what gets corrected, so acceleration
      // displacement is compensated instead of accumulating.
      const progress = Math.min(1, (now() - startAt) / durationMs);
      const targetX = options.fromX + Math.round(totalDx * progress);
      const targetY = options.fromY + Math.round(totalDy * progress);
      if (!withinPlacementTolerance(cursor.x, cursor.y, targetX, targetY)) {
        const deltaX = correctionDelta(targetX - cursor.x, scaleEstimateX);
        const deltaY = correctionDelta(targetY - cursor.y, scaleEstimateY);
        if (!backend.mouseMoveRel(deltaX, deltaY)) {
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
        lastSentX = deltaX;
        lastSentY = deltaY;
        movesSent += 1;
      } else {
        lastSentX = 0;
        lastSentY = 0;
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
    // Bounded settle tail: the interpolated target reaches (toX,toY) exactly
    // at the deadline, but the final corrections may still be in flight.
    // While the button is STILL held, settle the cursor onto the final
    // target so the placement is exact when the game samples it. The tail
    // keeps learning the acceleration scale from its own moves (a stale
    // estimate under-corrects small moves and converges too slowly).
    // Bounded: at most SETTLE_MAX_ATTEMPTS polls; a stable focus loss,
    // cancellation or a missed settle move ends the tail immediately
    // (U2/U4 still release).
    let tailSentX = lastSentX;
    let tailSentY = lastSentY;
    let tailCursor = lastCursor;
    for (let attempt = 0; attempt < SETTLE_MAX_ATTEMPTS; attempt++) {
      // U2: never settle movement toward a window that is no longer ours.
      if (backend.foregroundHwnd() !== hwnd) {
        break;
      }
      try {
        await sleep(pollMs, options.signal);
      } catch {
        break;
      }
      if (options.signal?.aborted) {
        break;
      }
      const cursor = backend.cursorPosition();
      if (tailCursor !== undefined) {
        scaleEstimateX = clampScaleEstimate(tailSentX, cursor.x - tailCursor.x, scaleEstimateX);
        scaleEstimateY = clampScaleEstimate(tailSentY, cursor.y - tailCursor.y, scaleEstimateY);
      }
      tailCursor = cursor;
      if (withinPlacementTolerance(cursor.x, cursor.y, options.toX, options.toY)) {
        tailSentX = 0;
        tailSentY = 0;
        break;
      }
      const deltaX = correctionDelta(options.toX - cursor.x, scaleEstimateX);
      const deltaY = correctionDelta(options.toY - cursor.y, scaleEstimateY);
      if (!backend.mouseMoveRel(deltaX, deltaY)) {
        // Best-effort refinement: a missed settle move does not fail the
        // completed hold; the button is released by the finally below.
        break;
      }
      tailSentX = deltaX;
      tailSentY = deltaY;
      movesSent += 1;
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
    receiptMovement: dragReceiptMovement(options.fromX, options.fromY, options.toX, options.toY),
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
