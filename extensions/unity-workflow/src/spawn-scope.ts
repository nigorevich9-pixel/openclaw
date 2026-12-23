// REL-3.1 guard-deadlock fix (ticket cfe91466f5826291): the verified-build guard
// blocked every Developer spawn while buildVerified && !qaFailed, including scoped
// cleanup and diagnostic runs that never rebuild. Classify the spawn task so the
// blind-rebuild protection stays while non-build scoped runs pass.

export type SpawnScope = "cleanup" | "diagnostic" | "rebuild" | "unscoped";

const CLEANUP_MARKERS =
  /\b(cleanup|clean up|housekeeping|house-keeping|scratch|untracked|tail-cleanup|remove (?:the )?(?:backup|scratch|temp) |delete (?:the )?(?:backup|scratch|temp) |backup removal)\b/i;
const DIAGNOSTIC_MARKERS =
  /\b(diagnostic|diagnostics|self-test|self test|interactive retry|editor retry|editor self-test|telemetry|evidence collection|resolve qa tooling|qa tooling)\b/i;
// Negated rebuild mentions ("no rebuild", "without rebuilding", "без rebuild")
// are scope restrictions, not rebuild intent.
const NEGATED_REBUILD =
  /\b(?:no|not|never|without|без|не)\s+(?:a\s+|any\s+)?(?:rebuilds?|re-building|rebuilding|recompil\w+|compil\w+)\b/gi;
const REBUILD_MARKERS =
  /\b(rebuilds?|re-building|rebuilding|unity_build_windows|compile|recompile|build (?:the |a )?(?:game|player|exe|apk)|produce a (?:new )?build|new build)\b/i;

/** Classify a spawn task into the guard's rebuild-protection scopes. */
export function spawnScopeClass(task?: string): SpawnScope {
  const text = task ?? "";
  // Rebuild intent wins over scope markers so a mixed "cleanup and rebuild"
  // task stays blocked (fail-closed for the blind-rebuild protection).
  if (REBUILD_MARKERS.test(text.replace(NEGATED_REBUILD, " "))) {
    return "rebuild";
  }
  if (CLEANUP_MARKERS.test(text)) {
    return "cleanup";
  }
  if (DIAGNOSTIC_MARKERS.test(text)) {
    return "diagnostic";
  }
  return "unscoped";
}

/** Block reason for a Developer spawn under a verified, non-failed build. */
export function developerSpawnGuard(
  state: { buildVerified?: boolean; qaFailed?: boolean } | undefined,
  task?: string,
): string | undefined {
  if (!state?.buildVerified || state.qaFailed) {
    return undefined;
  }
  const scope = spawnScopeClass(task);
  if (scope === "cleanup" || scope === "diagnostic") {
    return undefined;
  }
  return "Verified build exists; QA infrastructure failure is not a game defect. Do not rebuild. Resolve QA tooling or report BLOCKED.";
}

/** True when a BLOCKED stage must still admit the spawn (QA-infrastructure cleanup). */
export function blockedStageAdmitsSpawn(
  state: { stage?: string; blockedReason?: string } | undefined,
  agentId: string | undefined,
  task?: string,
): boolean {
  if (state?.stage !== "BLOCKED") {
    return true;
  }
  const qaInfrastructure = /QA infrastructure/i.test(state.blockedReason ?? "");
  return qaInfrastructure && agentId === "developer" && spawnScopeClass(task) === "cleanup";
}

/** Honest scope restriction appended to admitted non-build Developer runs. */
export function spawnScopeNote(scope: SpawnScope): string | undefined {
  if (scope === "cleanup") {
    return "SCOPE: cleanup-only run. Do not rebuild, do not modify Unity source (Assets/Packages/ProjectSettings), do not record product verdicts. Housekeeping only, then report to Manager.";
  }
  if (scope === "diagnostic") {
    return "SCOPE: diagnostic run. Do not rebuild the product game, do not change gameplay source beyond the assigned diagnostic scope, do not record product verdicts. Report evidence to Manager.";
  }
  return undefined;
}

export type SpawnGate = { kind: "blocked-stage" } | { kind: "guard"; reason: string } | undefined;

/**
 * Single-entry gate decision for before_tool_call spawns: the BLOCKED-stage
 * refusal and the verified-build blind-rebuild guard, in original order.
 */
export function spawnGate(
  state:
    | { stage?: string; blockedReason?: string; buildVerified?: boolean; qaFailed?: boolean }
    | undefined,
  agentId: string | undefined,
  task?: string,
): SpawnGate {
  if (state?.stage === "BLOCKED" && !blockedStageAdmitsSpawn(state, agentId, task)) {
    return { kind: "blocked-stage" };
  }
  if (agentId === "developer") {
    const guard = developerSpawnGuard(state, task);
    if (guard) {
      return { kind: "guard", reason: guard };
    }
  }
  return undefined;
}

/** Spawn scope admitted under an active guard, for the honest scope note. */
export function admittedSpawnScope(
  state:
    | { stage?: string; blockedReason?: string; buildVerified?: boolean; qaFailed?: boolean }
    | undefined,
  agentId: string | undefined,
  task?: string,
): SpawnScope {
  if (agentId !== "developer") {
    return "unscoped";
  }
  const guardActive =
    (Boolean(state?.buildVerified) && !state?.qaFailed) ||
    (state?.stage === "BLOCKED" && /QA infrastructure/i.test(state?.blockedReason ?? ""));
  return guardActive ? spawnScopeClass(task) : "unscoped";
}
