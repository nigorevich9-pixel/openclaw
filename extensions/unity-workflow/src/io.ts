import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { emptyState, type AdvanceFacts, type WorkflowState } from "./logic.js";

const INDEX_PATH = path.join(
  process.env.USERPROFILE ?? process.env.HOME ?? ".",
  ".openclaw",
  "unity-workflow-index.json",
);

export type CommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export async function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  cwd?: string,
): Promise<CommandResult> {
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      // A launched GUI child may inherit the CLI pipes; do not wait for its exit.
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        code: 124,
        stdout,
        stderr: `${stderr}\nTimed out after ${timeoutMs}ms; inspect PID/editor/log before retrying.`,
      });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

export function workflowDir(projectPath: string): string {
  return path.join(path.dirname(projectPath), ".unity-workflows", path.basename(projectPath));
}

export function statePath(projectPath: string): string {
  return path.join(workflowDir(projectPath), "unity-workflow.json");
}

const TRANSIENT_FS_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
let stateSaveSequence = 0;

function fsErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : "";
  }
  return "";
}

function isTransientFsError(error: unknown): boolean {
  return TRANSIENT_FS_ERROR_CODES.has(fsErrorCode(error));
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function stateReadFailure(error: unknown, file: string): Error {
  const code = fsErrorCode(error) || "UNKNOWN";
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`unity-workflow state read failed [${code}] at ${file}: ${detail}`);
}

async function readStateFileWithRetry(file: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error)) {
        throw error;
      }
      await sleepMs(25 * (attempt + 1));
    }
  }
  throw lastError;
}

export async function loadState(projectPath: string): Promise<WorkflowState> {
  const primary = statePath(projectPath);
  let raw: string;
  try {
    raw = await readStateFileWithRetry(primary);
  } catch (error) {
    if (fsErrorCode(error) !== "ENOENT") {
      // Read failed (not missing): never collapse into a silent emptyState (BL-026).
      throw stateReadFailure(error, primary);
    }
    // File missing: existing products retain their last accepted state at the
    // legacy location until the next normal write; never modify old receipts.
    const legacy = path.join(projectPath, ".openclaw", "unity-workflow.json");
    try {
      raw = await readFile(legacy, "utf8");
    } catch (legacyError) {
      if (fsErrorCode(legacyError) === "ENOENT") {
        return emptyState(projectPath);
      }
      throw stateReadFailure(legacyError, legacy);
    }
  }
  let parsed: WorkflowState;
  try {
    parsed = JSON.parse(raw) as WorkflowState;
  } catch (error) {
    throw stateReadFailure(error, primary);
  }
  if (parsed?.version !== 1 || parsed.projectPath !== projectPath) {
    return emptyState(projectPath);
  }
  return parsed;
}

export async function saveState(state: WorkflowState): Promise<void> {
  const file = statePath(state.projectPath);
  await mkdir(path.dirname(file), { recursive: true });
  // Unique per call: concurrent handlers in one process used to share the
  // `<pid>.tmp` name and collided on rename (EPERM/ENOENT; ticket BL-026).
  stateSaveSequence = (stateSaveSequence + 1) % 1_000_000;
  const temp = `${file}.${process.pid}.${Date.now()}.${stateSaveSequence}.tmp`;
  const body = JSON.stringify(state, null, 2);
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await writeFile(temp, body, "utf8");
      await rename(temp, file);
      return;
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error)) {
        break;
      }
      await sleepMs(20 * (attempt + 1));
    }
  }
  await unlink(temp).catch(() => undefined);
  throw lastError;
}

export async function rememberSessionProject(
  sessionKey: string,
  projectPath: string,
): Promise<void> {
  const index = await readIndex();
  index[sessionKey] = projectPath;
  await mkdir(path.dirname(INDEX_PATH), { recursive: true });
  await writeFile(INDEX_PATH, JSON.stringify(index, null, 2), "utf8");
}

export async function bindSession(
  sessionKey: string,
  projectPath: string,
  role: "manager" | "developer" | "qa",
): Promise<void> {
  await rememberSessionProject(sessionKey, projectPath);
  const state = await loadState(projectPath);
  if (role === "manager") {
    state.managerSessionKey = sessionKey;
  } else if (role === "developer") {
    state.developerSessionKey = sessionKey;
  } else {
    state.qaSessionKey = sessionKey;
  }
  await saveState(state);
}

export async function projectForSession(
  sessionKey: string | undefined,
): Promise<string | undefined> {
  if (!sessionKey) {
    return undefined;
  }
  const index = await readIndex();
  return index[sessionKey];
}

