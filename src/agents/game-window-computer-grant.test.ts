import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayOwnerOnlyToolDenylist } from "../security/dangerous-tools.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { resolveConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { projectConversationToolNames } from "./conversation-tool-policy-pipeline.js";
import {
  admitGameWindowInheritedPolicy,
  ownerOnlyDenylistForTurn,
  readGameWindowComputerGrant,
} from "./game-window-computer-admission.js";
import { prepareSessionPortalToolAccess } from "./tools/session-portal-target.js";

const inherited = ["computer", "nodes", "gateway", "exec"];
const qaSession = "agent:qa:subagent:run";
const developerSession = "agent:developer:subagent:run";

function config(grantQa = true, denyComputer = false): OpenClawConfig {
  return {
    agents: {
      entries: {
        main: { subagents: { allowAgents: ["qa", "developer"] } },
        qa: {
          tools: {
            ...(grantQa ? { gameWindow: { node: "Local-Unity-QA-User" } } : {}),
            ...(denyComputer ? { deny: ["computer"] } : {}),
          },
        },
        developer: {},
      },
    },
  };
}

function profile(agentId: "qa" | "developer", sessionKey: string, cfg = config()) {
  return resolveConversationCapabilityProfile({
    config: cfg,
    agentId,
    sessionKey,
    senderIsOwner: false,
    preparedSessionCapabilityStore: {
      [sessionKey]: {
        sessionId: `${agentId}-session`,
        spawnedBy: "agent:main:main",
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1,
        inheritedToolDeny: inherited,
      },
    },
  });
}

function visible(agentId: "qa" | "developer", cfg = config(), sessionKey = qaSession) {
  const key = agentId === "qa" ? sessionKey : developerSession;
  return projectConversationToolNames({
    capabilityProfile: profile(agentId, key, cfg),
    toolNames: ["computer", "nodes", "gateway", "read"],
    warn: () => undefined,
  });
}

describe("game window computer grant", () => {
  it("lets the configured QA session call computer and keeps nodes and gateway denied", () => {
    expect(visible("qa")).toEqual(["computer", "read"]);
    expect(visible("developer")).toEqual(["read"]);
    expect(visible("qa", config(false))).toEqual(["read"]);
  });

  it("keeps computer available when the granted agent uses a profile that otherwise omits it", () => {
    const withCoding = (agentId: "qa" | "developer") => {
      const cfg = config();
      const entry = cfg.agents?.entries?.[agentId];
      if (!entry) {
        throw new Error(agentId);
      }
      entry.tools = { ...entry.tools, profile: "coding" };
      return cfg;
    };
    expect(visible("qa", withCoding("qa"))).toEqual(expect.arrayContaining(["computer", "read"]));
    expect(visible("qa", withCoding("qa"))).not.toContain("nodes");
    expect(visible("developer", withCoding("developer"))).toEqual(["read"]);
  });

  it("does not grant computer to another agent that inherits the same deny", () => {
    expect(readGameWindowComputerGrant(config(), "developer", developerSession)).toBeUndefined();
    expect(
      readGameWindowComputerGrant(config(), "observer", "agent:observer:subagent:run"),
    ).toBeUndefined();
    expect(profile("developer", developerSession).policy.inheritedToolPolicy?.deny).toContain(
      "computer",
    );
  });

  it("keeps an explicit computer deny on the QA agent", () => {
    expect(visible("qa", config(true, true))).toEqual(["read"]);
  });

  it("leaves computer in the denylist copied to descendants and later turns", () => {
    const qa = profile("qa", qaSession);
    const ownerOnly = resolveGatewayOwnerOnlyToolDenylist(false);
    const copiedToChildren = [
      ...qa.policy.explicitToolDenylist,
      ...(qa.policy.inheritedToolPolicy?.deny ?? []),
      ...ownerOnly,
      ...(qa.policy.inheritedToolPolicyForSpawn?.deny ?? []),
    ];
    expect(qa.policy.inheritedToolPolicy?.deny).not.toContain("computer");
    expect(qa.policy.inheritedToolPolicyForSpawn?.deny).toEqual(
      expect.arrayContaining(["computer", "nodes"]),
    );
    expect(copiedToChildren).toEqual(expect.arrayContaining(["computer", "nodes", "gateway"]));
    expect(ownerOnlyDenylistForTurn(ownerOnly, true)).not.toContain("computer");
    expect(ownerOnlyDenylistForTurn(ownerOnly, true)).toContain("nodes");
    expect(ownerOnlyDenylistForTurn(ownerOnly, false)).toContain("computer");
  });

  it("applies again on a later QA turn and stops when the owner removes the grant", () => {
    const later = profile("qa", "agent:qa:subagent:continued", config());
    expect(
      projectConversationToolNames({
        capabilityProfile: later,
        toolNames: ["computer", "nodes"],
        warn: () => undefined,
      }),
    ).toEqual(["computer"]);
    expect(visible("qa", config(false), "agent:qa:subagent:continued")).toEqual(["read"]);
  });

  it("waives only computer inside a delegated continuation deny", () => {
    const sessionKey = "agent:qa:dashboard:task";
    const cfg = {
      ...config(),
      agents: {
        entries: {
          ...config().agents?.entries,
          main: { subagents: { allowAgents: ["qa"], delegateToolsTo: ["qa"] } },
        },
      },
    } satisfies OpenClawConfig;
    const resolved = resolveConversationCapabilityProfile({
      config: cfg,
      agentId: "qa",
      sessionKey,
      senderIsOwner: false,
      preparedSessionCapabilityStore: {
        [sessionKey]: {
          sessionId: "qa-dashboard",
          spawnedBy: "agent:main:main",
          spawnDepth: 1,
          inheritedToolPolicyVersion: 1,
          inheritedToolDeny: inherited,
          delegatedToolPolicy: {
            requesterSessionKey: "agent:main:main",
            targetAgentId: "qa",
            deny: ["computer", "nodes", "browser"],
            requesterDeny: inherited,
          },
        },
      },
    });
    expect(resolved.policy.inheritedToolPolicy?.deny).toEqual(["nodes", "browser"]);
    expect(resolved.policy.inheritedToolPolicyForSpawn?.deny).toEqual(
      expect.arrayContaining(["computer", "nodes"]),
    );
    expect(
      admitGameWindowInheritedPolicy(undefined, "qa", sessionKey, { deny: ["computer"] })?.deny,
    ).toEqual(["computer"]);
  });

  it("skips the owner-sender check for computer on a granted turn and keeps it for other tools", () => {
    const authority = createTestOperatorAuthority({
      profileId: "authenticated-person",
      scopes: ["operator.admin"],
    });
    const granted = prepareSessionPortalToolAccess({
      senderIsOwner: false,
      pluginExecutionAuthority: authority,
      sandboxed: false,
      sessionKey: qaSession,
      agentId: "qa",
      gameWindowGranted: true,
    });
    expect(granted.ownerOnlyCoreToolDenylist).toEqual(
      expect.arrayContaining(["computer", "nodes"]),
    );
    expect(granted.ownerToolCurrentAssertion?.("computer")).toBeUndefined();
    expect(() => granted.ownerToolCurrentAssertion?.("nodes")?.()).toThrow(
      /nodes requires current owner-level tool authority/,
    );

    const ungated = prepareSessionPortalToolAccess({
      senderIsOwner: false,
      pluginExecutionAuthority: authority,
      sandboxed: false,
      sessionKey: qaSession,
      agentId: "qa",
    });
    expect(() => ungated.ownerToolCurrentAssertion?.("computer")?.()).toThrow(
      /computer requires current owner-level tool authority/,
    );
  });
});
