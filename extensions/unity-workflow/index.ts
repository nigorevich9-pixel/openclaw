import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { readUnityDesktop, stopUnityProcesses } from "./src/desktop-win.js";
import { decideUnityDesktop, unityWaitExhaustedNote } from "./src/desktop.js";
import { finalizationDecision, recoveryInstruction } from "./src/finalization.js";
import {
  bindSession,
  fileMtime,
  loadState,
  projectForSession,
  rememberSessionProject,
  roleForAgent,
  saveState,
  workflowDir,
} from "./src/io.js";
import {
  clearFixedBlocks,
  clearAfterCompile,
  immediateBlockReason,
  failureHint,
  operationOf,
  noteFailure,
  observeFailure,
  repeatBlockReason,
  spawnBlockReason,
  stateSummary,
} from "./src/logic.js";
import {
  canPersist,
  commandOf,
  isDeferredToolResult,
  mtimesFor,
  parseCompile,
  prepareSpawnTask,
  resolveProject,
  requestedUnityRoot,
  shellCommand,
  spawnOf,
  stringValue,
  textOf,
  wake,
} from "./src/support.js";
import {
  workflowAdvanceTool,
  createProjectTool,
  executeScriptTool,
  buildWindowsTool,
  inspectTool,
} from "./src/tools.js";

