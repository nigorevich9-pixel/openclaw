import type { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { loadState, readIndex } from "./io.js";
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
              if (
                !entry ||
                (entry.status &&
                  ["done", "failed", "interrupted", "killed", "timeout"].includes(entry.status))
              ) {
                continue;
              }
              const current = await loadState(project);
              if (
                stalledDeveloper(current, ctx.scheduler.now()) !== signature ||
                ctx.scheduler.signal.aborted
              ) {
                continue;
              }
              const message = `Unity watchdog: Developer ${state.developerSessionKey} for ${project} has not completed a tool or recorded activity for at least five minutes (last activity ${state.developerLastActivity}). Inspect the exact subagent, pending process and Unity desktop/Pipeline status. If actually stalled, stop that child and reconcile with workflow_inspect before reassigning only missing work. Do not implement the product yourself or start a duplicate Editor blindly.`;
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
