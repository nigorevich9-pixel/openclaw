import assert from "node:assert/strict";
import test from "node:test";
import {
  boundDeveloperExec,
  decideUnityDesktop,
  nodeShellProblem,
  isUnityReadinessProbe,
  launchAndWaitBlockReason,
  offscreenEditorsForProject,
  pickDesktopNode,
  projectPathFromUnityCommand,
  unityCommandKind,
  unityWaitBlockReason,
  unityWaitExhaustedNote,
  withDesktopNode,
  type DesktopSnapshot,
} from "./desktop.ts";

const desktop: DesktopSnapshot = {
  consoleSessionId: 3,
  gatewaySessionId: 0,
  processes: [
    {
      pid: 32020,
      sessionId: 0,
      commandLine: '"Unity.exe" -projectpath "D:\\Projects\\Project 2"',
      windowTitle: "",
    },
  ],
};

test("Game View captures request unique PNG files instead of inline CLI output", async () => {
  const raw =
    'unity --non-interactive command --project-path "D:/Projects/Game 2" capture game_view --source camera --overlay true';
  const run = (command: string, key?: string) =>
    decideUnityDesktop({
      command,
      toolName: key ? "dispatch_action" : "exec",
      params: key ? { id: "exec", [key]: { command, host: "node" } } : { command },
      readDesktop: async () => desktop,
      listNodes: async () => [],
      stopOffscreen: async () => {},
    });
  const first = (await run(raw)).params?.command;
  assert.equal(typeof first, "string");
  assert.ok(String(first).startsWith(raw + " --output-path Logs/"));
  assert.match(String(first), /game-view-[\da-f-]+\.png$/);
  assert.notEqual((await run(raw)).params?.command, first);
  for (const key of ["args", "arguments"]) {
    const args = (await run(raw, key)).params?.[key] as Record<string, unknown>;
    assert.equal(args.host, "node");
    assert.match(String(args.command), /--output-path Logs\/game-view-/);
  }
  const saved = raw + ' --output-path "Logs/before frame.png"';
  for (const command of [
    saved,
    saved + " 2>&1 | Select-Object -First 8",
    raw + " --help",
    "unity command scene get_hierarchy",
  ]) {
    assert.deepEqual(await run(command), {});
  }
  for (const command of [
    raw + " | Out-String",
    saved + " --include-inline-image true",
    raw + "; " + saved,
  ]) {
    assert.match((await run(command)).blockReason ?? "", /--output-path/);
  }
});

test("unity open and status waits are classified, other commands are not", () => {
  assert.equal(unityCommandKind('unity projects open "D:\\Projects\\Project 2"'), "launch");
  assert.equal(unityCommandKind("unity open D:\\Projects\\Project2"), "launch");
  assert.equal(
    unityCommandKind('unity status --until-ready --project-path "D:\\Projects\\Project 2"'),
    "wait",
  );
  assert.equal(
    unityCommandKind('unity projects open "D:\\Projects\\Project 2" --until-ready'),
    "launch-and-wait",
  );
  assert.equal(unityCommandKind("unity projects --help"), null);
  assert.equal(unityCommandKind("unity command console status --project-path D:\\game"), null);
  assert.equal(
    projectPathFromUnityCommand('unity projects open "D:\\Projects\\Project 2"'),
    "D:\\Projects\\Project 2",
  );
  assert.equal(
    projectPathFromUnityCommand("unity status --until-ready --project-path D:\\Projects\\Project2"),
    "D:\\Projects\\Project2",
  );
});

test("a wait is refused when the only editor is off the desktop", () => {
  const reason = unityWaitBlockReason(desktop, "D:\\Projects\\Project 2");
  assert.match(reason ?? "", /off the desktop/);
  assert.match(reason ?? "", /32020/);
  assert.match(reason ?? "", /will not help/);
  assert.equal(
    unityWaitBlockReason(
      {
        ...desktop,
        processes: [
          {
            pid: 9,
            sessionId: 3,
            commandLine: "Unity.exe -projectpath D:\\Projects\\Project 2",
            windowTitle: "Project 2",
          },
        ],
      },
      "D:\\Projects\\Project 2",
    ),
    null,
  );
});

test("a desktop dialog stops the wait and a missing project path does too", () => {
  const reason = unityWaitBlockReason(
    {
      ...desktop,
      processes: [
        {
          pid: 11,
          sessionId: 3,
          commandLine: "Unity.exe -projectpath D:\\Projects\\Project 2",
          windowTitle: "Welcome to 2D URP Project",
        },
      ],
    },
    "D:\\Projects\\Project 2",
  );
  assert.match(reason ?? "", /dialog/);
  assert.match(unityWaitBlockReason(desktop, undefined) ?? "", /project path/);
});