const DEFAULT_EDITOR = "6000.6.7f1";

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
      await appendFile(
        path.join(workflowDir(projectPath), "AGENT_RUNS.md"),
        `\n- ${new Date().toISOString()} START ${event.agentId} ${event.childSessionKey} run=${event.runId}\n`,
        "utf8",
      ).catch((error) =>
        api.logger.warn(`unity-workflow lifecycle receipt failed: ${String(error)}`),
      );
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
      await appendFile(
        path.join(workflowDir(projectPath), "AGENT_RUNS.md"),
        `\n- ${new Date(event.endedAt ?? Date.now()).toISOString()} END ${event.targetSessionKey} run=${event.runId ?? "unknown"} outcome=${event.outcome ?? event.reason}\n`,
        "utf8",
      ).catch((error) =>
        api.logger.warn(`unity-workflow lifecycle receipt failed: ${String(error)}`),
      );
      if (
        state.developerSessionKey === event.targetSessionKey &&
        (!event.runId || !state.developerRunId || event.runId === state.developerRunId)
      ) {
        state.developerSessionKey = undefined;
        state.developerSpawned = false;
        state.developerRunId = undefined;
        state.lastChildOutcome = event.outcome ?? event.reason;
        state.recoveryPending = !state.buildVerified;
        await saveState(state);
        // Core delivers the completion event; the next prompt requires reconciliation.
      }
      if (state.qaSessionKey === event.targetSessionKey) {
        state.qaSessionKey = undefined;
        await saveState(state);
      }
    });

    api.on("before_agent_finalize", async (event, ctx) => {
      if (ctx.agentId !== "main") {
        return;
      }
      const project = await projectForSession(event.sessionKey ?? ctx.sessionKey);
      if (!project || !(await canPersist(project))) {
        return;
      }
      const state = await loadState(project);
      if (state.managerSessionKey !== (event.sessionKey ?? ctx.sessionKey)) {
        return;
      }
      return finalizationDecision(
        state,
        event.lastAssistantMessage ?? "",
        event.supportsFinalPresentation === true,
      );
    });

    // Core can skip finalize hooks for NO_REPLY; recover once per unchanged workflow state.
    const silentWake = new Map<string, string>();
    api.on("agent_end", async (event, ctx) => {
      if (ctx.agentId !== "main" || !ctx.sessionKey) {
        return;
      }
      const project = await projectForSession(ctx.sessionKey);
      if (!project || !(await canPersist(project))) {
        return;
      }
      const state = await loadState(project);
      if (state.managerSessionKey !== ctx.sessionKey) {
        return;
      }
      const last = event.messages.findLast(
        (message) =>
          message &&
          typeof message === "object" &&
          "role" in message &&
          message.role === "assistant",
      );
      const instruction = recoveryInstruction(state, textOf(last).trim(), event.success);
      if (!instruction) {
        return;
      }
      const signature = `${state.stage}:${state.buildId}:${state.lastChildOutcome}:${state.lastError}:${state.developerLastActivity}`;
      if (silentWake.get(project) === signature) {
        return;
      }
      silentWake.set(project, signature);
      await wake(api, ctx.sessionKey, instruction, 30_000);
    });

    const boundSessions = new Set<string>();
    api.on("before_prompt_build", async (event, ctx) => {
      let projectPath = await projectForSession(ctx.sessionKey);
      if (!projectPath && ctx.agentId === "main" && ctx.sessionKey) {
        projectPath = requestedUnityRoot(event.currentUserMessage ?? "");
        if (projectPath) {
          await rememberSessionProject(ctx.sessionKey, projectPath);
          await mkdir(workflowDir(projectPath), { recursive: true });
        }
      }
      if (projectPath && ctx.sessionKey) boundSessions.add(ctx.sessionKey);
      const state = projectPath ? await loadState(projectPath) : undefined;
      const note = unityWaitExhaustedNote(
        `${event.prompt ?? ""}\n${event.currentUserMessage ?? ""}`,
      );
      const progress = projectPath
        ? await readFile(path.join(workflowDir(projectPath), "TASK_PROGRESS.md"), "utf8").catch(
            () => "",
          )
        : "";
      return {
        prependContext: [
          projectPath
            ? `Workflow documentation: ${workflowDir(projectPath)}. Write acceptance criteria there, never create the product directory before unity_create_project. TASK_PROGRESS.md is current notes only; machine state overrides all history.`
            : "",
          stateSummary(state),
          note,
          progress.slice(-5000),
        ]
          .filter(Boolean)
          .join("\n\n"),
      };
    });

    const countedCalls = new Set<string>();
    api.on("tool_result_persist", (event, ctx) => {
      if (
        event.isSynthetic ||
        !ctx.sessionKey ||
        !boundSessions.has(ctx.sessionKey) ||
        !["main", "developer", "qa"].includes(ctx.agentId ?? "")
      )
        return;
      if (
        !/^(exec|process|dispatch_action|unity_.*|computer|sessions_spawn)$/.test(
          event.toolName ?? "",
        )
      )
        return;
      const message = event.message;
      if (message.role !== "toolResult" || !Array.isArray(message.content)) return;
      const text = textOf(message);
      const failure = observeFailure(event.toolName ?? "tool", text);
      if (!failure || text.includes("Unity recovery hint:") || text.includes('"hint":')) return;
      return {
        message: {
          ...message,
          content: [
            ...message.content,
            { type: "text" as const, text: `Unity recovery hint: ${failureHint(failure.code)}` },
          ],
        },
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
          located &&
          existingBinding &&
          path.resolve(existingBinding).toLowerCase() !== path.resolve(located).toLowerCase()
        ) {
          return {
            block: true,
            blockReason: `Assigned project is ${existingBinding}; do not switch to ${located}.`,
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
            boundSessions.add(ctx.sessionKey);
          }
        }
        const spawn = spawnOf(event.toolName, event.params);
        if (spawn) {
          if (
            ctx.agentId === "main" &&
            !projectPath &&
            ["developer", "qa"].includes(spawn.agentId ?? "")
          ) {
            return {
              block: true,
              blockReason: `Initialize the requested product before spawning. Example dispatch_action ${JSON.stringify({ id: "unity_create_project", args: { name: path.basename(located ?? "my-game"), outputDir: path.dirname(located ?? "D:/Projects/my-game") } })}. Never choose an alternate root.`,
            };
          }
          const stateForSpawn = projectPath ? await loadState(projectPath) : undefined;
          if (
            stateForSpawn &&
            projectPath &&
            ctx.agentId === "main" &&
            ctx.sessionKey &&
            !stateForSpawn.managerSessionKey
          ) {
            stateForSpawn.managerSessionKey = ctx.sessionKey;
            await saveState(stateForSpawn);
          }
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
                stateForSpawn.recoveryPending = !stateForSpawn.buildVerified;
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
          if (spawn.agentId === "qa" && stateForSpawn?.qaSessionKey) {
            return {
              block: true,
              blockReason: "QA already active; wait for its completion. Use subagents list.",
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
                'Previous developer ended. Call dispatch_action {id: "workflow_inspect", args: {projectPath: assignedRoot}}. If no build exists, inspection records recovery automatically; then spawn developer with only missing work. If a build exists, inspect it and supply recoveryNote. Do not implement it yourself.',
            };
          }
          if (projectPath && spawn.task && ["developer", "qa"].includes(spawn.agentId ?? "")) {
            const docs = workflowDir(projectPath);
            const context = `Assigned product root: ${projectPath}. Studio is instructions only. Read ${path.join(docs, "ACCEPTANCE_CRITERIA.md")} and ${path.join(docs, "TASK_PROGRESS.md")}; inspect existing work first. ${spawn.agentId === "qa" ? `Test exact recorded build ${stateForSpawn?.buildPath ?? "none"}; on FAIL call workflow_advance with defect and playerLog (fresh error excerpt or explicit reason unavailable).` : stateForSpawn?.qaFailed ? "Read the fresh QA Player.log and diagnose the concrete cause before rebuilding." : ""}`;
            const criteria = await readFile(
              path.join(docs, "ACCEPTANCE_CRITERIA.md"),
              "utf8",
            ).catch(() => "");
            if (!criteria.trim()) {
              return {
                block: true,
                blockReason: `Write ${path.join(docs, "ACCEPTANCE_CRITERIA.md")} before spawning. Then sessions_spawn ${JSON.stringify({ agentId: spawn.agentId, mode: "run", task: "Implement or verify the assigned acceptance criteria" })}.`,
              };
            }
            const task = prepareSpawnTask(spawn.task, context);
            if (event.toolName === "sessions_spawn") {
              const { message: _message, ...params } = event.params;
              return { params: { ...params, task } };
            }
            const key = event.params.args ? "args" : "arguments";
            const { message: _message, ...args } = event.params[key] as Record<string, unknown>;
            return {
              params: {
                ...event.params,
                [key]: { ...args, task },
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
        const op = operationOf(shell ? "exec" : event.toolName, shell ?? command);
        if (
          ctx.agentId === "main" &&
          (state.recoveryPending ||
            ["error", "failed", "timeout", "interrupted", "killed"].includes(
              state.lastChildOutcome ?? "",
            )) &&
          ["script_eval", "build", "recompile"].includes(op)
        ) {
          return {
            block: true,
            blockReason:
              "Manager recovery: call workflow_inspect and reassign missing implementation to Developer. Do not take over Unity coding.",
          };
        }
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
        !/\bunity(?:\.exe)?\b.*(?:recompile|build run|script eval|test run|projects create)/i.test(
          executedShell,
        )
      )
        return;
      if (
        !executedShell &&
        !/^(unity_execute_script|unity_build_windows|unity_create_project)$/.test(event.toolName) &&
        !(
          event.toolName === "dispatch_action" &&
          /(?:^|:)unity_(?:execute_script|build_windows|create_project)$/.test(
            stringValue(event.params.id) ?? "",
          )
        )
      )
        return;
      if (
        /script recompile_status/i.test(executedShell ?? command) &&
        !event.error &&
        !parseCompile(text).failed
      ) {
        await saveState(clearAfterCompile(await loadState(projectPath)));
        return;
      }
      if (event.toolName === "dispatch_action" && isDeferredToolResult(event.result)) return;
      const failure = observeFailure(
        executedShell ? "exec" : event.toolName,
        text,
        executedShell ?? command,
      );
      if (!failure) {
        return;
      }
      // Direct and deferred wrappers can report the same tool call. Count once.
      const callId = event.toolCallId ?? ctx.toolCallId;
      if (callId) {
        const key = `${ctx.sessionKey ?? ""}:${event.runId ?? ctx.runId ?? ""}:${callId}:${failure.code}`;
        if (countedCalls.has(key)) return;
        countedCalls.add(key);
        if (countedCalls.size > 2048) countedCalls.delete(countedCalls.values().next().value!);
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
          `${noted.state.blockedReason ?? "A repeated Unity failure was blocked."} ${failureHint(failure.code)} Review and reassign only missing work.`,
        );
      }
    });
  },
});
