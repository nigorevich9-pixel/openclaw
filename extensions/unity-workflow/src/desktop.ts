import { randomUUID } from "node:crypto";

export type UnityProcess = {
  pid: number;
  sessionId: number;
  commandLine: string;
  windowTitle: string;
};

export type DesktopSnapshot = {
  consoleSessionId: number;
  gatewaySessionId: number;
  processes: UnityProcess[];
};

export type DesktopNode = {
  nodeId: string;
  displayName?: string;
  platform?: string;
  remoteIp?: string;
  connected?: boolean;
  commands?: string[];
  connectedAtMs?: number;
};

export type UnityCommandKind = "launch" | "wait" | "launch-and-wait" | "probe";

const UNITY_EXECUTABLE =
  /(?:^|[\s"'&|(])(?:"[^"]*[\\/]unity(?:\.exe)?"|[^\s"'&|(]*[\\/]unity(?:\.exe)?|(?<![\\/\w.-])unity(?:\.exe)?)(?=\s|"|'|$)/i;
const UNTIL_READY = /(?:^|\s)--until-ready(?=\s|$)/i;
const PROJECTS_OPEN =
  /\bunity(?:\.exe)?["']?\s+(?:--non-interactive\s+)?(?:projects|p)\s+open(?=\s|$)/i;
const PLAIN_OPEN = /\bunity(?:\.exe)?["']?\s+(?:--non-interactive\s+)?open(?=\s|$)/i;
const STATUS = /(?:^|\s)status(?=\s|$)/i;
const BLOCKING_WINDOW = /welcome|software terms|safe mode|save scene|hold on/i;

const EXHAUSTED_WAIT =
  "No Unity Editor became ready. The status table is empty, so nothing was starting on the desktop. Repeating unity status --until-ready will not help. Open the project on the desktop node first, then wait only while that Editor process exists.";

export function unityCommandKind(command: string): UnityCommandKind | null {
  if (!UNITY_EXECUTABLE.test(command)) {
    return null;
  }
  const launch = PROJECTS_OPEN.test(command) || PLAIN_OPEN.test(command);
  const wait = UNTIL_READY.test(command) && (STATUS.test(command) || launch);
  if (wait && launch) {
    return "launch-and-wait";
  }
  if (wait) {
    return "wait";
  }
  if (launch) {
    return "launch";
  }
  if (isUnityReadinessProbe(command)) {
    return "probe";
  }
  return null;
}

export function isUnityReadinessProbe(command: string): boolean {
  return (
    UNITY_EXECUTABLE.test(command) &&
    /\bunity(?:\.exe)?["']?\s+(?:--non-interactive\s+)?(?:status\b|pipeline\s+editors\b|command\s+editor\s+status\b)/i.test(
      command,
    )
  );
}

export function projectPathFromUnityCommand(command: string): string | undefined {
  const flagged = command.match(/--project-path\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  const quoted = flagged?.[1] ?? flagged?.[2] ?? flagged?.[3];
  if (quoted && !quoted.startsWith("-")) {
    return quoted.replace(/[\\/]+$/, "");
  }
  if (!PROJECTS_OPEN.test(command) && !PLAIN_OPEN.test(command)) return undefined;
  const opened =
    command.match(/\b(?:projects|p)\s+open\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i) ??
    command.match(/\bopen\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  const value = opened?.[1] ?? opened?.[2] ?? opened?.[3];
  if (!value || value.startsWith("-")) {
    return undefined;
  }
  return value.replace(/[\\/]+$/, "");
}

function normalizePath(value: string): string {
  return value.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
}

function holdsProject(process: UnityProcess, projectPath: string | undefined): boolean {
  if (!projectPath) {
    return false;
  }
  const argument = process.commandLine.match(
    /(?:^|\s)-projectpath\s+(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+-\w|$))/i,
  );
  const actual = argument?.[1] ?? argument?.[2] ?? argument?.[3]?.trim();
  return actual !== undefined && normalizePath(actual) === normalizePath(projectPath);
}

export function offscreenEditorsForProject(
  snapshot: DesktopSnapshot,
  projectPath: string | undefined,
): UnityProcess[] {
  if (!projectPath) {
    return [];
  }
  return snapshot.processes.filter(
    (process) =>
      process.sessionId !== snapshot.consoleSessionId && holdsProject(process, projectPath),
  );
}

export function unityWaitBlockReason(
  snapshot: DesktopSnapshot,
  projectPath: string | undefined,
): string | null {
  if (!projectPath) {
    return "unity status --until-ready needs the project path. Without it the wait cannot tell which Editor should become ready, and repeating it will not help.";
  }
  const interactive = snapshot.processes.filter(
    (process) =>
      process.sessionId === snapshot.consoleSessionId && holdsProject(process, projectPath),
  );
  const dialog = interactive.find((process) => BLOCKING_WINDOW.test(process.windowTitle));
  if (dialog) {
    return `Unity for ${projectPath} is on the desktop (pid ${dialog.pid}) but a dialog is open ("${dialog.windowTitle}"). Waiting will not close it. Answer the dialog, then check status again. Do not repeat --until-ready while the dialog is up.`;
  }
  if (interactive.length > 0) {
    return null;
  }
  const hidden = offscreenEditorsForProject(snapshot, projectPath);
  if (hidden.length > 0) {
    const pids = hidden.map((process) => process.pid).join(", ");
    return `Unity for ${projectPath} is running off the desktop (pid ${pids}, session ${hidden[0]?.sessionId}). That process has no interactive window and will not become ready. It is stopped when the project is opened on the desktop node. Repeating unity status --until-ready will not help.`;
  }
  return `No Unity Editor is running for ${projectPath} on the interactive desktop. unity status --until-ready only waits; it does not start the Editor. Open the project on the desktop node first. Repeating this wait will not help.`;
}

export function launchAndWaitBlockReason(): string {
  return "This command both opens the Editor and waits until it is ready. The gateway's tools run in a Windows session without a desktop, so the Editor would start off-screen and the wait would end with an empty status. Run unity projects open with the project path and without --until-ready; that launch goes to the desktop node. After it returns, run unity status --project-path <path> every 30 seconds, inspect progress and dialogs. Do not repeat this combined command.";
}

export function pickDesktopNode(nodes: DesktopNode[]): { nodeId: string } | { error: string } {
  const runnable = nodes.filter(
    (node) =>
      node.connected !== false &&
      node.commands?.includes("system.run") === true &&
      (node.platform ?? "win32").toLowerCase().startsWith("win"),
  );
  const local = runnable.filter((node) => {
    const ip = node.remoteIp ?? "";
    return ip === "" || ip === "127.0.0.1" || ip === "::1" || ip.startsWith("127.");
  });
  const pool = local.length > 0 ? local : runnable;
  if (pool.length === 0) {
    return {
      error:
        "No desktop node is connected. The gateway cannot open a Unity window from its own session. Start the Local-Unity-QA node on this desktop. Opening again here will not help.",
    };
  }
  const named = pool.filter((node) => /unity|desktop|local/i.test(node.displayName ?? ""));
  const chosen = (named.length > 0 ? named : pool)
    .slice()
    .toSorted((left, right) => (right.connectedAtMs ?? 0) - (left.connectedAtMs ?? 0))[0];
  if (!chosen) {
    return {
      error:
        "No desktop node is connected. The gateway cannot open a Unity window from its own session. Start the Local-Unity-QA node on this desktop. Opening again here will not help.",
    };
  }
  return { nodeId: chosen.nodeId };
}

export function withDesktopNode(
  toolName: string,
  params: Record<string, unknown>,
  nodeId: string,
): Record<string, unknown> {
  const host = { host: "node", node: nodeId, timeoutSeconds: 35 };
  if (toolName === "exec") {
    return host;
  }
  if (params.args && typeof params.args === "object" && !Array.isArray(params.args)) {
    return { args: { ...(params.args as Record<string, unknown>), ...host } };
  }
  if (
    params.arguments &&
    typeof params.arguments === "object" &&
    !Array.isArray(params.arguments)
  ) {
    return { arguments: { ...(params.arguments as Record<string, unknown>), ...host } };
  }
  return host;
}

export function unityWaitExhaustedNote(prompt: string): string | null {
  if (/STATUS_NO_INSTANCES/i.test(prompt) && /code\s+(?!0\b)\d+/i.test(prompt)) {
    return EXHAUSTED_WAIT;
  }
  const header = prompt.match(/port\s+state\s+project\s+version\s+pid/i);
  if (!header || header.index === undefined || !/code\s+(?!0\b)\d+/i.test(prompt)) {
    return null;
  }
  const after = prompt.slice(header.index + header[0].length);
  const row = after
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.includes("\t") || /^\d+\s+\S+/.test(line));
  return row ? null : EXHAUSTED_WAIT;
}

export async function decideUnityDesktop(input: {
  command: string;
  toolName: string;
  params: Record<string, unknown>;
  readDesktop: () => Promise<DesktopSnapshot>;
  listNodes: () => Promise<DesktopNode[]>;
  stopOffscreen: (pids: number[]) => Promise<void>;
}): Promise<{ blockReason?: string; params?: Record<string, unknown> }> {
  // Covers both direct invocation and the observed $exe = "...Unity.exe";
  // Start-Process -FilePath $exe -ArgumentList "-projectpath ..." incident.
  if (/\bUnity\.exe\b/i.test(input.command) && /-projectpath\b/i.test(input.command)) {
    return {
      blockReason:
        "Do not launch Unity.exe directly or via Start-Process. Use unity projects open with the assigned absolute root; the controller routes it to the interactive node and bounds the command to 35 seconds. Then use the editor diagnostic script.",
    };
  }
  // The CLI returns the entire PNG as text unless it receives --output-path.
  if (UNITY_EXECUTABLE.test(input.command) && /\bcapture\s+game_view\b/i.test(input.command)) {
    const captures = input.command.split(/\bcapture\s+game_view\b/i).slice(1);
    for (const tail of captures) {
      const options = tail.split(/[;&|\r\n]/, 1)[0] ?? "";
      if (/(?:^|\s)(?:--help|-h)\b/i.test(options)) continue;
      const inline = /--include-inline-image\b(?!(?:=|\s+)false\b)/i.test(options);
      if (!inline && /--output-path(?:=|\s+)\S/i.test(options)) continue;
      // Only append to a standalone CLI invocation, never to a shell pipeline or wrapper.
      if (
        inline ||
        captures.length !== 1 ||
        !/^\s*unity(?:\.exe)?\s+(?:--non-interactive\s+)?command\s+/i.test(input.command) ||
        /[;&|<>\r\n#\x60()]/.test(input.command)
      ) {
        return {
          blockReason:
            "Run Unity capture game_view separately with --output-path Logs/frame.png and omit --include-inline-image. Open savedPath with view_image.",
        };
      }
      const command =
        input.command.trimEnd() + " --output-path Logs/game-view-" + randomUUID() + ".png";
      if (input.toolName === "exec") return { params: { command } };
      const key = input.params.args ? "args" : "arguments";
      return { params: { [key]: { ...(input.params[key] as Record<string, unknown>), command } } };
    }
  }
  const kind = unityCommandKind(input.command);
  if (!kind) {
    return {};
  }
  if (kind === "probe") {
    if (input.toolName === "exec") {
      return { params: { timeoutSeconds: 35 } };
    }
    const key = input.params.args ? "args" : "arguments";
    return {
      params: { [key]: { ...(input.params[key] as Record<string, unknown>), timeoutSeconds: 35 } },
    };
  }
  let snapshot: DesktopSnapshot;
  try {
    snapshot = await input.readDesktop();
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    return {
      blockReason: `Unity desktop check failed (${message}). The command was not started, because a blind open or wait does not reach the desktop.`,
    };
  }
  const onDesktop = snapshot.gatewaySessionId === snapshot.consoleSessionId;
  if (kind === "launch-and-wait") {
    return { blockReason: launchAndWaitBlockReason() };
  }
  const projectPath = projectPathFromUnityCommand(input.command);
  if (kind === "wait") {
    const reason = unityWaitBlockReason(snapshot, projectPath);
    if (reason) {
      return { blockReason: reason };
    }
    // Replace unbounded waits with a bounded snapshot. Do not kill the Editor.
    const command = input.command.replace(/(?:^|\s)--until-ready(?=\s|$)/gi, "");
    if (input.toolName === "exec") {
      return { params: { ...input.params, command, timeoutSeconds: 35 } };
    }
    const key = input.params.args ? "args" : "arguments";
    return {
      params: {
        ...input.params,
        [key]: { ...(input.params[key] as Record<string, unknown>), command, timeoutSeconds: 35 },
      },
    };
  }
  if (kind !== "launch") {
    return {};
  }
  if (!projectPath) {
    return { blockReason: "Unity open requires the assigned absolute project path." };
  }
  if (
    snapshot.processes.some(
      (editor) =>
        editor.sessionId === snapshot.consoleSessionId && holdsProject(editor, projectPath),
    )
  ) {
    return {
      blockReason: `Unity Editor is already running for ${projectPath}; check its Pipeline status and dialogs instead of opening another instance.`,
    };
  }
  if (onDesktop) {
    if (input.toolName === "exec") {
      return { params: { timeoutSeconds: 35 } };
    }
    const key = input.params.args ? "args" : "arguments";
    return {
      params: { [key]: { ...(input.params[key] as Record<string, unknown>), timeoutSeconds: 35 } },
    };
  }
  try {
    await input.stopOffscreen(
      offscreenEditorsForProject(snapshot, projectPath).map((process) => process.pid),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    return {
      blockReason: `Could not stop the off-screen Unity process for ${projectPath ?? "the project"} (${message}). Opening again would attach to that session and the Editor would still not appear. Repeating the open will not help until that process is gone.`,
    };
  }
  let nodes: DesktopNode[];
  try {
    nodes = await input.listNodes();
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    return {
      blockReason: `Could not list desktop nodes (${message}). The open was not started in the gateway session, because that session has no desktop.`,
    };
  }
  const picked = pickDesktopNode(nodes);
  if ("error" in picked) {
    return { blockReason: picked.error };
  }
  return { params: withDesktopNode(input.toolName, input.params, picked.nodeId) };
}

export function boundDeveloperExec(
  toolName: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const cap = (p: Record<string, unknown>) => ({
    ...p,
    timeoutSeconds:
      typeof p.timeoutSeconds === "number" && p.timeoutSeconds > 0
        ? Math.min(p.timeoutSeconds, 120)
        : 35,
  });
  if (toolName === "exec") return cap(params);
  const key = params.args ? "args" : "arguments";
  return { ...params, [key]: cap((params[key] ?? {}) as Record<string, unknown>) };
}

export function nodeShellProblem(
  toolName: string,
  params: Record<string, unknown>,
  command: string,
): string | undefined {
  const args =
    toolName === "exec"
      ? params
      : ((params.args ?? params.arguments ?? {}) as Record<string, unknown>);
  if (args.host !== "node") return;
  if (/^\s*(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/i.test(command)) return;
  if (
    /\b(?:Get-Process|Get-CimInstance|Get-Content|Get-ChildItem|Get-Item|Test-Path|Where-Object|Select-Object|Select-String|Start-Sleep|Start-Process|Set-Location|Write-Host|Remove-Item)\b|(?:^|\s)\$[a-z_]\w*\s*=/i.test(
      command,
    )
  ) {
    return "The Windows node shell is CMD, not PowerShell. Run powershell.exe -NoProfile -NonInteractive -Command or -File explicitly. Use PowerShell 5.1 syntax.";
  }
  return undefined;
}
