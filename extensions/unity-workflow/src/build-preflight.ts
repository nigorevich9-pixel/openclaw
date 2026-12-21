import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { projectVersionError } from "./editor-version.js";
import { fileExists, loadState, resolveInside, workflowDir } from "./io.js";
import { frameSize } from "./player-frame.js";
import { jsonResult, stringValue, underProjects, unity } from "./support.js";

/**
 * Single source of truth for Game View viewport resolution shared by the
 * build gate and the QA frame comparison (ticket cfe91466f5826291): the
 * recorded verified viewport, or the dimensions of the latest honest editor
 * frame PNG when no verified viewport was recorded.
 */
export async function resolveEditorViewport(
  projectPath: string,
  state: { editorViewport?: string; lastEditorFrame?: string },
): Promise<string | undefined> {
  return state.editorViewport ?? (await frameSize(projectPath, state.lastEditorFrame));
}

export function targetViewport(criteria: string): { width: number; height: number; mode: number } {
  // Only dimensions on an explicit target/resolution line, not a grid size or an example.
  const lines = criteria
    .split(/\r?\n/)
    .filter((line) =>
      /target|client dimensions|resolution|viewport|window size|\u0440\u0430\u0437\u0440\u0435\u0448\u0435\u043d\u0438\u0435|\u0440\u0430\u0437\u043c\u0435\u0440 \u043e\u043a\u043d\u0430/i.test(
        line,
      ),
    );
  const line = lines.find((item) => /\b\d{3,5}\s*[x\u00d7\u0445]\s*\d{3,5}\b/i.test(item));
  const match = line?.match(/\b(\d{3,5})\s*[x\u00d7\u0445]\s*(\d{3,5})\b/i);
  const width = match ? Number(match[1]) : 1280;
  const height = match ? Number(match[2]) : 720;
  // Unity FullScreenMode.Windowed=3; explicitly requested fullscreen uses FullScreenWindow=1.
  const mode =
    line &&
    /\bfullscreen\b|\u043f\u043e\u043b\u043d\u043e\u044d\u043a\u0440\u0430\u043d/i.test(line) &&
    !/windowed|\u043e\u043a\u043e\u043d\u043d/i.test(line)
      ? 1
      : 3;
  return { width, height, mode };
}

export function viewportProblem(criteria: string, actual?: string): string | undefined {
  const { width, height } = targetViewport(criteria);
  const expected = `${width}x${height}`;
  return actual !== expected
    ? `Target Game View is ${expected}; actual PNG is ${actual ?? "unknown"}. Capture the actual viewport at the target size (not the desktop or a resized screenshot).`
    : undefined;
}

export function playerSettingsMatch(
  text: string,
  target: ReturnType<typeof targetViewport>,
): boolean {
  const get = (key: string) =>
    Number(text.match(new RegExp(`^\\s+${key}:\\s*(\\d+)\\s*$`, "m"))?.[1]);
  return (
    get("defaultScreenWidth") === target.width &&
    get("defaultScreenHeight") === target.height &&
    get("fullscreenMode") === target.mode &&
    get("defaultIsNativeResolution") === 0
  );
}

export function prepareBuildTool(ctx: { agentId?: string; sessionKey?: string }) {
  return {
    name: "unity_prepare_build",
    label: "Prepare Unity player settings before commit",
    description:
      "Before final source commit and Game View capture, normalize and save the assigned player's resolution and window mode through Unity APIs. Optional scenePath selects an existing saved startup scene and preserves other build scenes. Does not build, commit, change the scene or copy an application.",
    parameters: Type.Object(
      { projectPath: Type.String(), scenePath: Type.Optional(Type.String()) },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const project = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(project)) {
        return jsonResult({ ok: false, reason: "Invalid projectPath" });
      }
      const state = await loadState(project);
      if (
        ctx.agentId !== "developer" ||
        !ctx.sessionKey ||
        state.developerSessionKey !== ctx.sessionKey
      ) {
        return jsonResult({
          ok: false,
          reason: "Only the assigned Developer can prepare build settings.",
        });
      }
      const version = await projectVersionError(project);
      if (version) {
        return jsonResult({ ok: false, reason: version });
      }
      const criteria = await readFile(
        path.join(workflowDir(project), "ACCEPTANCE_CRITERIA.md"),
        "utf8",
      ).catch(() => "");
      const target = targetViewport(criteria);
      const settingsFile = path.join(project, "ProjectSettings", "ProjectSettings.asset");
      const requestedScene = stringValue(params.scenePath);
      const scene = resolveInside(project, requestedScene);
      const asset = scene && path.relative(project, scene).split(path.sep).join("/");
      if (
        requestedScene &&
        (!scene ||
          !asset?.startsWith("Assets/") ||
          !asset.endsWith(".unity") ||
          !(await fileExists(scene)))
      ) {
        return jsonResult({
          ok: false,
          reason: "scenePath must identify a saved scene under Assets, not a new scene.",
        });
      }
      const startupCode = asset
        ? `var expected = ${JSON.stringify(asset)};
var scenes = new System.Collections.Generic.List<EditorBuildSettingsScene>();
scenes.Add(new EditorBuildSettingsScene(expected, true));
foreach (var entry in EditorBuildSettings.scenes) { if (entry.path != expected) scenes.Add(entry); }
EditorBuildSettings.scenes = scenes.ToArray();`
        : "";
      const dir = path.join(project, ".openclaw", "eval");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "prepare-build.cs");
      await writeFile(
        file,
        `using UnityEditor;
using UnityEngine;
PlayerSettings.defaultScreenWidth = ${target.width};
PlayerSettings.defaultScreenHeight = ${target.height};
PlayerSettings.defaultIsNativeResolution = false;
PlayerSettings.fullScreenMode = (FullScreenMode)${target.mode};
${startupCode}
AssetDatabase.SaveAssets();
EditorApplication.ExecuteMenuItem("File/Save Project");
return "UNITY_PLAYER_SETTINGS_PREPARED";`,
        "utf8",
      );
      const result = await unity(
        project,
        ["script", "eval", "--file", path.relative(project, file)],
        30_000,
      );
      const saved = await readFile(settingsFile, "utf8").catch(() => "");
      const buildSettings = asset
        ? await readFile(
            path.join(project, "ProjectSettings", "EditorBuildSettings.asset"),
            "utf8",
          ).catch(() => "")
        : "";
      const firstEnabled = buildSettings
        .match(/- enabled: 1\s*\r?\n\s*path: ([^\r\n]+)/)?.[1]
        ?.trim();
      const ok =
        result.code === 0 &&
        result.stdout.includes("UNITY_PLAYER_SETTINGS_PREPARED") &&
        playerSettingsMatch(saved, target) &&
        (!asset || firstEnabled === asset);
      return jsonResult({
        ok,
        target,
        startupScene: asset,
        reason: ok
          ? "Settings persisted. Commit intended source, reopen the saved startup scene and capture the target Game View after commit."
          : "Player settings or requested startup scene not verified on disk. Inspect the exact editor/compile output; do not edit raw YAML while the editor holds older settings.",
        output: (result.stdout + "\n" + result.stderr).slice(-1800),
      });
    },
  };
}
