import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveInside } from "./io.js";
import { unity } from "./support.js";

// Keep the checked scene and the scene list used by Pipeline's unprofiled Windows build together.
export async function startupSceneError(
  projectPath: string,
  requested: string | undefined,
  checkActive: boolean,
) {
  const scene = resolveInside(projectPath, requested);
  const asset = scene && path.relative(projectPath, scene).split(path.sep).join("/");
  if (!scene || !asset?.startsWith("Assets/") || !asset.endsWith(".unity")) {
    return "Provide the saved startup scenePath under Assets.";
  }
  const serialized = await readFile(scene).catch(() => undefined);
  if (!serialized?.length) {
    return `Missing saved scene: ${asset}`;
  }
  // Give an actionable error even if the Editor is down. Unity's preview loader below also handles binary scenes.
  if (
    serialized.subarray(0, 5).toString() === "%YAML" &&
    /^SceneRoots:\r?\n(?: {2}m_ObjectHideFlags:[^\r\n]*\r?\n)? {2}m_Roots: *\[\][ \t]*\r?$/m.test(
      serialized.toString(),
    )
  ) {
    return `Saved scene ${asset} has no roots. Finish the generator, save, reopen and inspect it.`;
  }
  const dir = path.join(projectPath, ".openclaw", "eval");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `verify-startup-${checkActive ? "editor" : "build"}.cs`);
  const code = `using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine.SceneManagement;
var expected = ${JSON.stringify(asset)};
string first = null;
foreach (var entry in EditorBuildSettings.scenes) { if (entry.enabled) { first = entry.path; break; } }
if (first != expected) throw new System.Exception("Startup scene is " + (first ?? "<none>") + "; expected " + expected);
${checkActive ? 'var active = SceneManager.GetActiveScene(); if (active.path != expected || active.isDirty) throw new System.Exception("Reopen the saved startup scene and capture its Game View.");' : ""}
var saved = EditorSceneManager.OpenPreviewScene(expected);
try { if (saved.rootCount == 0) throw new System.Exception("Saved startup scene has no roots: " + expected); }
finally { EditorSceneManager.ClosePreviewScene(saved); }
return "UNITY_STARTUP_VERIFIED";`;
  await writeFile(file, code, "utf8");
  const result = await unity(
    projectPath,
    ["script", "eval", "--file", path.relative(projectPath, file)],
    30000,
  );
  if (result.code !== 0 || !result.stdout.includes("UNITY_STARTUP_VERIFIED")) {
    return `Startup scene check failed for ${asset}. ${(result.stderr || result.stdout).trim().slice(0, 1400)}`;
  }
  return undefined;
}
