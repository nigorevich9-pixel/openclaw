import { expect, it } from "vitest";
import { buildNodeShellCommand } from "./node-shell.js";

it.each([
  ["win32", ["cmd.exe", "/d", "/s", "/c"]],
  ["windows", ["cmd.exe", "/d", "/s", "/c"]],
  [" Windows 11 ", ["cmd.exe", "/d", "/s", "/c"]],
  ["darwin", ["/bin/sh", "-c"]],
  ["macOS", ["/bin/sh", "-c"]],
  ["macOS 26.5.2", ["/bin/sh", "-c"]],
  ["linux", ["/bin/sh", "-lc"]],
  [undefined, ["/bin/sh", "-lc"]],
  [null, ["/bin/sh", "-lc"]],
  ["   ", ["/bin/sh", "-lc"]],
] as const)("builds the node shell for platform %j", (platform, shell) => {
  expect(buildNodeShellCommand("echo hi", platform)).toEqual([...shell, "echo hi"]);
});


it.each([
  String.raw`D:\Projects\unity-game-studio\workflows\windows-game-qa\Launch-WindowsGame.ps1 -Mode d3d11-windowed`,
  String.raw`"C:\path with spaces\script.PS1" -Mode test`,
  ".\\script.ps1",
])("rejects a bare Windows PowerShell script: %s", (command) => {
  expect(() => buildNodeShellCommand(command, "win32")).toThrow("Invoke PowerShell scripts explicitly");
});

it("preserves explicit PowerShell invocation", () => {
  const command = String.raw`powershell.exe -NoProfile -NonInteractive -File "C:\my scripts\test.ps1"`;
  expect(buildNodeShellCommand(command, "win32")).toEqual(["cmd.exe", "/d", "/s", "/c", command]);
});
