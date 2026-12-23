import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { registerGameWindowSubjectResolver } from "openclaw/plugin-sdk/computer-use";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { prepareBuildTool } from "./src/build-preflight.js";
import { buildWindowsTool } from "./src/build-windows.js";
import { prepareDesktopExec } from "./src/desktop-win.js";
import { isUnityReadinessProbe, nodeShellProblem } from "./src/desktop.js";
import {
  developerRecoveryContext,
  reconcileChildList,
  terminalDeveloper,
  terminalQa,
  startDeveloperRun,
} from "./src/developer-recovery.js";
import {
  PINNED_EDITOR,
  explicitEditorVersionError,
  projectVersionError,
} from "./src/editor-version.js";
import { hasVisualCriteria } from "./src/evidence.js";
import { failureHint, immediateBlockReason, observeFailure } from "./src/failure-policy.js";
import {
  blockUnresolvedManager,
  developerFinalizationDecision,
  finalizationDecision,
  MANAGER_RECOVERY_LIMIT,
  recoveryInstruction,
} from "./src/finalization.js";
import { inspectTool } from "./src/inspect-tool.js";
import {
  bindSession,
  fileMtime,
  loadState,
  projectForSession,
  roleForAgent,
  saveState,
  workflowDir,
} from "./src/io.js";
import { knowledgeSearchTool } from "./src/knowledge-search.js";
import { developerRecipePointers, knowledgeAdvice } from "./src/knowledge.js";
import {
  clearFixedBlocks,
  clearAfterCompile,
  noteFailure,
  markDeveloperProgress,
  repeatBlockReason,
  spawnBlockReason,
  workflowNextInstruction,
} from "./src/logic.js";
import { managerBlockReason } from "./src/manager-policy.js";
import { observerPlanTool } from "./src/observer-plan.js";
import { findRegisteredPlayerWindow } from "./src/player-window.js";
import { isPaused, pauseAdmission, pausedProducts, productPaused } from "./src/product-pause.js";
import { registerWorkflowPrompt } from "./src/prompt-context.js";
import { recoverTool } from "./src/recover-tool.js";
import { admittedSpawnScope, spawnGate, spawnScopeNote } from "./src/spawn-scope.js";
import { studioPlatformTool } from "./src/studio-platform-tool.js";
import {
  canPersist,
  commandOf,
  isDeferredToolResult,
  mtimesFor,
  parseCompile,
  prepareSpawnTask,
  resolveProject,
  criteriaProductRoot,
  shellCommand,
  spawnOf,
  stringValue,
  textOf,
  wake,
} from "./src/support.js";
import { workflowAdvanceTool, createProjectTool, executeScriptTool } from "./src/tools.js";
import { managerWaitNudge, registerWatchdog } from "./src/watchdog.js";

