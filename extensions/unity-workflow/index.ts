import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { Type } from "typebox";
import { readUnityDesktop, stopUnityProcesses } from "./src/desktop-win.js";
import { decideUnityDesktop, unityWaitExhaustedNote } from "./src/desktop.js";
import {
  bindSession,
  collectFacts,
  dataDirForExe,
  fileExists,
  fileMtime,
  gitOk,
  gitHead,
  gitDirty,
  sha256File,
  resolveInside,
  loadState,
  projectForSession,
  roleForAgent,
  runCommand,
  saveState,
} from "./src/io.js";
import {
  advance,
  clearFixedBlocks,
  clearAfterCompile,
  immediateBlockReason,
  noteFailure,
  observeFailure,
  repeatBlockReason,
  spawnBlockReason,
  stateSummary,
  type WorkflowState,
} from "./src/logic.js";
import {
  canPersist,
  commandOf,
  enclosingUnityProject,
  ensureIgnore,
  jsonResult,
  mtimesFor,
  numberValue,
  parseBuild,
  parseCompile,
  publicState,
  resolveProject,
  shellCommand,
  spawnOf,
  stringValue,
  textOf,
  trim,
  underProjects,
  unity,
  wakeFor,
} from "./src/support.js";

const DEFAULT_EDITOR = "6000.6.7f1";
type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];

