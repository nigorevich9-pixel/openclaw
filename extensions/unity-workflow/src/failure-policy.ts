export type ObservedFailure = {
  toolName: string;
  code: string;
  file?: string;
  command?: string;
};

export function normalizeAssetPath(file: string): string {
  return file.replaceAll("\\", "/").replaceAll(/\/+/g, "/");
}

const ERROR_RULES: Array<{ code: string; re: RegExp }> = [
  { code: "EDITOR_NOT_READY", re: /EDITOR_NOT_READY|компилирует или перезагружает скрипты/i },
  { code: "PIPELINE_UNAVAILABLE", re: /Не найден экземпляр Pipeline|Pipeline instance not found/i },
  {
    code: "SCRIPT_TIMEOUT",
    re: /script eval.*did not complete within|script eval.*timed out|Timed out after \d+ms/i,
  },
  { code: "COMPILE_STATUS_UNAVAILABLE", re: /recompile status unavailable/i },
  {
    code: "INVALID_COMMAND_ARGS",
    re: /Invalid arguments for tool|unknown parameter|неизвестный параметр/i,
  },
  { code: "COMPUTER_DRIVER_UNAVAILABLE", re: /COMPUTER_DRIVER_UNAVAILABLE/i },
  { code: "PROJECT_ALREADY_EXISTS", re: /Project already exists/i },
  { code: "COMPUTER_STALE_OBSERVATION", re: /COMPUTER_STALE_OBSERVATION/ },
  { code: "INVALID_COMMAND_ARGS", re: /INVALID_COMMAND_ARGS/ },
  { code: "STATUS_BLOCKED_BY_DIALOG_SAFE_MODE", re: /Enter Safe Mode|SAFE_MODE/ },
  { code: "SAVE_SCENE_DIALOG", re: /Save Scene/i },
  { code: "BUILD_FAILED", re: /result:\s*Failed|"result"\s*:\s*"Failed"/ },
  { code: "BUILD_UNKNOWN", re: /result:\s*Unknown|"result"\s*:\s*"Unknown"|NoTarget/ },
];

export function observeFailure(
  toolName: string,
  text: string,
  command?: string,
): ObservedFailure | null {
  // Controller denials and echoed historical error codes are not new compiler failures.
  if (
    /Blocked .+ after \d+ identical failures|Repeated .+ is blocked|Manager recovery:/i.test(text)
  )
    return null;
  if (
    /"ok":false/.test(text) &&
    /"reason":"(?:Interactive score evidence requires|QA score evidence is required)/.test(text)
  ) {
    return { toolName, code: "QA_SCORE_EVIDENCE_REQUIRED", command };
  }
  if (
    !/error|failed|exception|invalid|safe mode|save scene|unknown|notarget|unavailable|already exists|did not complete|timed out|не найден|компилирует|неизвестный/i.test(
      text,
    )
  )
    return null;
  const compilerCode = text.match(/\berror\s+(CS\d{4})\b/i)?.[1]?.toUpperCase();
  const rule = ERROR_RULES.find((item) => item.re.test(text));
  if (!rule && !compilerCode) {
    return null;
  }
  const fileMatch = compilerCode ? text.match(/Assets[\\/][A-Za-z0-9_./\\-]+\.cs/) : undefined;
  return {
    toolName,
    code: compilerCode ?? rule!.code,
    file: fileMatch?.[0] ? normalizeAssetPath(fileMatch[0]) : undefined,
    command,
  };
}

export function immediateBlockReason(command: string): string | null {
  const normalized = command.toLowerCase();
  if (normalized.includes("script eval") && !normalized.includes("--file")) {
    return "Inline script eval is blocked. Use unity_execute_script so the C# is passed through a file.";
  }
  if (/(^|\s)-batchmode(\s|$)/i.test(command)) {
    return "The unity CLI does not accept -batchmode. Use Pipeline commands, not Unity.exe flags.";
  }
  if (/projects\s+create/i.test(command)) {
    return "Create a project only with unity_create_project. outputDir must be the parent directory, normally D:\\Projects.";
  }
  if (/\b(sendinput|mouse_event|keybd_event|setcursorpos|nircmd)\b/i.test(normalized)) {
    return "Desktop input is only available through the computer tool's game-window grant. Do not inject input from the shell.";
  }
  return null;
}

