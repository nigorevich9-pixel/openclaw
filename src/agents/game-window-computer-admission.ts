import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import { normalizeToolPolicyName } from "./tool-policy-shared.js";

export type GameWindowComputerAdmission = {
  node: string;
  agentId: string;
  sessionKey: string;
};

/**
 * The owner grant is the agent entry `tools.gameWindow`.
 * It is absent for every agent that does not set it, including children of an agent that has it.
 */
export function readGameWindowComputerGrant(
  config: OpenClawConfig | undefined,
  agentId: string | undefined,
  sessionKey: string | undefined,
): GameWindowComputerAdmission | undefined {
  const session = sessionKey?.trim() ?? "";
  const node =
    config && agentId ? resolveAgentConfig(config, agentId)?.tools?.gameWindow?.node?.trim() : "";
  if (!config || !agentId || !node || !session) {
    return undefined;
  }
  return { node, agentId, sessionKey: session };
}

/**
 * Drop only the inherited owner denial of `computer` for the granted session.
 * Explicit agent, global, sender, group, and sandbox denies are separate policies and stay.
 * A restrictive inherited allowlist captured from a requester that never carried the
 * owner-only tool would hide the grant; add only that name for the granted session.
 * The spawn snapshot keeps the original policy so descendants do not receive the grant.
 */
export function admitGameWindowInheritedPolicy(
  config: OpenClawConfig | undefined,
  agentId: string | undefined,
  sessionKey: string | undefined,
  policy: SandboxToolPolicy | undefined,
): SandboxToolPolicy | undefined {
  if (!readGameWindowComputerGrant(config, agentId, sessionKey) || !policy) {
    return policy;
  }
  const deny = policy.deny?.length
    ? policy.deny.filter((name) => normalizeToolPolicyName(name) !== "computer")
    : policy.deny;
  const allow = admitComputerIntoRestrictiveAllow(policy.allow);
  if (deny === policy.deny && allow === policy.allow) {
    return policy;
  }
  return {
    ...policy,
    ...(deny !== policy.deny ? { deny } : {}),
    ...(allow !== policy.allow ? { allow } : {}),
  };
}

/** Mirror the granted tool into a restrictive inherited allowlist; a wildcard already covers it. */
function admitComputerIntoRestrictiveAllow(
  allow: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!allow?.length) {
    return allow;
  }
  const names = new Set(allow.map((name) => normalizeToolPolicyName(name)));
  if (names.has("*") || names.has("computer")) {
    return allow;
  }
  return [...allow, "computer"];
}

/**
 * A restrictive profile allow that omits `computer` would hide the grant.
 * Add only that name for this agent's turn. An unrestricted profile stays unchanged,
 * and another agent's profile is not rewritten.
 */
export function admitGameWindowProfileAllow(
  config: OpenClawConfig | undefined,
  agentId: string | undefined,
  sessionKey: string | undefined,
  policy: SandboxToolPolicy | undefined,
): SandboxToolPolicy | undefined {
  if (!readGameWindowComputerGrant(config, agentId, sessionKey) || !policy?.allow?.length) {
    return policy;
  }
  const allow = new Set(policy.allow.map((name) => normalizeToolPolicyName(name)));
  if (allow.has("*") || allow.has("computer")) {
    return policy;
  }
  return { ...policy, allow: [...policy.allow, "computer"] };
}

/** The turn may call the scoped computer tool. The denylist copied to children stays intact. */
export function ownerOnlyDenylistForTurn(
  denylist: readonly string[],
  granted: boolean,
): readonly string[] {
  return granted ? denylist.filter((name) => name !== "computer") : denylist;
}