export default definePluginEntry({
  id: "unity-workflow",
  name: "Unity Workflow",
  description:
    "Checks Unity game stages from files and CLI output, and stops repeated tool failures.",
  register(api) {
    const editorVersion = stringValue(api.pluginConfig?.editorVersion) ?? DEFAULT_EDITOR;
    api.registerTool(workflowAdvanceTool(api, editorVersion), { name: "workflow_advance" });
    api.registerTool(createProjectTool(editorVersion), { name: "unity_create_project" });
    api.registerTool(executeScriptTool(), { name: "unity_execute_script" });
    api.registerTool(buildWindowsTool(), { name: "unity_build_windows" });
    api.registerTool(inspectTool(), { name: "workflow_inspect" });

    api.on("subagent_spawned", async (event, ctx) => {
      const projectPath = await projectForSession(ctx.requesterSessionKey);
      if (!projectPath || !["developer", "qa"].includes(event.agentId)) return;
      await bindSession(event.childSessionKey, projectPath, event.agentId as "developer" | "qa");
      if (event.agentId === "developer") {
        const state = await loadState(projectPath);
        state.developerRunId = event.runId;
        state.developerSpawned = true;
        state.developerLastActivity = new Date().toISOString();
        await saveState(state);
      }
    });
    api.on("subagent_ended", async (event) => {
      const projectPath = await projectForSession(event.targetSessionKey);
      if (!projectPath) return;
      const state = await loadState(projectPath);
      if (
        state.developerSessionKey === event.targetSessionKey &&
        (!event.runId || !state.developerRunId || event.runId === state.developerRunId)
      ) {
        state.developerSessionKey = undefined;
        state.developerSpawned = false;
        state.developerRunId = undefined;
        state.lastChildOutcome = event.outcome ?? event.reason;
        state.recoveryPending = true;
        await saveState(state);
        // Core delivers the completion event; the next prompt requires reconciliation.
      }
      if (state.qaSessionKey === event.targetSessionKey) {
        state.qaSessionKey = undefined;
        await saveState(state);
      }
    });

    api.on("before_prompt_build", async (event, ctx) => {
      const projectPath = await projectForSession(ctx.sessionKey);
      const state = projectPath ? await loadState(projectPath) : undefined;
      const note = unityWaitExhaustedNote(
        `${event.prompt ?? ""}\n${event.currentUserMessage ?? ""}`,
      );
      const progress = projectPath
        ? await readFile(path.join(projectPath, ".openclaw", "TASK_PROGRESS.md"), "utf8").catch(
            () => "",
          )
        : "";
      return {
        prependContext: [stateSummary(state), note, progress.slice(0, 5000)]
          .filter(Boolean)
          .join("\n\n"),
      };
    });

    api.on("before_tool_call", async (event, ctx) => {
      try {
        const command = commandOf(event.toolName, event.params);
        const shell = shellCommand(event.toolName, event.params);
        if (shell) {
          const immediate = immediateBlockReason(shell);
          if (immediate) {
            return { block: true, blockReason: immediate };
          }
        }
        let desktopParams: Record<string, unknown> | undefined;
        if (shell && process.platform === "win32") {
          const decision = await decideUnityDesktop({
            command: shell,
            toolName: event.toolName,
            params: event.params,
            readDesktop: readUnityDesktop,
            listNodes: async () => (await api.runtime.nodes.list({ connected: true })).nodes,
            stopOffscreen: stopUnityProcesses,
          });
          if (decision.blockReason) {
            return { block: true, blockReason: decision.blockReason };
          }
          desktopParams = decision.params;
        }
        const allow = () => (desktopParams ? { params: desktopParams } : undefined);
        const located = await resolveProject(event.toolName, event.params, command, ctx.sessionKey);
        const projectPath = located && (await canPersist(located)) ? located : undefined;
        const existingBinding = await projectForSession(ctx.sessionKey);
        if (
          projectPath &&
          existingBinding &&
          roleForAgent(ctx.agentId) !== "manager" &&
          path.resolve(existingBinding).toLowerCase() !== path.resolve(projectPath).toLowerCase()
        ) {
          return {
            block: true,
            blockReason: `Assigned project is ${existingBinding}; do not switch to ${projectPath}.`,
          };
        }
        if (
          projectPath &&
          ctx.sessionKey &&
          (!existingBinding || existingBinding !== projectPath)
        ) {
          const role = roleForAgent(ctx.agentId);
          if (role) {
            await bindSession(ctx.sessionKey, projectPath, role);
          }
        }
        const spawn = spawnOf(event.toolName, event.params);
        if (spawn) {
          const stateForSpawn = projectPath ? await loadState(projectPath) : undefined;
          // Reconcile persisted status as well as hooks; this also repairs bindings
          // left over after a Gateway restart or a lost terminal event.
          if (stateForSpawn?.developerSessionKey) {
            try {
              const entry = await api.runtime.agent.session.getSessionEntryAsync({
                agentId: "developer",
                sessionKey: stateForSpawn.developerSessionKey,
                readConsistency: "latest",
              });
              if (
                entry?.status &&
                ["done", "failed", "interrupted", "killed", "timeout"].includes(entry.status)
              ) {
                stateForSpawn.lastChildOutcome = entry.status;
                stateForSpawn.developerSessionKey = undefined;
                stateForSpawn.developerRunId = undefined;
                stateForSpawn.developerSpawned = false;
                stateForSpawn.recoveryPending = true;
                await saveState(stateForSpawn);
              }
            } catch {
              /* unknown status: keep binding and ask manager to inspect */
            }
          }
          const reason = spawnBlockReason(
            spawn.agentId,
            stateForSpawn?.stage,
            Boolean(stateForSpawn?.developerSessionKey),
          );
          if (reason) {
            return {
              block: true,
              blockReason: `${reason} Session: ${stateForSpawn?.developerSessionKey ?? "none"}; last activity: ${stateForSpawn?.developerLastActivity ?? "unknown"}. Inspect subagents list; continue or stop that specific session.`,
            };
          }
          if (spawn.agentId === "qa" && stateForSpawn?.developerSessionKey) {
            return {
              block: true,
              blockReason: `Developer ${stateForSpawn.developerSessionKey} is active; wait for terminal result before independent QA.`,
            };
          }
          if (stateForSpawn?.recoveryPending && spawn.agentId === "developer") {
            return {
              block: true,
              blockReason:
                "Previous developer ended. Call workflow_inspect, inspect scene/diff and run existing build (QA may inspect it), then record recovery via workflow_inspect with recoveryNote before assigning only missing work.",
            };
          }
          if (projectPath && spawn.task && ["developer", "qa"].includes(spawn.agentId ?? "")) {
            const task = `Assigned product root: ${projectPath}. Studio is instructions only. HEAD: ${(await gitHead(projectPath)) ?? "unborn"}; dirty: ${await gitDirty(projectPath)}. Existing build: ${stateForSpawn?.buildPath ?? "none"}. Read .openclaw/TASK_PROGRESS.md if present; inspect existing work first.\n${spawn.task}`;
            if (event.toolName === "sessions_spawn") return { params: { ...event.params, task } };
            const key = event.params.args ? "args" : "arguments";
            return {
              params: {
                ...event.params,
                [key]: { ...(event.params[key] as Record<string, unknown>), task },
              },
            };
          }
        }
        if (!projectPath) {
          return allow();
        }
        let state = await loadState(projectPath);
        state = clearFixedBlocks(state, await mtimesFor(state));
        await saveState(state);
        const repeat = repeatBlockReason(state, shell ? "exec" : event.toolName, shell ?? command);
        if (repeat) {
          return { block: true, blockReason: repeat };
        }
        return allow();
      } catch (error) {
        api.logger.warn(
          `unity-workflow before_tool_call: ${error instanceof Error ? error.message : "unknown"}`,
        );
      }
      return;
    });

    api.on("after_tool_call", async (event, ctx) => {
      if (event.toolName === "unity_create_project" && ctx.sessionKey) {
        const outputDir = stringValue(event.params.outputDir);
        const name = stringValue(event.params.name);
        if (outputDir && name) {
          const created = path.join(path.resolve(outputDir), name);
          const role = roleForAgent(ctx.agentId);
          if (role && (await canPersist(created))) {
            await bindSession(ctx.sessionKey, created, role);
          }
        }
      }
      const command = commandOf(event.toolName, event.params);
      const located = await resolveProject(event.toolName, event.params, command, ctx.sessionKey);
      const projectPath = located && (await canPersist(located)) ? located : undefined;
      if (!projectPath || event.toolName === "workflow_advance") {
        return;
      }
      const text = `${textOf(event.result)}\n${event.error ?? ""}`;
      if (ctx.agentId === "developer") {
        const state = await loadState(projectPath);
        state.developerLastActivity = new Date().toISOString();
        await saveState(state);
      }
      // Only actual execution output can produce a compiler diagnostic, not file reads/writes.
      const executedShell = shellCommand(event.toolName, event.params);
      if (
        executedShell &&
        !/\bunity(?:\.exe)?\b.*(?:recompile|build run|script eval|test run)/i.test(executedShell)
      )
        return;
      if (
        !executedShell &&
        !/^(unity_execute_script|unity_build_windows)$/.test(event.toolName) &&
        !(
          event.toolName === "dispatch_action" &&
          /(?:^|:)unity_(?:execute_script|build_windows)$/.test(stringValue(event.params.id) ?? "")
        )
      )
        return;
      if (/script recompile_status/i.test(command) && !event.error && !parseCompile(text).failed) {
        await saveState(clearAfterCompile(await loadState(projectPath)));
        return;
      }
      const failure = observeFailure(event.toolName, text, command);
      if (!failure) {
        return;
      }
      const file = failure.file ? path.join(projectPath, failure.file) : undefined;
      const noted = noteFailure(
        await loadState(projectPath),
        failure,
        file ? await fileMtime(file) : undefined,
      );
      await saveState(noted.state);
      if (noted.blocked) {
        await wake(
          api,
          noted.state.managerSessionKey,
          noted.state.blockedReason ?? "A repeated Unity failure was blocked.",
        );
      }
    });
  },
});