export default definePluginEntry({
  id: "unity-workflow",
  name: "Unity Workflow",
  description:
    "Checks Unity game stages from files and CLI output, and stops repeated tool failures.",
  register(api) {
    registerGameWindowSubjectResolver(async (query) => {
      const projectPath = await projectForSession(query.sessionKey);
      if (!projectPath) {
        return undefined;
      }
      const state = await loadState(projectPath);
      if (!state.buildVerified || !state.buildPath || !state.exeSha256) {
        return undefined;
      }
      return await findRegisteredPlayerWindow(projectPath, state.buildPath, state.exeSha256);
    });
    registerWatchdog(api);
    api.registerTool((ctx) => workflowAdvanceTool(api, PINNED_EDITOR, ctx), {
      name: "workflow_advance",
    });
    api.registerTool(createProjectTool(), { name: "unity_create_project" });
    api.registerTool(executeScriptTool(), { name: "unity_execute_script" });
    api.registerTool(buildWindowsTool(), { name: "unity_build_windows" });
    api.registerTool((ctx) => prepareBuildTool(ctx), { name: "unity_prepare_build" });
    api.registerTool(observerPlanTool, { name: "observer_plan" });
    api.registerTool(studioPlatformTool, { name: "studio_platform" });
    api.registerTool(inspectTool(), { name: "workflow_inspect" });
    api.registerTool((ctx) => recoverTool(ctx), { name: "workflow_recover" });
    api.registerTool(knowledgeSearchTool(), { name: "unity_kb_search" });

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
      if (event.agentId === "qa") {
        const state = await loadState(projectPath);
        state.qaRunId = event.runId;
        state.qaDiagnostic =
          event.label === "studio-capability-qa" &&
          ctx.requesterSessionKey === state.managerSessionKey
            ? true
            : undefined;
        await saveState(state);
      }
      if (event.agentId === "developer") {
        const state = await loadState(projectPath);
        await saveState(startDeveloperRun(state, event.runId, Date.now()));
      }
    });
    api.on("subagent_ended", async (event) => {
      const projectPath = await projectForSession(event.targetSessionKey);
      if (!projectPath) return;
      const state = await loadState(projectPath);
      const released = terminalDeveloper(
        state,
        event.targetSessionKey,
        event.outcome ?? event.reason,
        event.runId,
      );
      await appendFile(
        path.join(workflowDir(projectPath), "AGENT_RUNS.md"),
        `\n- ${new Date(event.endedAt ?? Date.now()).toISOString()} END ${event.targetSessionKey} run=${event.runId ?? "unknown"} outcome=${event.outcome ?? event.reason}${released ? ` workOutcome=${released.lastDeveloperWorkOutcome}` : ""}\n`,
        "utf8",
      ).catch((error) =>
        api.logger.warn(`unity-workflow lifecycle receipt failed: ${String(error)}`),
      );
      if (released) {
        await saveState(released);
        // Core delivers the completion event; its technical status does not verify a build.
        if (released.lastDeveloperWorkOutcome === "INCOMPLETE") {
          api.logger.warn(
            `Unity Developer run ${event.runId} ended without verified build; work is INCOMPLETE.`,
          );
        }
      }
      if (
        state.qaSessionKey === event.targetSessionKey &&
        (!event.runId || !state.qaRunId || event.runId === state.qaRunId)
      ) {
        await saveState(terminalQa(state));
      }
    });

    api.on("before_agent_finalize", async (event, ctx) => {
      if (ctx.agentId !== "main" && ctx.agentId !== "developer") {
        return;
      }
      const project = await projectForSession(event.sessionKey ?? ctx.sessionKey);
      if (!project) {
        return;
      }
      if (await productPaused(project)) return;
      const state = await loadState(project);
      if (ctx.agentId === "developer") {
        if (state.developerSessionKey !== (event.sessionKey ?? ctx.sessionKey)) {
          return;
        }
        return developerFinalizationDecision(
          state,
          event.messages ?? [],
          event.supportsFinalPresentation === true,
        );
      }
      if (state.managerSessionKey !== (event.sessionKey ?? ctx.sessionKey)) {
        return;
      }
      return finalizationDecision(
        state,
        event.lastAssistantMessage ?? "",
        event.supportsFinalPresentation === true,
      );
    });

    // Core cannot always revise a turn after a real side effect. Retry the
    // concrete next operation twice, then leave a durable, visible blocker.
    const silentWake = new Map<string, { signature: string; attempts: number }>();
    api.on("agent_end", async (event, ctx) => {
      if (ctx.agentId !== "main" || !ctx.sessionKey) {
        return;
      }
      const project = await projectForSession(ctx.sessionKey);
      if (!project) {
        return;
      }
      if (await productPaused(project)) {
        silentWake.delete(project);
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
        silentWake.delete(project);
        return;
      }
      const signature = `${ctx.sessionKey}:${state.stage}:${state.buildId}:${state.lastChildOutcome}:${state.lastError}:${state.developerLastActivity}`;
      const previous = silentWake.get(project);
      const attempts = previous?.signature === signature ? previous.attempts : 0;
      if (attempts >= MANAGER_RECOVERY_LIMIT) {
        if (!state.qaVerified && state.stage !== "BLOCKED") {
          const blocked = blockUnresolvedManager(state);
          await saveState(blocked);
          api.logger.warn(`Unity workflow ${project}: ${blocked.blockedReason}`);
          await appendFile(
            path.join(workflowDir(project), "RECOVERY_HISTORY.md"),
            `\n## Recovery exhausted ${new Date().toISOString()}\n${blocked.blockedReason}\n`,
            "utf8",
          );
        }
        return;
      }
      if (await wake(api, ctx.sessionKey, instruction)) {
        silentWake.set(project, { signature, attempts: attempts + 1 });
      } else {
        api.logger.warn(`Unity workflow recovery could not schedule ${ctx.sessionKey}.`);
      }
    });

    const boundSessions = new Set<string>();
    registerWorkflowPrompt(api, boundSessions);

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
      if (text.includes("Unity KB automatic retrieval")) return;
      const advice =
        failure || message.isError ? knowledgeAdvice((failure?.code ?? "") + "\n" + text) : "";
      if (!failure && !advice) return;
      if (advice)
        api.logger.info(
          `unity-workflow KB auto-retrieval: ${failure?.code ?? "tool error"}; ${advice.match(/^Source: .+$/gm)?.join(", ")}`,
        );
      if (!advice && (text.includes("Unity recovery hint:") || text.includes('"hint":'))) return;
      return {
        message: {
          ...message,
          content: [
            ...message.content,
            {
              type: "text" as const,
              text: [failure ? `Unity recovery hint: ${failureHint(failure.code)}` : "", advice]
                .filter(Boolean)
                .join("\n\n"),
            },
          ],
        },
      };
    });
    const managerWaitNotified = new Map<string, string>();
    api.on("before_tool_call", async (event, ctx) => {
      try {
        let assigned = await projectForSession(ctx.sessionKey);
        const command = commandOf(event.toolName, event.params);
        const candidate = await resolveProject(
          event.toolName,
          event.params,
          command,
          ctx.sessionKey,
        );
        try {
          const paused = await pausedProducts();
          const reason = await pauseAdmission({
            tool: event.toolName,
            params: event.params,
            projects: [assigned, candidate, criteriaProductRoot(event.toolName, event.params)],
            paused,
            lookup: projectForSession,
          });
          if (reason) return { block: true, blockReason: reason };
          if (isPaused(assigned, paused) || isPaused(candidate, paused)) return;
        } catch (error) {
          return { block: true, blockReason: `Cannot verify product pause: ${String(error)}` };
        }
        if (ctx.agentId === "main") {
          if (!assigned && ctx.sessionKey) {
            assigned = criteriaProductRoot(event.toolName, event.params);
            if (assigned) await bindSession(ctx.sessionKey, assigned, "manager");
          }
          const managerState = assigned ? await loadState(assigned) : undefined;
          const reason =
            managerBlockReason(event.toolName, event.params, managerState) ??
            (managerState &&
              managerWaitNudge(
                event.toolName,
                event.params,
                managerState,
                managerWaitNotified,
                Date.now(),
              ));
          if (reason) return { block: true, blockReason: reason };
        }
        const shell = shellCommand(event.toolName, event.params);
        if (shell) {
          const immediate =
            immediateBlockReason(shell) ??
            explicitEditorVersionError(shell) ??
            (assigned && ctx.agentId === "developer"
              ? nodeShellProblem(event.toolName, event.params, shell)
              : undefined);
          if (immediate) {
            return { block: true, blockReason: immediate };
          }
        }
        const located = candidate ?? assigned;
        if (
          assigned &&
          located &&
          path.resolve(assigned).toLowerCase() !== path.resolve(located).toLowerCase()
        ) {
          return {
            block: true,
            blockReason: `Assigned project is ${assigned}; do not switch to ${located}.`,
          };
        }
        if (
          shell &&
          located &&
          /\bunity(?:\.exe)?\b.*(?:projects\s+open|command|projectPath)/i.test(shell) &&
          (await canPersist(located))
        ) {
          const reason = await projectVersionError(located);
          if (reason) return { block: true, blockReason: reason };
        }
        const desktop = await prepareDesktopExec(
          shell,
          event.toolName,
          event.params,
          Boolean(assigned && ctx.agentId === "developer"),
          async () => (await api.runtime.nodes.list({ connected: true })).nodes,
        );
        if (desktop.blockReason) return { block: true, blockReason: desktop.blockReason };
        const allow = () => (desktop.params ? { params: desktop.params } : undefined);
        const projectPath = located && (await canPersist(located)) ? located : undefined;
        if (projectPath && ctx.sessionKey && !assigned) {
          const role = roleForAgent(ctx.agentId);
          if (role) {
            await bindSession(ctx.sessionKey, projectPath, role);
            boundSessions.add(ctx.sessionKey);
          }
        }
        const spawn = spawnOf(event.toolName, event.params);
        if (spawn) {
          const spawnProject = located;
          if (ctx.agentId === "main" && spawnProject && !projectPath && spawn.agentId === "qa") {
            return {
              block: true,
              blockReason: "Developer must initialize the assigned project before QA.",
            };
          }
          const stateForSpawn = spawnProject ? await loadState(spawnProject) : undefined;
          if (
            stateForSpawn &&
            ctx.agentId === "main" &&
            ctx.sessionKey &&
            !stateForSpawn.managerSessionKey
          ) {
            stateForSpawn.managerSessionKey = ctx.sessionKey;
            await saveState(stateForSpawn);
          }
          if (
            spawn.label === "studio-capability-qa" &&
            (spawn.agentId !== "qa" ||
              !stateForSpawn?.managerSessionKey ||
              ctx.agentId !== "main" ||
              ctx.sessionKey !== stateForSpawn.managerSessionKey)
          ) {
            return {
              block: true,
              blockReason: "Diagnostic QA requires the exact assigned product Manager.",
            };
          }
          // Reconcile persisted status as well as hooks; this also repairs bindings
          // left over after a Gateway restart or a lost terminal event.
          for (const role of ["developer", "qa"] as const) {
            const key = stateForSpawn?.[`${role}SessionKey`];
            if (!key || !stateForSpawn) {
              continue;
            }
            try {
              const entry = await api.runtime.agent.session.getSessionEntryAsync({
                agentId: role,
                sessionKey: key,
                readConsistency: "latest",
              });
              if (
                entry?.status &&
                ["done", "failed", "interrupted", "killed", "timeout"].includes(entry.status)
              ) {
                Object.assign(
                  stateForSpawn,
                  role === "qa"
                    ? terminalQa(stateForSpawn)
                    : terminalDeveloper(stateForSpawn, key, entry.status),
                );
                await saveState(stateForSpawn);
              }
            } catch {
              /* unknown status: keep binding and ask manager to inspect */
            }
          }
          const spawnGateDecision = spawnGate(stateForSpawn, spawn.agentId, spawn.task);
          if (stateForSpawn && spawnGateDecision?.kind === "blocked-stage") {
            return { block: true, blockReason: workflowNextInstruction(stateForSpawn) };
          }
          if (spawn.agentId === "qa" && !stateForSpawn?.buildVerified) {
            return {
              block: true,
              blockReason:
                "BUILD_NOT_VERIFIED: Developer must register a verified build before independent QA.",
            };
          }
          if (spawnGateDecision?.kind === "guard") {
            return { block: true, blockReason: spawnGateDecision.reason };
          }
          // Honest scope restriction for non-build runs admitted under the
          // verified-build or QA-infrastructure guards (REL-3.1 guard-deadlock fix).
          const admittedScope = admittedSpawnScope(stateForSpawn, spawn.agentId, spawn.task);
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
          if (
            stateForSpawn?.recoveryPending &&
            !stateForSpawn.recoveryReviewed &&
            spawn.agentId === "developer"
          ) {
            return {
              block: true,
              blockReason:
                'Previous developer ended. Call dispatch_action {id: "workflow_inspect", args: {projectPath: assignedRoot}}. If no build exists, inspection records recovery automatically; then spawn developer with only missing work. If a build exists, inspect it and supply recoveryNote. Do not implement it yourself.',
            };
          }
          if (spawnProject && spawn.task && ["developer", "qa"].includes(spawn.agentId ?? "")) {
            const docs = workflowDir(spawnProject);
            const context = `Assigned product root: ${spawnProject}. Developer owns physical project initialization if absent (unity_create_project with exact name and parent). Studio is instructions only. Read ${path.join(docs, "ACCEPTANCE_CRITERIA.md")} and ${path.join(docs, "TASK_PROGRESS.md")}; inspect existing work first. ${spawn.agentId === "qa" ? `Test exact recorded build ${stateForSpawn?.buildPath ?? "none"} (buildId ${stateForSpawn?.buildId ?? "none"}); on FAIL call workflow_advance stage QA_FAILED with buildId, defect and playerLog (fresh error excerpt or explicit reason unavailable).` : stateForSpawn?.qaFailed ? "Read the fresh QA Player.log and diagnose the concrete cause before rebuilding." : ""}`;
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
            const task = prepareSpawnTask(
              spawn.task,
              [
                context,
                spawn.label === "studio-capability-qa"
                  ? "DIAGNOSTIC ONLY: report capability evidence to Manager; do not call workflow_advance or record a product verdict. Existing grant and build restrictions apply."
                  : "",
                spawnScopeNote(admittedScope) ?? "",
                spawn.agentId === "qa" && stateForSpawn?.lastEditorFrame
                  ? `Reference Game View for this build: ${path.resolve(spawnProject, stateForSpawn.lastEditorFrame)} (native size: ${stateForSpawn.editorViewport ?? "read PNG dimensions"}).`
                  : "",
                stateForSpawn?.managerRecovery?.checkpoint === stateForSpawn?.stage &&
                stateForSpawn?.managerRecovery?.attempts.at(-1)
                  ? `Manager recovery plan: ${JSON.stringify(stateForSpawn.managerRecovery.attempts.at(-1))}. Follow this changed strategy; do not repeat the prior failure.`
                  : "",
                spawn.agentId === "developer"
                  ? developerRecipePointers(stateForSpawn, hasVisualCriteria(criteria))
                  : "",
                spawn.agentId === "developer"
                  ? "Use the acceptance viewport (default 1280x720). Set a fixed Game View and matching standalone PlayerSettings window size before building. Check the actual Game View pixel dimensions, save an unscaled PNG. For a returned visual defect, also launch the rebuilt EXE at that viewport and check the reported region before handing it to independent QA. At each visual check record workflow_advance EDITOR_VERIFIED with scenePath and screenshotPath. For an incomplete frame send passed=false and defect immediately. On success describe every visible criterion in visualEvidence."
                  : "Read D:/Projects/unity-game-studio/workflows/windows-game-qa/SKILL.md. Use its repo launcher with -ReferenceFrame set to the absolute verified Game View PNG when available. After a successful verdict stop your player and run the documented project-specific Editor cleanup. Launch with -OutDir <project>/Logs/QA. For static criteria use only launcher and view_image; no computer or file.fetch needed. For interactive criteria the owner game-window grant allows computer list_windows, bring_to_front, get_window_state, left_click, right_click, left_click_drag, type, and key on the registered player window only. right_click and left_click_drag do not hold a button. Check the current node capability and owner grant before using sustained input. Unsupported or denied input is BLOCKED, not a product defect. Launch before checking focus. Focus that windowRef and inspect a fresh observation before input. Never close unrelated windows. After splash use -Action capture -ManifestPath on the same node, inspect returned PNG; submit its path as beforeScreenshot (not the sidecar). On tooling failure report BLOCKED, not QA_FAILED.",
                "For interactive criteria, record EDITOR_VERIFIED on committed source with scenePath, screenshotPath, beforeScreenshot, afterScreenshot and interactionEvidence before build. QA report exact buildId; use stage QA_FAILED for a negative verdict. Consult the shared KB before implementation and record hypotheses and results.",
                spawn.agentId === "developer" ? developerRecoveryContext(stateForSpawn) : "",
                spawn.agentId === "developer"
                  ? `For prior attempts read ${path.join(docs, "RECOVERY_HISTORY.md")} if needed.`
                  : "",
              ]
                .filter(Boolean)
                .join("\n"),
            );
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
        // Explicit recovery owns the blocker; do not auto-clear it in the admission hook.
        const action =
          event.toolName === "dispatch_action"
            ? stringValue(event.params.id)?.split(/[:/]/).at(-1)
            : event.toolName;
        if (action === "workflow_recover" || action === "workflow_inspect") {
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
          if (role && !(await projectForSession(ctx.sessionKey)) && (await canPersist(created))) {
            await bindSession(ctx.sessionKey, created, role);
          }
        }
      }
      const command = commandOf(event.toolName, event.params);
      const located = await resolveProject(event.toolName, event.params, command, ctx.sessionKey);
      const projectPath =
        located && (await canPersist(located)) ? located : await projectForSession(ctx.sessionKey);
      if (
        !projectPath ||
        event.toolName === "workflow_advance" ||
        (await productPaused(projectPath))
      ) {
        return;
      }
      if (
        ctx.agentId === "main" &&
        !event.error &&
        (event.toolName === "subagents" ||
          (event.toolName === "dispatch_action" &&
            /(?:^|[:/])subagents$/.test(stringValue(event.params.id) ?? "")))
      ) {
        const state = await loadState(projectPath);
        const released = reconcileChildList(state, event.result);
        if (released) await saveState(released);
      }
      const text = `${textOf(event.result)}\n${event.error ?? ""}`;
      if (
        ctx.agentId === "developer" &&
        !isUnityReadinessProbe(shellCommand(event.toolName, event.params) ?? "")
      ) {
        const state = await loadState(projectPath);
        if (state.developerSessionKey === ctx.sessionKey) {
          state.developerLastActivity = new Date().toISOString();
          if (event.toolName === "view_image" && !event.error && /loaded .*image/i.test(text)) {
            const frame = stringValue(event.params.path);
            if (frame) {
              state.lastEditorFrame = frame;
            }
          }
          const created =
            /(?:^|:)unity_create_project$/.test(event.toolName) ||
            (event.toolName === "dispatch_action" &&
              /(?:^|:)unity_create_project$/.test(stringValue(event.params.id) ?? ""));
          await saveState(
            created && !event.error && /"ok"\s*:\s*true/.test(text)
              ? markDeveloperProgress(state, "project")
              : state,
          );
        }
      }
      // Only actual execution output can produce a compiler diagnostic, not file reads/writes.
      const executedShell = shellCommand(event.toolName, event.params);
      if (
        executedShell &&
        !/\bunity(?:\.exe)?\b.*(?:command|recompile|build run|script eval|test run|projects create)/i.test(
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
        await saveState(
          markDeveloperProgress(clearAfterCompile(await loadState(projectPath)), "compiled"),
        );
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
        await appendFile(
          path.join(workflowDir(projectPath), "RECOVERY_HISTORY.md"),
          `\n## Repeated failure ${new Date().toISOString()}\n${noted.state.blockedReason}\n${failureHint(failure.code)}\n`,
          "utf8",
        ).catch((error) => api.logger.warn(`Unity recovery history failed: ${String(error)}`));
        await wake(
          api,
          noted.state.managerSessionKey,
          `${noted.state.blockedReason ?? "A repeated Unity failure was blocked."} ${failureHint(failure.code)} Review and reassign only missing work.`,
        );
      }
    });
  },
});
