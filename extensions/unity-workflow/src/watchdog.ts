import type { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { terminalDeveloper } from "./developer-recovery.js";
import { loadState, readIndex, saveState } from "./io.js";
import type { WorkflowState } from "./logic.js";
import { wake } from "./support.js";

type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];
export const WATCHDOG_INTERVAL_MS = 30_000;
export const WATCHDOG_IDLE_MS = 300_000;

export function stalledDeveloper(state: WorkflowState, now: number): string | undefined {
  if (!state.managerSessionKey || !state.developerSessionKey || state.qaVerified) {
    return;
  }
  const last = Date.parse(state.developerLastActivity ?? "");
  if (!Number.isFinite(last) || now - last < WATCHDOG_IDLE_MS) {
    return;
  }
  return [
    state.managerSessionKey,
    state.developerSessionKey,
    state.developerRunId,
    state.developerLastActivity,
  ].join(":");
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
              const reason = `No Developer progress for five minutes (last activity ${state.developerLastActivity}). Check pending process and Unity desktop/Pipeline status.`;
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
              const message = `Unity watchdog: Developer ${state.developerSessionKey} for ${project}. ${reason} First run subagents list to obtain the exact runId and terminal status. If still active, ask that Developer to stop the pending command and change launch strategy; if unresponsive, cancel that exact run and list again. If killed or otherwise terminal, call workflow_inspect and spawn a replacement with only missing work and the stall context. Inspect existing processes before launching another Editor. Do not implement the product yourself.`;
              ctx.logger.warn(message);
              if (await wake(api, state.managerSessionKey, message)) {
                notified.set(project, signature);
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