function workflowAdvanceTool(api: Api, editorVersion: string) {
  return {
    name: "workflow_advance",
    label: "Workflow advance",
    description:
      "Record optional diagnostic evidence in any order. QA_PASSED requires a verified build and fresh screenshot, plus only the user-requested criteria. No mandatory PlayMode tests for static tasks.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        stage: Type.Union([
          Type.Literal("PROJECT_READY"),
          Type.Literal("IMPLEMENTED"),
          Type.Literal("COMPILED"),
          Type.Literal("EDITOR_VERIFIED"),
          Type.Literal("COMMITTED"),
          Type.Literal("BUILD_VERIFIED"),
          Type.Literal("QA_PASSED"),
        ]),
        scenePath: Type.Optional(Type.String()),
        scriptPath: Type.Optional(Type.String()),
        screenshotPath: Type.Optional(Type.String()),
        beforeScreenshot: Type.Optional(Type.String()),
        afterScreenshot: Type.Optional(Type.String()),
        scoreBefore: Type.Optional(Type.Number()),
        scoreAfter: Type.Optional(Type.Number()),
        passed: Type.Optional(Type.Boolean()),
        defect: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const stage = stringValue(params.stage);
      if (!stage) {
        return jsonResult({ ok: false, reason: "stage is required" });
      }
      const state = await loadState(projectPath);
      const compileResult =
        stage === "COMPILED"
          ? await unity(projectPath, ["script", "recompile_status"], 30_000)
          : undefined;
      const compile = compileResult ? parseCompile(compileResult.stdout) : undefined;
      if (compileResult && compileResult.code !== 0 && compile) compile.failed = true;
      const buildProbe =
        stage === "BUILD_VERIFIED"
          ? await unity(projectPath, ["build", "status"], 30_000)
          : undefined;
      const build = buildProbe?.code === 0 ? parseBuild(buildProbe.stdout) : undefined;
      if (build && (!state.buildId || state.buildId !== build.id))
        return jsonResult({
          ok: false,
          reason:
            "Build status does not match recorded build ID. Use unity_build_windows for a fresh build.",
        });
      const facts = await collectFacts({
        projectPath,
        expectedEditorVersion: editorVersion,
        scenePath: stringValue(params.scenePath),
        scriptPath: stringValue(params.scriptPath),
        screenshotPath: stringValue(params.screenshotPath),
        beforeScreenshot: stringValue(params.beforeScreenshot),
        afterScreenshot: stringValue(params.afterScreenshot),
        exePath: state.buildPath,
        buildResult: build?.result,
        buildId: build?.id ?? state.buildId,
        compilationFailed: compile?.failed,
        compileErrors: compile?.errors,
      });
      const result = advance(
        state,
        {
          stage: stage as Parameters<typeof advance>[1]["stage"],
          scenePath: stringValue(params.scenePath),
          scriptPath: stringValue(params.scriptPath),
          screenshotPath: stringValue(params.screenshotPath),
          beforeScreenshot: stringValue(params.beforeScreenshot),
          afterScreenshot: stringValue(params.afterScreenshot),
          scoreBefore: numberValue(params.scoreBefore),
          scoreAfter: numberValue(params.scoreAfter),
          passed: typeof params.passed === "boolean" ? params.passed : undefined,
          defect: stringValue(params.defect),
        },
        facts,
      );
      await saveState(result.state);
      if (result.ok && result.wake) {
        await wakeFor(api, result.state, result.wake, result.reason);
      }
      return jsonResult({
        ok: result.ok,
        stage: result.state.stage,
        reason: result.reason,
        state: publicState(result.state),
      });
    },
  };
}

