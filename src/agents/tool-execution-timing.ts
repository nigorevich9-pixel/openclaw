export type ToolExecutionTiming = {
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
};

type OpenClock = {
  startedAt: number;
  monotonicNs: bigint;
};

type ClockSource = {
  now: () => number;
  monotonic: () => bigint;
};

const defaultSource: ClockSource = {
  now: () => Date.now(),
  monotonic: () => process.hrtime.bigint(),
};

const openClocks = new Map<string, OpenClock>();
const settledClocks = new Map<string, ToolExecutionTiming>();
const MAX_SETTLED_CLOCKS = 2_000;

function rememberSettled(key: string, timing: ToolExecutionTiming): ToolExecutionTiming {
  settledClocks.set(key, timing);
  while (settledClocks.size > MAX_SETTLED_CLOCKS) {
    const oldest = settledClocks.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    settledClocks.delete(oldest);
  }
  return timing;
}

function durationFrom(startNs: bigint, endNs: bigint): Pick<ToolExecutionTiming, "durationMs"> {
  const durationMs = Number((endNs - startNs) / 1_000_000n);
  return durationMs >= 0 && Number.isSafeInteger(durationMs) ? { durationMs } : {};
}

/** First start wins. A repeated start does not move the server clock. */
export function observeToolExecutionStart(
  key: string,
  source: ClockSource = defaultSource,
): number {
  const settled = settledClocks.get(key);
  if (settled?.startedAt !== undefined) {
    return settled.startedAt;
  }
  const existing = openClocks.get(key);
  if (existing) {
    return existing.startedAt;
  }
  const startedAt = source.now();
  openClocks.set(key, { startedAt, monotonicNs: source.monotonic() });
  return startedAt;
}

/**
 * End without a recorded start returns only `endedAt`.
 * Duration uses the monotonic clock, not the wall-clock delta.
 * A repeated end returns the first settlement.
 */
export function observeToolExecutionEnd(
  key: string,
  source: ClockSource = defaultSource,
): ToolExecutionTiming {
  const settled = settledClocks.get(key);
  if (settled) {
    return settled;
  }
  const endedAt = source.now();
  const start = openClocks.get(key);
  openClocks.delete(key);
  if (!start) {
    return rememberSettled(key, { endedAt });
  }
  return rememberSettled(key, {
    startedAt: start.startedAt,
    endedAt,
    ...durationFrom(start.monotonicNs, source.monotonic()),
  });
}

/** Reads a finished interval, or finishes one that is still open. Does not invent an end. */
export function settleToolExecutionIfStarted(
  key: string,
  source: ClockSource = defaultSource,
): ToolExecutionTiming | undefined {
  if (!settledClocks.has(key) && !openClocks.has(key)) {
    return undefined;
  }
  return observeToolExecutionEnd(key, source);
}

export function resetToolExecutionClocksForTests(): void {
  openClocks.clear();
  settledClocks.clear();
}

export function compactionTimingKey(runId: string, itemId?: string): string {
  return `compact:${runId}:${itemId ?? ""}`;
}

export function toolTimingRecord(
  timing: ToolExecutionTiming,
  identity: {
    runId?: string;
    toolCallId?: string;
    sessionKey?: string;
    agentId?: string;
    itemId?: string;
  },
): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  if (timing.startedAt !== undefined) {
    record.startedAt = timing.startedAt;
  }
  if (timing.endedAt !== undefined) {
    record.endedAt = timing.endedAt;
  }
  if (timing.durationMs !== undefined) {
    record.durationMs = timing.durationMs;
  }
  if (identity.runId) {
    record.runId = identity.runId;
  }
  if (identity.toolCallId) {
    record.toolCallId = identity.toolCallId;
  }
  if (identity.sessionKey) {
    record.sessionKey = identity.sessionKey;
  }
  if (identity.agentId) {
    record.agentId = identity.agentId;
  }
  if (identity.itemId) {
    record.itemId = identity.itemId;
  }
  return record;
}

/** Attaches timing beside existing tool details. Leaves an unknown result untouched. */
export function mergeToolTimingDetails(result: unknown, timing: Record<string, unknown>): void {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return;
  }
  const record = result as { details?: unknown };
  const current = record.details;
  if (current && typeof current === "object" && !Array.isArray(current)) {
    const details = current as Record<string, unknown>;
    if (details.openclawToolTiming !== undefined) {
      return;
    }
    if (!Reflect.set(details, "openclawToolTiming", timing)) {
      // Some tool results deliberately freeze their semantic details. Attach
      // telemetry to the enclosing result when writable; never fail a tool.
      Reflect.set(record, "details", { ...details, openclawToolTiming: timing });
    }
    return;
  }
  if (current === undefined || current === null) {
    Reflect.set(record, "details", { openclawToolTiming: timing });
  }
}