test("an off-screen editor is selected only for its own project", () => {
  assert.equal(offscreenEditorsForProject(desktop, "D:\\Projects\\Project 2")[0]?.pid, 32020);
  assert.equal(offscreenEditorsForProject(desktop, "D:\\Projects\\Other").length, 0);
  assert.equal(offscreenEditorsForProject(desktop, "D:\\Projects\\Project").length, 0);
});

test("the desktop node is a connected local windows node, preferring a Unity name", () => {
  const picked = pickDesktopNode([
    {
      nodeId: "remote",
      connected: true,
      platform: "win32",
      remoteIp: "10.0.0.8",
      commands: ["system.run"],
      displayName: "Local-Unity-QA-User",
      connectedAtMs: 50,
    },
    {
      nodeId: "other",
      connected: true,
      platform: "win32",
      remoteIp: "127.0.0.1",
      commands: ["system.run"],
      displayName: "builder",
      connectedAtMs: 20,
    },
    {
      nodeId: "desk",
      connected: true,
      platform: "win32",
      remoteIp: "127.0.0.1",
      commands: ["system.run"],
      displayName: "Local-Unity-QA-User",
      connectedAtMs: 10,
    },
  ]);
  assert.deepEqual(picked, { nodeId: "desk" });
  const missing = pickDesktopNode([]);
  assert.ok("error" in missing);
  assert.match(missing.error, /No desktop node/);
});

test("opening from session 0 is moved to the node and the off-screen editor is stopped", async () => {
  const stopped: number[][] = [];
  const decision = await decideUnityDesktop({
    command: 'unity projects open "D:\\Projects\\Project 2"',
    toolName: "exec",
    params: { command: 'unity projects open "D:\\Projects\\Project 2"' },
    readDesktop: async () => desktop,
    listNodes: async () => [
      {
        nodeId: "desk",
        connected: true,
        platform: "win32",
        remoteIp: "127.0.0.1",
        commands: ["system.run"],
        displayName: "Local-Unity-QA-User",
      },
    ],
    stopOffscreen: async (pids) => {
      stopped.push(pids);
    },
  });
  assert.deepEqual(stopped, [[32020]]);
  assert.deepEqual(decision.params, { host: "node", node: "desk", timeoutSeconds: 35 });
  assert.equal(decision.blockReason, undefined);
});

test("a combined open and wait is blocked before anything starts", async () => {
  const decision = await decideUnityDesktop({
    command: 'unity projects open "D:\\Projects\\Project 2" --until-ready',
    toolName: "dispatch_action",
    params: { id: "exec", args: { command: "unity projects open" } },
    readDesktop: async () => desktop,
    listNodes: async () => [],
    stopOffscreen: async () => {
      throw new Error("should not stop");
    },
  });
  assert.equal(decision.blockReason, launchAndWaitBlockReason());
});

test("dispatch args keep the original command when the host is added", () => {
  const params = withDesktopNode(
    "dispatch_action",
    { id: "exec", args: { command: "unity projects open D:\\game" } },
    "desk",
  );
  assert.deepEqual(params, {
    args: {
      command: "unity projects open D:\\game",
      host: "node",
      node: "desk",
      timeoutSeconds: 35,
    },
  });
});

test("an empty status completion tells the agent not to wait again", () => {
  const empty = "Exec completed (gentle-o, code 1, 5m2s):\nport\tstate\tproject\tversion\tpid\n";
  assert.match(unityWaitExhaustedNote(empty) ?? "", /will not help/);
  assert.equal(
    unityWaitExhaustedNote(
      "Exec completed (gentle-o, code 0, 4s):\nport\tstate\tproject\tversion\tpid\n6400\tready\tD:\\Projects\\Project 2\t6000\t23032\n",
    ),
    null,
  );
  assert.match(
    unityWaitExhaustedNote(
      'Exec completed (x, code 1):\n{"errors":[{"code":"STATUS_NO_INSTANCES"}]}',
    ) ?? "",
    /will not help/,
  );
});

test("healthy editor wait becomes a bounded status snapshot", async () => {
  const command = 'unity status --until-ready --project-path "D:\\Projects\\Project 2"';
  const result = await decideUnityDesktop({
    command,
    toolName: "exec",
    params: { command },
    readDesktop: async () => ({
      ...desktop,
      processes: desktop.processes.map((p) =>
        Object.assign({}, p, { sessionId: desktop.consoleSessionId }),
      ),
    }),
    listNodes: async () => [],
    stopOffscreen: async () => {},
  });
  assert.equal(result.blockReason, undefined);
  assert.equal(result.params?.timeoutSeconds, 35);
  assert.doesNotMatch(String(result.params?.command), /until-ready/);
});