function createProjectTool(editorVersion: string) {
  return {
    name: "unity_create_project",
    label: "Create Unity project",
    description:
      "Create a local Unity project. outputDir is the parent directory, normally D:\\Projects, never an existing Unity project. The command uses --no-cloud and does not delete an existing folder. If the project already exists, do not call this tool again.",
    parameters: Type.Object(
      {
        name: Type.String(),
        outputDir: Type.String(),
        editorVersion: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const name = stringValue(params.name)?.trim();
      const outputDir = stringValue(params.outputDir);
      if (!name || name.includes("..") || /[\\/]/.test(name) || !outputDir) {
        return jsonResult({
          ok: false,
          reason: "name must be a single folder name and outputDir must be the parent directory.",
        });
      }
      const version = stringValue(params.editorVersion) ?? editorVersion;
      const projectPath = path.join(path.resolve(outputDir), name);
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "outputDir must stay under D:\\Projects." });
      }
      const enclosing = await enclosingUnityProject(path.resolve(outputDir));
      if (enclosing) {
        return jsonResult({
          ok: false,
          reason: `outputDir is inside an existing Unity project: ${enclosing}. Use that project. outputDir must be the parent, normally D:\\Projects.`,
        });
      }
      if (await fileExists(projectPath)) {
        return jsonResult({ ok: false, reason: `Project already exists: ${projectPath}` });
      }
      const created = await runCommand(
        "unity",
        [
          "--non-interactive",
          "projects",
          "create",
          name,
          "--output-dir",
          path.resolve(outputDir),
          "--template",
          "2d",
          "--editor-version",
          version,
          "--install-editor",
          "--module",
          "Desktop",
          "--accept-eula",
          "--no-cloud",
          "--format",
          "json",
        ],
        600_000,
      );
      if (created.code !== 0 || !(await fileExists(projectPath))) {
        return jsonResult({ ok: false, reason: trim(`${created.stdout}\n${created.stderr}`) });
      }
      if (!(await gitOk(projectPath))) {
        await runCommand("git", ["-C", projectPath, "init", "-b", "main"], 20_000);
      }
      await ensureIgnore(projectPath);
      return jsonResult({ ok: true, projectPath, editorVersion: version });
    },
  };
}

