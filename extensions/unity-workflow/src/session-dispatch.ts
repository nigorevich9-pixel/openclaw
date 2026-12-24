// REL-3.1 stable IDs / sessions (studio spec REL-3-1-STABLE-IDS-SPEC.md,
// PD-approved 2026-12-23). Deterministic manager dispatch resolution.
//
// The single dispatch authority is the product's recorded state
// (managerSessionKey in unity-workflow.json). Inter-session sourceSession
// headers are provenance metadata and never a dispatch target. A missing,
// malformed or dead key is a fail-loud finding for the Product Director:
// never substitute agent:main:main, never use a label heuristic.

import type { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type { WorkflowState } from "./logic.js";

type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];

/** Recorded dashboard manager session key format (agent:<agentId>:dashboard:<uuid>). */
export const MANAGER_SESSION_KEY_PATTERN = /^agent:[a-z0-9-]+:dashboard:[0-9a-f-]{36}$/;

export type ManagerDispatchFindingCode =
  | "NO_MANAGER_SESSION_KEY"
  | "MALFORMED_MANAGER_SESSION_KEY"
  | "DEAD_MANAGER_SESSION_KEY";

export type ManagerDispatch =
  | { ok: true; sessionKey: string }
  | {
      ok: false;
      code: ManagerDispatchFindingCode;
      product: string;
      finding: string;
    };

export function isManagerSessionKey(key: string | undefined): boolean {
  return typeof key === "string" && MANAGER_SESSION_KEY_PATTERN.test(key);
}

/**
 * Resolve the manager dispatch key from recorded product state only.
 * The input is the workflow state; a message header, label or runId is
 * never an accepted source for the dispatch target.
 */
export function resolveManagerDispatch(
  state: Pick<WorkflowState, "projectPath" | "managerSessionKey">,
): ManagerDispatch {
  const key = state.managerSessionKey;
  if (!key) {
    return {
      ok: false,
      code: "NO_MANAGER_SESSION_KEY",
      product: state.projectPath,
      finding: `${state.projectPath}: no managerSessionKey recorded; manager dispatch refused. Never substitute agent:main:main or a label heuristic.`,
    };
  }
  if (!isManagerSessionKey(key)) {
    return {
      ok: false,
      code: "MALFORMED_MANAGER_SESSION_KEY",
      product: state.projectPath,
      finding: `${state.projectPath}: managerSessionKey "${key}" does not match agent:<agentId>:dashboard:<uuid>; dispatch refused as a fail-loud finding.`,
    };
  }
  return { ok: true, sessionKey: key };
}

/** Dispatch-time liveness probe: the session entry exists in the session store. */
export async function probeManagerSession(api: Api, sessionKey: string): Promise<boolean> {
  const agentId = sessionKey.match(/^agent:([^:]+):/)?.[1];
  if (!agentId) {
    return false;
  }
  try {
    const entry = await api.runtime.agent.session.getSessionEntryAsync({
      agentId,
      sessionKey,
      readConsistency: "latest",
    });
    return Boolean(entry);
  } catch {
    // An unprobeable session is not dispatchable; never guess an alternative target.
    return false;
  }
}

/** Deterministic dispatch gate: resolve from recorded state, then probe liveness. */
export async function resolveLiveManagerDispatch(
  api: Api,
  state: Pick<WorkflowState, "projectPath" | "managerSessionKey">,
): Promise<ManagerDispatch> {
  const resolved = resolveManagerDispatch(state);
  if (!resolved.ok) {
    return resolved;
  }
  if (!(await probeManagerSession(api, resolved.sessionKey))) {
    return {
      ok: false,
      code: "DEAD_MANAGER_SESSION_KEY",
      product: state.projectPath,
      finding: `${state.projectPath}: managerSessionKey ${resolved.sessionKey} is not a live session; dispatch refused as a fail-loud finding for the Product Director. Never substitute agent:main:main or a label heuristic.`,
    };
  }
  return resolved;
}