export function failureHint(code: string): string {
  const hints: Record<string, string> = {
    QA_SCORE_EVIDENCE_REQUIRED:
      "Use the same verified build. If stopped, relaunch via the QA launcher and repeat window preflight. Capture and inspect two fresh PNGs immediately before and after one click that adds 1. Submit both paths with the actual scoreBefore and scoreAfter. Report other clicks in interactionEvidence.",
    CS1503:
      "Check the exact method signature. For scenes: EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);",
    CS0117:
      "Read the exact compiler error. Use SceneManager.GetActiveScene(), not EditorBuildSettings.activeScene. NewSceneSetup.EmptyScene and NewSceneMode.Single are different enums; PlayerSettings.fullScreenMode is case-sensitive.",
    CS0029:
      "Match the declared field and component type, e.g. TMPro.TextMeshProUGUI label = obj.GetComponent<TMPro.TextMeshProUGUI>();",
    CS0246:
      "Check namespace and assembly; Scene requires using UnityEngine.SceneManagement; editor-only code belongs in Assets/Editor.",
    CS8805:
      'Top-level eval snippets belong outside Assets. Use unity_execute_script with code: "SetupRunner.Run();"; never save raw statements in Assets/Scripts.',
    CS8803:
      "Keep top-level eval snippets outside Assets; ordinary scripts need classes/methods, e.g. public class SetupRunner { public static void Run() {} }.",
    CS0103:
      "Check the actual identifier and namespace. For eval pass C# statements, not a Windows path: SetupRunner.Run();",
    EDITOR_NOT_READY:
      "Run unity pipeline editors; inspect fresh project Logs/Editor.log for error CS codes. Fix source before retrying; do not repeatedly sleep.",
    PIPELINE_UNAVAILABLE:
      "Run unity pipeline editors; open the assigned project in the interactive editor and check Packages/manifest.json for com.unity.pipeline. Verify editor readiness.",
    SCRIPT_TIMEOUT:
      "Inspect editor state and fresh logs; the previous eval may still be running. Do not queue more evals or merely increase timeout.",
    COMPILE_STATUS_UNAVAILABLE:
      'Run unity pipeline editors and unity command --project-path "D:/Projects/my-game" script recompile_status; inspect stderr and fresh Editor.log before building.',
    INVALID_COMMAND_ARGS:
      'Call tool_describe for the exact tool ID. Examples: dispatch_action {"id":"unity_execute_script","args":{"projectPath":"D:/Projects/my-game","code":"SetupRunner.Run();"}}; sessions_spawn {"agentId":"developer","mode":"run","task":"Implement missing criteria"}. Replace example path with assigned root.',
    COMPUTER_DRIVER_UNAVAILABLE:
      'Use computer {"action":"list_windows","target":"node","node":"Local-Unity-QA-User"}. Check node connected; never claim visual verification without evidence.',
    PROJECT_ALREADY_EXISTS:
      'Check ProjectSettings/ProjectVersion.txt and Packages/manifest.json. A valid existing project is reusable. For a non-project folder preserve its contents outside the target before creation; never overwrite unknown files. Example dispatch_action {"id":"unity_create_project","args":{"name":"my-game","outputDir":"D:/Projects"}}. Keep criteria in D:/Projects/.unity-workflows/my-game.',
    COMPUTER_STALE_OBSERVATION:
      'Refresh computer {"action":"list_windows","target":"node","node":"Local-Unity-QA-User"}; use current windowRef/observationId, never reuse stale IDs.',
    STATUS_BLOCKED_BY_DIALOG_SAFE_MODE:
      "Run unity pipeline editors; inspect Editor.log and fix compiler errors before attempting to exit Safe Mode.",
    SAVE_SCENE_DIALOG:
      'Inspect the assigned editor via computer {"action":"list_windows","target":"node","node":"Local-Unity-QA-User"}; save only the intended scene, never discard unknown work.',
    BUILD_FAILED:
      'Inspect unity command --project-path "D:/Projects/my-game" build status and fresh Editor.log; fix cause, commit and use unity_build_windows {"projectPath":"D:/Projects/my-game"}.',
    BUILD_UNKNOWN:
      'Run unity command --project-path "D:/Projects/my-game" build status; do not claim success or rebuild until current result is known.',
  };
  return (
    hints[code] ??
    (/^CS\d+/.test(code)
      ? "Read the fresh compiler diagnostic and referenced file; correct the actual source before recompiling."
      : "Inspect the actual error and fresh logs before retrying.")
  );
}
