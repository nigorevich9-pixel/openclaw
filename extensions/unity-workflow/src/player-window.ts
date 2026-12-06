import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { GameWindowSubject } from "openclaw/plugin-sdk/computer-use";

type PlayerManifest = {
  exePath?: unknown;
  sha256?: unknown;
  pid?: unknown;
  windowHandle?: unknown;
};

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => path.resolve(value).replaceAll("/", "\\").toLowerCase();
  return normalize(left) === normalize(right);
}

function windowIdFromHandle(handle: unknown): number | undefined {
  if (typeof handle !== "string" || !/^0x[0-9a-f]+$/i.test(handle)) {
    return undefined;
  }
  const id = Number(BigInt(handle));
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function subjectFromManifest(
  projectPath: string,
  exePath: string,
  exeSha256: string,
  manifest: PlayerManifest,
): GameWindowSubject | undefined {
  const windowId = windowIdFromHandle(manifest.windowHandle);
  if (
    typeof manifest.exePath !== "string" ||
    !samePath(manifest.exePath, exePath) ||
    typeof manifest.sha256 !== "string" ||
    manifest.sha256.toLowerCase() !== exeSha256.toLowerCase() ||
    typeof manifest.pid !== "number" ||
    !Number.isSafeInteger(manifest.pid) ||
    manifest.pid <= 0 ||
    windowId === undefined
  ) {
    return undefined;
  }
  return {
    projectPath,
    exePath,
    exeSha256: exeSha256.toLowerCase(),
    pid: manifest.pid,
    windowId,
  };
}

async function manifestPaths(qaDir: string): Promise<string[]> {
  const entries = await readdir(qaDir, { withFileTypes: true }).catch(() => []);
  const paths: string[] = [];
  for (const entry of entries) {
    const full = path.join(qaDir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === "manifest.json") {
      paths.push(full);
    } else if (entry.isDirectory()) {
      paths.push(path.join(full, "manifest.json"));
    }
  }
  return paths;
}

/**
 * Newest launcher manifest under Logs/QA whose executable path, hash, process, and window
 * match the build the workflow registered. A missing or mismatched receipt publishes nothing.
 */
export async function findRegisteredPlayerWindow(
  projectPath: string,
  exePath: string,
  exeSha256: string,
): Promise<GameWindowSubject | undefined> {
  const files = await manifestPaths(path.join(projectPath, "Logs", "QA"));
  const ranked = await Promise.all(
    files.map(async (file) => {
      const mtime = (await stat(file).catch(() => undefined))?.mtimeMs;
      return { file, mtime };
    }),
  );
  ranked.sort((left, right) => (right.mtime ?? 0) - (left.mtime ?? 0));
  for (const { file, mtime } of ranked) {
    if (mtime === undefined) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
      const subject =
        parsed && typeof parsed === "object"
          ? subjectFromManifest(projectPath, exePath, exeSha256, parsed as PlayerManifest)
          : undefined;
      if (subject) {
        return subject;
      }
    } catch {
      // A torn or foreign manifest cannot authorize a window.
    }
  }
  return undefined;
}
