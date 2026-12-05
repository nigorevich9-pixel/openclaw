import { afterEach, describe, expect, it, vi } from "vitest";
import { createStartupProgress, formatStartupEta } from "./startup-progress.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("Gateway startup progress", () => {
  it("uses only observed successful starts for a historical estimate", () => {
    expect(formatStartupEta([10_000, 12_000], 2_000)).toContain("unknown");
    expect(formatStartupEta([10_000, 12_000, 14_000], 2_000)).toBe(
      "historical ETA ~8.0s-12.0s",
    );
    expect(formatStartupEta([10_000, 12_000, 14_000], 15_000)).toContain("slower");
  });

  it("reports the most recent active phase and stops after readiness", () => {
    vi.useFakeTimers();
    let now = 0;
    const write = vi.fn();
    const save = vi.fn();
    const progress = createStartupProgress({ now: () => now, write, save, samples: [] });
    const parent = progress.begin("cli.server-import");
    now = 1_000;
    const child = progress.begin("plugins.bootstrap");
    now = 2_000;
    vi.advanceTimersByTime(2_000);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("plugins.bootstrap"));
    child(true);
    now = 4_000;
    vi.advanceTimersByTime(2_000);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("cli.server-import"));
    parent(true);
    progress.finish();
    expect(save).toHaveBeenCalledExactlyOnceWith(4_000);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("Gateway ready"));
    write.mockClear();
    vi.advanceTimersByTime(10_000);
    progress.begin("after-ready")(true);
    progress.finish();
    expect(write).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a long phase from a failure and does not learn from failure", () => {
    vi.useFakeTimers();
    let now = 0;
    const write = vi.fn();
    const save = vi.fn();
    const progress = createStartupProgress({ now: () => now, write, save, samples: [] });
    const finish = progress.begin("config.auth");
    now = 31_000;
    vi.advanceTimersByTime(2_000);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("not proof of a hang"));
    finish(false);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("failed after 31.0s"));
    write.mockClear();
    vi.advanceTimersByTime(10_000);
    expect(write).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
});