function executeScriptTool() {
  return {
    name: "unity_execute_script",
    label: "Execute Unity script",
    description:
      "Run C# in the Unity Editor by writing it to a file outside Assets and calling script eval --file. Do not pass inline quoted code.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        code: Type.String(),
        timeoutSeconds: Type.Optional(Type.Number()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const code = stringValue(params.code);
      if (!code) {
        return jsonResult({ ok: false, reason: "code is required" });
      }
      const timeout = Math.min(Math.max(numberValue(params.timeoutSeconds) ?? 120, 5), 600);
      const dir = path.join(projectPath, ".openclaw", "eval");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "run.cs");
      await writeFile(file, code, "utf8");
      const relative = path.relative(projectPath, file);
      const result = await unity(
        projectPath,
        ["script", "eval", "--file", relative, "--timeout", String(timeout)],
        timeout * 1000 + 10_000,
      );
      return jsonResult({
        ok: result.code === 0,
        output: trim(`${result.stdout}\n${result.stderr}`),
      });
    },
  };
}

function buildWindowsTool() {
  return {
    name: "unity_build_windows",
    label: "Build Windows player",
    description:
      "Build a StandaloneWindows64 player. Success requires result Succeeded, a non-empty exe, and the matching _Data directory. Compiler errors are returned and the build is not started.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        outputExe: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const state = await loadState(projectPath);
      const compileStatus = await unity(projectPath, ["script", "recompile_status"], 30_000);
      const compile = parseCompile(compileStatus.stdout);
      if (compileStatus.code !== 0 || compile.failed) {
        state.compileVerified = false;
        state.lastError = compile.errors.join("; ");
        await saveState(state);
        return jsonResult({
          ok: false,
          errors: compile.errors,
          reason: "Compilation is not clean.",
        });
      }
      Object.assign(state, clearAfterCompile(state));
      const outputExe = resolveInside(
        projectPath,
        stringValue(params.outputExe) ??
          path.join("Builds", `Windows-${Date.now()}`, `${path.basename(projectPath)}.exe`),
      );
      if (!outputExe || !outputExe.toLowerCase().endsWith(".exe"))
        return jsonResult({
          ok: false,
          reason: "outputExe must be inside project and end in .exe",
        });
      if ((await fileExists(outputExe)) || (await fileExists(dataDirForExe(outputExe))))
        return jsonResult({
          ok: false,
          reason: "Use a fresh output folder, never overwrite the previous build.",
        });
      state.buildVerified = false;
      state.qaVerified = false;
      state.buildPath = outputExe;
      state.buildId = undefined;
      state.exeSha256 = undefined;
      await saveState(state);
      await mkdir(path.dirname(outputExe), { recursive: true });
      const startHead = await gitHead(projectPath);
      const startDirty = await gitDirty(projectPath);
      const built = await unity(
        projectPath,
        [
          "build",
          "run",
          "--target",
          "StandaloneWindows64",
          "--output-path",
          outputExe,
          "--confirm",
          "true",
        ],
        600_000,
      );
      let status = parseBuild((await unity(projectPath, ["build", "status"], 30_000)).stdout);
      const deadline = Date.now() + 120_000;
      while (
        (!status.result || /running|queued|progress/i.test(status.result)) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 15000));
        status = parseBuild((await unity(projectPath, ["build", "status"], 30_000)).stdout);
      }
      const statusText = `${built.stdout}\nresult: ${status.result ?? "missing"} id: ${status.id ?? "none"}`;
      const exeOk = await fileExists(outputExe);
      const exeSize = exeOk ? ((await stat(outputExe).catch(() => undefined))?.size ?? 0) : 0;
      const dataOk = await fileExists(dataDirForExe(outputExe));
      state.buildPath = outputExe;
      state.buildId = status.id;
      const ok =
        built.code === 0 && status.result === "Succeeded" && exeOk && exeSize > 0 && dataOk;
      const head = await gitHead(projectPath);
      state.buildVerified = Boolean(
        ok && head && head === startHead && !startDirty && !(await gitDirty(projectPath)),
      );
      if (state.buildVerified) {
        state.stage = "BUILD_VERIFIED";
        state.commitSha = head;
        state.exeSha256 = await sha256File(outputExe);
        state.recoveryPending = false;
      }
      await saveState(state);
      const checkpoint = path.join(projectPath, ".openclaw", "TASK_PROGRESS.md");
      const previous = await readFile(checkpoint, "utf8").catch(() => "");
      await writeFile(
        checkpoint,
        `${previous}\n## Build ${new Date().toISOString()}\nProject: ${projectPath}\nHEAD: ${head ?? "unknown"}\nBuild: ${outputExe}\nResult: ${status.result ?? "unknown"}; verified: ${state.buildVerified}\nNext: ${ok ? "Observe existing build against requested criteria" : "Inspect build log and fix only the cause"}\n`,
        "utf8",
      );
      return jsonResult({
        ok,
        result: status.result ?? "missing",
        buildId: status.id,
        outputExe,
        dataDir: dataDirForExe(outputExe),
        output: trim(statusText),
        reason: ok
          ? "Build succeeded. Give QA the exact outputExe and requested acceptance criteria."
          : "Build did not produce a verified player.",
      });
    },
  };
}

