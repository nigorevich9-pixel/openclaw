// Human-readable foreground Gateway startup progress; never writes to stdout.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";

const HEARTBEAT_MS = 2_000;
const LONG_PHASE_MS = 30_000;
const MAX_SAMPLES = 8;
const noop = () => {};

type ProgressOptions = {
  now: () => number;
  write: (line: string) => void;
  samples: readonly number[];
  save: (durationMs: number) => void;
};

function seconds(ms: number): string {
  return (ms / 1_000).toFixed(1) + "s";
}

function validSamples(samples: readonly unknown[]): number[] {
  return samples
    .filter((sample): sample is number =>
      typeof sample === "number" && Number.isFinite(sample) && sample > 0,
    )
    .slice(-MAX_SAMPLES);
}

export function formatStartupEta(samples: readonly number[], elapsed: number): string {
  const sorted = validSamples(samples).toSorted((a, b) => a - b);
  if (sorted.length < 3) {
    return "ETA unknown (need 3 successful starts)";
  }
  const low = sorted[Math.floor((sorted.length - 1) / 4)] ?? 0;
  const high = sorted[Math.ceil(((sorted.length - 1) * 3) / 4)] ?? 0;
  if (elapsed >= high) {
    return "ETA unknown (slower than recent starts)";
  }
  return "historical ETA ~" + seconds(Math.max(0, low - elapsed)) +
    "-" + seconds(high - elapsed);
}

export function createStartupProgress(options: ProgressOptions) {
  const active = new Map<number, { name: string; startedAt: number }>();
  let sequence = 0;
  let completed = 0;
  let ready = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const write = (message: string) => {
    // Diagnostic output must never cause a startup failure.
    try {
      options.write("[startup] " + message + "\n");
    } catch {
      // The console may have been closed.
    }
  };
  const clearHeartbeat = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  };
  const render = () => {
    const current = Array.from(active.values()).at(-1);
    if (!current) {
      return;
    }
    const now = options.now();
    const elapsed = now - current.startedAt;
    write(
      current.name + " | stage " + seconds(elapsed) + " | total " + seconds(now) +
        " | " + completed + " measured phases completed | " +
        formatStartupEta(options.samples, now) +
        (elapsed >= LONG_PHASE_MS ? " | long phase; not proof of a hang" : ""),
    );
  };
  return {
    begin(name: string): (success: boolean) => void {
      if (ready) {
        return noop;
      }
      const id = ++sequence;
      const startedAt = options.now();
      active.set(id, { name, startedAt });
      if (!heartbeat) {
        render();
        heartbeat = setInterval(render, HEARTBEAT_MS);
        heartbeat.unref();
      }
      return (success) => {
        if (!active.delete(id)) {
          return;
        }
        const duration = options.now() - startedAt;
        if (success) {
          completed++;
        }
        if (!success || duration >= 1_000) {
          write(name + (success ? " completed in " : " failed after ") + seconds(duration));
        }
        if (active.size === 0) {
          clearHeartbeat();
        }
      };
    },
    finish() {
      if (ready) {
        return;
      }
      ready = true;
      active.clear();
      clearHeartbeat();
      const elapsed = options.now();
      write("Gateway ready | total " + seconds(elapsed) + " | ETA 0s");
      try {
        options.save(elapsed);
      } catch {
        // Startup estimates are best-effort, not a Gateway dependency.
      }
    },
  };
}

function historyPath(): string {
  const key = createHash("sha256")
    .update(JSON.stringify([
      process.cwd(), process.platform, process.arch, process.version,
      process.env.OPENCLAW_STATE_DIR ?? "", process.env.OPENCLAW_PROFILE ?? "",
      process.env.npm_package_version ?? "",
      ...["--dev", "--reset", "--force"].filter((flag) => process.argv.includes(flag)),
    ]))
    .digest("hex")
    .slice(0, 24);
  const root = process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(root, "openclaw", "startup-progress", key + ".json");
}

function readSamples(path: string): number[] {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data) ? validSamples(data) : [];
  } catch {
    return [];
  }
}

function saveSample(path: string, durationMs: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    const samples = validSamples([...readSamples(path), durationMs]);
    writeFileSync(temp, JSON.stringify(samples), { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // The atomic rename normally removed the temporary file already.
    }
  }
}

let foregroundProgress: ReturnType<typeof createStartupProgress> | undefined;

export function beginGatewayStartupProgress(name: string): (success: boolean) => void {
  if (
    !process.stderr.isTTY ||
    !isForegroundGatewayRunArgv(process.argv) ||
    process.argv.includes("--json") ||
    process.env.OPENCLAW_STARTUP_PROGRESS === "0"
  ) {
    return noop;
  }
  if (!foregroundProgress) {
    let path: string | undefined;
    try {
      path = historyPath();
    } catch {
      // Even if no cache directory can be determined, elapsed time is useful.
    }
    foregroundProgress = createStartupProgress({
      now: () => performance.now(),
      write: (line) => process.stderr.write(line),
      samples: path ? readSamples(path) : [],
      save: (duration) => {
        if (path) {
          saveSample(path, duration);
        }
      },
    });
  }
  return foregroundProgress.begin(name);
}

export function finishGatewayStartupProgress(): void {
  foregroundProgress?.finish();
}
