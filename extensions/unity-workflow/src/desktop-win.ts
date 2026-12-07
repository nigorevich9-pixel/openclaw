import { spawn } from "node:child_process";
import {
  boundDeveloperExec,
  decideUnityDesktop,
  type DesktopNode,
  type DesktopSnapshot,
  type UnityProcess,
} from "./desktop.js";

const PROBE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OcWts {
  [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
}
'@
$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'Unity.exe'" | ForEach-Object {
  $title = ''
  try { $title = [string](Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).MainWindowTitle } catch {}
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    sessionId = [int]$_.SessionId
    commandLine = [string]$_.CommandLine
    windowTitle = $title
  }
})
@{
  consoleSessionId = [int][OcWts]::WTSGetActiveConsoleSessionId()
  gatewaySessionId = [int](Get-Process -Id $PID).SessionId
  processes = @($procs)
} | ConvertTo-Json -Compress -Depth 4
`;

type ProbeJson = {
  consoleSessionId?: number;
  gatewaySessionId?: number;
  processes?: UnityProcess | UnityProcess[];
};

function asProcesses(value: ProbeJson["processes"]): UnityProcess[] {
  const rows = Array.isArray(value) ? value : value ? [value] : [];
  return rows
    .filter((row) => Number.isInteger(row.pid) && Number.isInteger(row.sessionId))
    .map((row) => ({
      pid: row.pid,
      sessionId: row.sessionId,
      commandLine: typeof row.commandLine === "string" ? row.commandLine : "",
      windowTitle: typeof row.windowTitle === "string" ? row.windowTitle : "",
    }));
}

function run(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, shell: false });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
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
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function readUnityDesktop(): Promise<DesktopSnapshot> {
  const result = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", PROBE],
    20_000,
  );
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `powershell exited ${result.code}`);
  }
  const start = result.stdout.indexOf("{");
  const end = result.stdout.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error("desktop probe returned no JSON");
  }
  const parsed = JSON.parse(result.stdout.slice(start, end + 1)) as ProbeJson;
  if (
    typeof parsed.consoleSessionId !== "number" ||
    typeof parsed.gatewaySessionId !== "number" ||
    !Number.isInteger(parsed.consoleSessionId) ||
    !Number.isInteger(parsed.gatewaySessionId)
  ) {
    throw new Error("desktop probe omitted session ids");
  }
  return {
    consoleSessionId: parsed.consoleSessionId,
    gatewaySessionId: parsed.gatewaySessionId,
    processes: asProcesses(parsed.processes),
  };
}

export async function stopUnityProcesses(pids: number[]): Promise<void> {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (unique.length === 0) {
    return;
  }
  const args = ["/F", ...unique.flatMap((pid) => ["/PID", String(pid)])];
  const result = await run("taskkill", args, 15_000);
  if (
    result.code === 0 ||
    /not found|не найден|no running instance/i.test(`${result.stdout}\n${result.stderr}`)
  ) {
    return;
  }
  throw new Error(result.stderr.trim() || result.stdout.trim() || `taskkill exited ${result.code}`);
}

export async function prepareDesktopExec(
  command: string | undefined,
  toolName: string,
  params: Record<string, unknown>,
  developer: boolean,
  listNodes: () => Promise<DesktopNode[]>,
) {
  if (!command || process.platform !== "win32") return {};
  const decision = await decideUnityDesktop({
    command,
    toolName,
    params,
    readDesktop: readUnityDesktop,
    listNodes,
    stopOffscreen: stopUnityProcesses,
  });
  if (decision.blockReason || !developer) return decision;
  return { params: boundDeveloperExec(toolName, { ...params, ...decision.params }) };
}