function inspectTool() {
  return {
    name: "workflow_inspect",
    label: "Inspect existing Unity work",
    description:
      "Read actual Git status and build evidence before reassigning implementation. After reviewing scene and launching existing build when available, provide recoveryNote describing what is still missing.",
    parameters: Type.Object({
      projectPath: Type.String(),
      recoveryNote: Type.Optional(Type.String()),
    }),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!(await canPersist(projectPath)))
        return jsonResult({ ok: false, reason: "Unknown Unity project" });
      const state = await loadState(projectPath);
      const status = await runCommand("git", ["-C", projectPath, "status", "--short"], 15000);
      const diff = await runCommand("git", ["-C", projectPath, "diff", "--stat"], 15000);
      const progressPath = path.join(projectPath, ".openclaw", "TASK_PROGRESS.md");
      const progress = await readFile(progressPath, "utf8").catch(() => "");
      const note = stringValue(params.recoveryNote);
      if (note && !status.code && !diff.code) {
        state.recoveryPending = false;
        await mkdir(path.dirname(progressPath), { recursive: true });
        await writeFile(
          progressPath,
          `${progress}\n\n## Recovery ${new Date().toISOString()}\n${note}\n`,
          "utf8",
        );
        await saveState(state);
      }
      return jsonResult({
        ok: status.code === 0 && diff.code === 0,
        recoveryRecorded: Boolean(note && !status.code && !diff.code),
        projectPath,
        head: await gitHead(projectPath),
        gitStatus: status.stdout || status.stderr,
        diff: diff.stdout,
        state: publicState(state),
        buildExists: Boolean(state.buildPath && (await fileExists(state.buildPath))),
        dataExists: Boolean(state.buildPath && (await fileExists(dataDirForExe(state.buildPath)))),
        progress: progress.slice(-5000),
        next: "Inspect scene and launch existing build before changing it; assign only missing criteria.",
      });
    },
  };
}
