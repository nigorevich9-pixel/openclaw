import { appendFile } from "node:fs/promises";
import path from "node:path";
import type { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { terminalDeveloper } from "./developer-recovery.js";
import { loadState, readIndex, saveState, workflowDir } from "./io.js";
import type { WorkflowState } from "./logic.js";
import { nested, stringValue, wake } from "./support.js";

type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];
export const WATCHDOG_INTERVAL_MS = 30_000;
export const WATCHDOG_IDLE_MS = 300_000;
export const WATCHDOG_PROGRESS_MS = 600_000;

export function stalledDeveloper(state: WorkflowState, now: number): string | undefined {
  if (!state.managerSessionKey || !state.developerSessionKey || state.qaVerified) {
    return;
  }
  const last = Date.parse(state.developerLastActivity ?? "");
  const progress = Date.parse(state.developerLastProgress ?? "");
  const idle = Number.isFinite(last) && now - last >= WATCHDOG_IDLE_MS;
  const stagnant = Number.isFinite(progress) && now - progress >= WATCHDOG_PROGRESS_MS;
  if (!idle && !stagnant) return;
  return [
    state.managerSessionKey,
    state.developerSessionKey,
    state.developerRunId,
    stagnant ? "progress" : "idle",
    stagnant ? state.developerLastProgress : state.developerLastActivity,
  ].join(":");
}

// A queued wake may not interrupt a Manager busy-polling a child. Surface the same
// watchdog signal at its next wait call, once per unchanged stall.
export function managerWaitNudge(
  tool: string,
  params: Record<string, unknown>,
  state: WorkflowState,
  notified: Map<string, string>,
  now: number,
): string | undefined {
  const action = tool === "dispatch_action" ? stringValue(params.id)?.split(/[:/]/).at(-1) : tool;
  if (action !== "subagents" || (params.action ?? nested(params, "action")) !== "wait") return;
  const signature = stalledDeveloper(state, now);
  if (!signature) {
    notified.delete(state.projectPath);
    return;
  }
  if (notified.get(state.projectPath) === signature) return;
  notified.set(state.projectPath, signature);
  return "Unity watchdog: Developer has stalled. Before waiting again, inspect exact run with subagents list and sessions_history, check TASK_PROGRESS.md and request a changed diagnostic strategy. Cancel only that exact run if unresponsive; do not cancel a genuinely progressing build.";
}

export function registerWatchdog(api: Api): void {
  api.registerService({
    apiVersion: 2,
    id: "unity-workflow-watchdog",
    start(ctx) {
      const notified = new Map<string, string>();
      ctx.scheduler.schedule({
        id: "developer-idle",
        delayMs: WATCHDOG_INTERVAL_MS,
        everyMs: WATCHDOG_INTERVAL_MS,
        async run() {
          for (const project of new Set(Object.values(await readIndex()))) {
            if (ctx.scheduler.signal.aborted) {
              return;
            }
            try {
              const state = await loadState(project);
              const signature = stalledDeveloper(state, ctx.scheduler.now());
              if (!signature) {
                notified.delete(project);
                continue;
              }
              if (notified.get(project) === signature) {
                continue;
              }
              const entry = await api.runtime.agent.session.getSessionEntryAsync({
                agentId: "developer",
                sessionKey: state.developerSessionKey!,
                readConsistency: "latest",
              });
              const current = await loadState(project);
              if (
                stalledDeveloper(current, ctx.scheduler.now()) !== signature ||
                ctx.scheduler.signal.aborted
              ) {
                continue;
              }
              const reason = `Developer stalled: no tool activity for 5 minutes or no new verified milestone for 10 minutes. Last activity ${state.developerLastActivity}; last progress ${state.developerLastProgress}; milestones ${state.developerMilestones?.join(", ") ?? "none"}. Inspect actual evidence, pending process and fresh logs; do not cancel a genuinely progressing build.`;
              const terminal =
                entry?.status &&
                ["done", "failed", "interrupted", "killed", "timeout"].includes(entry.status)
                  ? terminalDeveloper(
                      current,
                      state.developerSessionKey!,
                      entry.status,
                      state.developerRunId,
                    )
                  : undefined;
              await saveState({ ...(terminal ?? current), developerStallReason: reason });
              const message = `Unity watchdog: Developer ${state.developerSessionKey} for ${project}. ${reason} First run subagents list to obtain the exact runId and terminal status. If still active, ask that Developer to stop the pending command and change diagnostic strategy (one hypothesis, evidence, targeted fix); if unresponsive, cancel that exact run and list again. If killed or otherwise terminal, call workflow_inspect and spawn a replacement with only missing work and the stall context. Inspect existing processes before launching another Editor. Do not implement the product yourself.`;
              ctx.logger.warn(message);
              if (await wake(api, state.managerSessionKey, message)) {
                notified.set(project, signature);
                await appendFile(
                  path.join(workflowDir(project), "RECOVERY_HISTORY.md"),
                  `\n## Watchdog ${new Date().toISOString()}\nRun: ${state.developerRunId ?? "unknown"}\n${reason}\n`,
                  "utf8",
                ).catch((error) =>
                  ctx.logger.warn(`Unity watchdog history failed: ${String(error)}`),
                );
              }
            } catch (error) {
              ctx.logger.warn(`Unity watchdog check failed for ${project}: ${String(error)}`);
            }
          }
        },
      });
    },
  });
}