export async function readIndex(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(INDEX_PATH, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

export async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function fileMtime(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

export async function sha256File(file: string): Promise<string | undefined> {
  try {
    const data = await readFile(file);
    return createHash("sha256").update(data).digest("hex");
  } catch {
    return undefined;
  }
}

export function resolveInside(
  projectPath: string,
  requested: string | undefined,
): string | undefined {
  if (!requested) {
    return undefined;
  }
  const resolved = path.resolve(projectPath, requested);
  const root = path.resolve(projectPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return undefined;
  }
  return resolved;
}

export async function readEditorVersion(projectPath: string): Promise<string | undefined> {
  try {
    const text = await readFile(
      path.join(projectPath, "ProjectSettings", "ProjectVersion.txt"),
      "utf8",
    );
    return text.match(/m_EditorVersion:\s*(\S+)/)?.[1];
  } catch {
    return undefined;
  }
}

export async function gitOk(projectPath: string): Promise<boolean> {
  const result = await runCommand(
    "git",
    ["-C", projectPath, "rev-parse", "--is-inside-work-tree"],
    15_000,
  );
  return result.code === 0 && result.stdout.includes("true");
}

export async function gitHead(projectPath: string): Promise<string | undefined> {
  const result = await runCommand("git", ["-C", projectPath, "rev-parse", "HEAD"], 15_000);
  const sha = result.stdout.trim();
  return result.code === 0 && sha ? sha : undefined;
}

export async function gitDirty(projectPath: string): Promise<boolean> {
  const result = await runCommand(
    "git",
    ["-C", projectPath, "status", "--porcelain", "--", "Assets", "Packages", "ProjectSettings"],
    15_000,
  );
  return result.code !== 0 || result.stdout.trim().length > 0;
}

// QA only. Keep the index, build registration and editor self-test strict.
async function onlyEditorCleanup(root: string, head: string): Promise<boolean> {
  const player = "ProjectSettings/ProjectSettings.asset";
  const learn = "ProjectSettings/Packages/com.unity.learn.iet-framework/Settings.json";
  const git = (...args: string[]) => runCommand("git", ["-C", root, ...args], 15_000);
  const status = await git(
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    "Assets",
    "Packages",
    "ProjectSettings",
  );
  const changes = status.stdout.trimEnd().split(/\r?\n/);
  if (
    status.code !== 0 ||
    !changes.every((line) => line === " M " + player || line === " M " + learn)
  ) {
    return false;
  }
  const committed = async (file: string) => {
    const result = await git("show", head + ":" + file);
    if (result.code !== 0) {
      throw new Error("Missing committed Unity settings");
    }
    return result.stdout.replaceAll("\r\n", "\n");
  };
  try {
    for (const change of changes) {
      const file = change.slice(3);
      const original = await committed(file);
      const current = (await readFile(path.join(root, file), "utf8")).replaceAll("\r\n", "\n");
      if (file === player) {
        // The Input System build provider removes its temporary preload after building.
        const editor = await committed("ProjectSettings/EditorBuildSettings.asset");
        const action =
          /^ {4}com\.unity\.input\.settings\.actions: (\{fileID: -?\d+, guid: [a-f0-9]{32}, type: 3\})$/m.exec(
            editor,
          )?.[1];
        if (!action) {
          return false;
        }
        const expected = original.replace(
          /^ {2}preloadedAssets:\n {2}- [^\n]+$(?!\n {2}-)/m,
          (line) => (line === "  preloadedAssets:\n  - " + action ? "  preloadedAssets: []" : line),
        );
        if (original === expected || expected !== current) {
          return false;
        }
      } else {
        const entries = ["IET.DataMigrationV6", "IET.DisplayWelcomeDialogOnStartup"].map((key) => ({
          type: "System.Boolean, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
          key,
          value: '{"m_Value":true}',
        }));
        const dictionary = (values: typeof entries) =>
          JSON.stringify({ m_Dictionary: { m_DictionaryValues: values } });
        if (
          JSON.stringify(JSON.parse(original)) !== dictionary([]) ||
          JSON.stringify(JSON.parse(current)) !== dictionary(entries)
        ) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function sameUnitySource(
  projectPath: string,
  before: string,
  after: string,
): Promise<boolean> {
  const result = await runCommand(
    "git",
    [
      "-C",
      projectPath,
      "diff",
      "--quiet",
      before,
      after,
      "--",
      "Assets",
      "Packages",
      "ProjectSettings",
    ],
    15_000,
  );
  return result.code === 0;
}

export async function commitTimeMs(projectPath: string): Promise<number | undefined> {
  const result = await runCommand(
    "git",
    ["-C", projectPath, "log", "-1", "--format=%ct", "--", "Assets", "Packages", "ProjectSettings"],
    15_000,
  );
  const seconds = Number(result.stdout.trim());
  return result.code === 0 && result.stdout.trim() && Number.isFinite(seconds)
    ? seconds * 1000
    : undefined;
}

export async function findOnClickInvoke(projectPath: string): Promise<boolean> {
  const root = path.join(projectPath, "Assets", "Tests");
  const files = await walk(root, ".cs");
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (text.includes("onClick.Invoke")) {
      return true;
    }
  }
  return false;
}

async function walk(dir: string, extension: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full, extension)));
    } else if (entry.name.endsWith(extension)) {
      files.push(full);
    }
  }
  return files;
}

export function dataDirForExe(exePath: string): string {
  const parsed = path.parse(exePath);
  return path.join(parsed.dir, `${parsed.name}_Data`);
}

export async function collectFacts(input: {
  projectPath: string;
  expectedEditorVersion: string;
  scenePath?: string;
  scriptPath?: string;
  screenshotPath?: string;
  beforeScreenshot?: string;
  afterScreenshot?: string;
  exePath?: string;
  buildResult?: string;
  buildId?: string;
  buildCommit?: string;
  compileErrors?: string[];
  compilationFailed?: boolean;
  testsPassed?: number;
  testsFailed?: number;
}): Promise<AdvanceFacts> {
  const scene = resolveInside(input.projectPath, input.scenePath);
  const script = resolveInside(input.projectPath, input.scriptPath);
  const screenshot = resolveInside(input.projectPath, input.screenshotPath);
  const before = resolveInside(input.projectPath, input.beforeScreenshot);
  const after = resolveInside(input.projectPath, input.afterScreenshot);
  const exe = input.exePath;
  const [
    sceneExists,
    scriptExists,
    screenshotExists,
    beforeExists,
    afterExists,
    exeExists,
    editorVersion,
    repository,
    head,
    dirty,
    commitMs,
    sceneMtime,
    shotMtime,
    beforeHash,
    afterHash,
    exeStat,
    exeHash,
  ] = await Promise.all([
    scene ? fileExists(scene) : Promise.resolve(false),
    script ? fileExists(script) : Promise.resolve(false),
    screenshot ? fileExists(screenshot) : Promise.resolve(false),
    before ? fileExists(before) : Promise.resolve(false),
    after ? fileExists(after) : Promise.resolve(false),
    exe ? fileExists(exe) : Promise.resolve(false),
    readEditorVersion(input.projectPath),
    gitOk(input.projectPath),
    gitHead(input.projectPath),
    gitDirty(input.projectPath),
    commitTimeMs(input.projectPath),
    scene ? fileMtime(scene) : Promise.resolve(undefined),
    screenshot ? fileMtime(screenshot) : Promise.resolve(undefined),
    before ? sha256File(before) : Promise.resolve(undefined),
    after ? sha256File(after) : Promise.resolve(undefined),
    exe ? stat(exe).catch(() => undefined) : Promise.resolve(undefined),
    exe ? sha256File(exe) : Promise.resolve(undefined),
  ]);
  const dataExists = exe ? await fileExists(dataDirForExe(exe)) : false;
  const beforeMtime = before ? await fileMtime(before) : undefined;
  const afterMtime = after ? await fileMtime(after) : undefined;
  const exeMtime = exeStat?.mtimeMs;
  const sourceMatchesBuildCommit =
    input.buildCommit && head
      ? head === input.buildCommit ||
        (await sameUnitySource(input.projectPath, input.buildCommit, head))
      : undefined;
  return {
    projectExists: await fileExists(input.projectPath),
    editorVersion,
    expectedEditorVersion: input.expectedEditorVersion,
    gitOk: repository,
    sceneExists,
    scriptExists,
    compilationFailed: input.compilationFailed === true,
    compileErrors: input.compileErrors ?? [],
    testsPassed: input.testsPassed ?? 0,
    testsFailed: input.testsFailed ?? 0,
    screenshotExists,
    screenshotNewerThanScene:
      screenshotExists &&
      sceneMtime !== undefined &&
      shotMtime !== undefined &&
      shotMtime >= sceneMtime,
    screenshotNewerThanHead:
      shotMtime !== undefined && commitMs !== undefined && shotMtime >= commitMs,
    playModeInvokesOnClick: await findOnClickInvoke(input.projectPath),
    headSha: head,
    sourceMatchesBuildCommit,
    worktreeDirty: dirty,
    editorCleanupOnly:
      dirty &&
      head !== undefined &&
      head === input.buildCommit &&
      (await onlyEditorCleanup(input.projectPath, head)),
    exeExists,
    dataExists,
    exeSize: exeStat?.size ?? 0,
    exeNewerThanCommit: exeMtime !== undefined && commitMs !== undefined && exeMtime >= commitMs,
    exeSha256: exeHash,
    buildResult: input.buildResult,
    buildId: input.buildId,
    beforeExists,
    afterExists,
    screenshotsDiffer: Boolean(beforeHash && afterHash && beforeHash !== afterHash),
    editorScreenshotsFresh: Boolean(
      commitMs !== undefined &&
      beforeMtime !== undefined &&
      afterMtime !== undefined &&
      beforeMtime >= commitMs &&
      afterMtime >= commitMs,
    ),
    screenshotsNewerThanExe:
      exeMtime !== undefined &&
      beforeMtime !== undefined &&
      beforeMtime >= exeMtime &&
      (afterMtime === undefined || afterMtime >= exeMtime),
  };
}

export function roleForAgent(
  agentId: string | undefined,
): "manager" | "developer" | "qa" | undefined {
  if (agentId === "main") {
    return "manager";
  }
  if (agentId === "developer" || agentId === "qa") {
    return agentId;
  }
  return undefined;
}