test("direct desktop launch is bounded too", async () => {
  const command = 'unity projects open "D:\\Projects\\Project 2"';
  const result = await decideUnityDesktop({
    command,
    toolName: "exec",
    params: { command, timeoutSeconds: 900 },
    readDesktop: async () => ({
      ...desktop,
      gatewaySessionId: desktop.consoleSessionId,
      processes: [],
    }),
    listNodes: async () => [],
    stopOffscreen: async () => {},
  });
  assert.equal(result.params?.timeoutSeconds, 35);
});

test("readiness polling is bounded and does not represent developer progress", async () => {
  const command = "unity pipeline editors";
  assert.equal(isUnityReadinessProbe(command), true);
  assert.equal(isUnityReadinessProbe("unity status --project-path D:/game"), true);
  assert.equal(isUnityReadinessProbe("unity command console status --project-path D:/game"), false);
  const result = await decideUnityDesktop({
    command,
    toolName: "exec",
    params: { command, timeoutSeconds: 900 },
    readDesktop: async () => {
      throw new Error("snapshot not needed");
    },
    listNodes: async () => [],
    stopOffscreen: async () => {},
  });
  assert.equal(result.params?.timeoutSeconds, 35);
});

test("an existing interactive editor is not launched twice", async () => {
  const command = 'unity projects open "D:\\Projects\\Project 2"';
  const result = await decideUnityDesktop({
    command,
    toolName: "exec",
    params: { command },
    readDesktop: async () => ({
      ...desktop,
      processes: desktop.processes.map((p) =>
        Object.assign({}, p, { sessionId: desktop.consoleSessionId }),
      ),
    }),
    listNodes: async () => [],
    stopOffscreen: async () => {},
  });
  assert.match(result.blockReason ?? "", /already running/);
});

test("raw GUI launch is refused before it can attach exec for thirty minutes", async () => {
  const command =
    '& "C:\\Program Files\\Unity\\Hub\\Editor\\6000.6.7f1\\Editor\\Unity.exe" -projectPath D:\\Projects\\shape-clicker-v2';
  const result = await decideUnityDesktop({
    command,
    toolName: "exec",
    params: { command, host: "node", node: "Local-Unity-QA-User", timeoutSeconds: 1800 },
    readDesktop: async () => {
      throw new Error("not needed");
    },
    listNodes: async () => [],
    stopOffscreen: async () => {},
  });
  assert.match(result.blockReason ?? "", /Do not launch Unity.exe directly/);
});
test("observed indirect launch through a variable is refused, scene open is not a GUI launch", async () => {
  const command =
    '$exe = "C:/Unity/6000.6.7f1/Unity.exe"; Start-Process -FilePath $exe -ArgumentList "-projectpath D:/Projects/Game -quit"';
  const result = await decideUnityDesktop({
    command,
    toolName: "exec",
    params: { command },
    readDesktop: async () => {
      throw new Error("no desktop probe");
    },
    listNodes: async () => [],
    stopOffscreen: async () => {},
  });
  assert.match(result.blockReason ?? "", /Start-Process/);
  assert.equal(
    unityCommandKind(
      "unity command --project-path D:/Projects/Game scene open --path Assets/Main.unity",
    ),
    null,
  );
});
test("assigned exec timeout and node PowerShell commands are bounded", () => {
  assert.equal(boundDeveloperExec("exec", { command: "script" }).timeoutSeconds, 35);
  assert.equal(boundDeveloperExec("exec", { timeoutSeconds: 1800 }).timeoutSeconds, 120);
  assert.equal(boundDeveloperExec("exec", { timeoutSeconds: 10 }).timeoutSeconds, 10);
  assert.deepEqual(
    boundDeveloperExec("dispatch_action", {
      id: "exec",
      args: { command: "script", timeoutSeconds: 1800 },
    }),
    { id: "exec", args: { command: "script", timeoutSeconds: 120 } },
  );
  assert.match(nodeShellProblem("exec", { host: "node" }, "Get-Process Unity") ?? "", /CMD/);
  assert.equal(
    nodeShellProblem(
      "exec",
      { host: "node" },
      "powershell.exe -NoProfile -Command Get-Process Unity",
    ),
    undefined,
  );
});
