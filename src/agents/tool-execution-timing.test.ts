import { describe, expect, it } from "vitest";
import { projectAgentHistoryActivity } from "../infra/agent-activity-events.js";
import { capToolResultForPersistence } from "./session-tool-result-guard.payload.js";
import {
  mergeToolTimingDetails,
  observeToolExecutionEnd,
  observeToolExecutionStart,
  resetToolExecutionClocksForTests,
  settleToolExecutionIfStarted,
} from "./tool-execution-timing.js";

function clock(startWall: number, startMono: bigint) {
  let wall = startWall;
  let mono = startMono;
  return {
    now: () => wall,
    monotonic: () => mono,
    advance(wallMs: number, monoMs: number) {
      wall += wallMs;
      mono += BigInt(monoMs) * 1_000_000n;
    },
  };
}

describe("tool execution timing", () => {
  it("keeps the first start and measures duration with the monotonic clock", () => {
    resetToolExecutionClocksForTests();
    const source = clock(1_000, 0n);
    expect(observeToolExecutionStart("run:call", source)).toBe(1_000);
    source.advance(5_000, 1200);
    expect(observeToolExecutionStart("run:call", source)).toBe(1_000);
    const timing = observeToolExecutionEnd("run:call", source);
    expect(timing).toEqual({ startedAt: 1_000, endedAt: 6_000, durationMs: 1_200 });
    source.advance(9_000, 50);
    expect(observeToolExecutionEnd("run:call", source)).toEqual(timing);
  });

  it("does not invent a start or a duration when the call was never observed", () => {
    resetToolExecutionClocksForTests();
    const source = clock(4_000, 10n);
    expect(settleToolExecutionIfStarted("missing", source)).toBeUndefined();
    expect(observeToolExecutionEnd("missing", source)).toEqual({ endedAt: 4_000 });
  });

  it("tracks parallel calls independently", () => {
    resetToolExecutionClocksForTests();
    const source = clock(100, 0n);
    observeToolExecutionStart("run:a", source);
    source.advance(10, 10);
    observeToolExecutionStart("run:b", source);
    source.advance(0, 30);
    expect(observeToolExecutionEnd("run:a", source).durationMs).toBe(40);
    expect(observeToolExecutionEnd("run:b", source).durationMs).toBe(30);
  });

  it("does not replace an existing result with a later timing record", () => {
    const result = { details: { status: "failed", openclawToolTiming: { startedAt: 1 } } };
    mergeToolTimingDetails(result, { startedAt: 2, endedAt: 3, durationMs: 4 });
    expect(result.details.openclawToolTiming).toEqual({ startedAt: 1 });
  });

  it("keeps a successful tool result when details are immutable", () => {
    const details = Object.freeze({
      status: "accepted",
      childSessionKey: "agent:developer:subagent:1",
    });
    const result = { details };
    const timing = { startedAt: 10, endedAt: 30, durationMs: 20 };
    expect(() => mergeToolTimingDetails(result, timing)).not.toThrow();
    expect(result.details).toEqual({ ...details, openclawToolTiming: timing });
    expect(details).not.toHaveProperty("openclawToolTiming");
    const frozen = Object.freeze({ details });
    expect(() => mergeToolTimingDetails(frozen, timing)).not.toThrow();
    expect(frozen.details).toBe(details);
    const noDetails = Object.freeze({ content: [] });
    expect(() => mergeToolTimingDetails(noDetails, timing)).not.toThrow();
  });
  it("keeps a completed interval in truncated details and on history activity", () => {
    const persisted = capToolResultForPersistence(
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "exec",
        isError: false,
        content: [{ type: "text", text: "ok" }],
        details: {
          openclawToolTiming: {
            startedAt: 10,
            endedAt: 40,
            durationMs: 30,
            runId: "run-1",
            toolCallId: "call-1",
          },
          blob: "x".repeat(20_000),
        },
        timestamp: 1,
      },
      1_000,
    );
    expect(persisted).toMatchObject({
      details: {
        persistedDetailsTruncated: true,
        openclawToolTiming: {
          startedAt: 10,
          endedAt: 40,
          durationMs: 30,
          runId: "run-1",
          toolCallId: "call-1",
        },
      },
    });
    const timed = projectAgentHistoryActivity([{ messageId: "timed", message: persisted }]);
    expect(timed[0]?.items[0]).toMatchObject({ startedAt: 10, endedAt: 40 });
    expect(timed[0]?.items[0]).not.toHaveProperty("durationMs");
    const old = projectAgentHistoryActivity([
      {
        messageId: "old",
        message: {
          role: "toolResult",
          toolCallId: "call-old",
          toolName: "read",
          content: [{ type: "text", text: "ok" }],
        },
      },
    ]);
    expect(old[0]?.items[0]?.startedAt).toBeUndefined();
    expect(old[0]?.items[0]?.endedAt).toBeUndefined();
  });
});
