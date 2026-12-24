import assert from "node:assert/strict";
import test from "node:test";
import {
  admittedSpawnScope,
  blockedStageAdmitsSpawn,
  developerSpawnGuard,
  spawnGate,
  spawnScopeClass,
  spawnScopeNote,
} from "./spawn-scope.ts";

// REL-3.1 guard-deadlock fix (ticket cfe91466f5826291): the verified-build
// guard blocked every Developer spawn while buildVerified && !qaFailed,
// deadlocking cleanup and diagnostic runs (2026-12-23 manifestations).
// The blind-rebuild protection must stay for actual rebuild tasks.

const BLOCK_TEXT =
  "Verified build exists; QA infrastructure failure is not a game defect. Do not rebuild. Resolve QA tooling or report BLOCKED.";

const verifiedBuild = { buildVerified: true, qaFailed: false };

test("cleanup-spawn manifest (23.12 ~15:3x) classifies as cleanup", () => {
  assert.equal(
    spawnScopeClass(
      "cleanup: remove the untracked scratch file F13DiagInput.cs from the product tree",
    ),
    "cleanup",
  );
  assert.equal(spawnScopeClass("housekeeping: delete the backup temp artifacts"), "cleanup");
});

test("diagnostic-spawn classifies as diagnostic", () => {
  assert.equal(
    spawnScopeClass("interactive retry: editor self-test evidence collection"),
    "diagnostic",
  );
  assert.equal(spawnScopeClass("diagnostic run to resolve QA tooling failure"), "diagnostic");
});

test("rebuild-spawn manifest (23.12 ~12:0x) classifies as rebuild", () => {
  assert.equal(spawnScopeClass("rebuild the game player and verify the new build"), "rebuild");
  assert.equal(spawnScopeClass("run unity_build_windows and compile the project"), "rebuild");
});

test("rebuild protection is preserved: developer spawn with a verified build is still blocked", () => {
  assert.equal(
    developerSpawnGuard(verifiedBuild, "rebuild the game player and verify the new build"),
    BLOCK_TEXT,
  );
});

test("rebuild protection is preserved for unscoped developer spawns", () => {
  assert.equal(developerSpawnGuard(verifiedBuild, "continue product work"), BLOCK_TEXT);
});

test("negated rebuild intent does not classify as rebuild", () => {
  assert.equal(
    spawnScopeClass("cleanup only, no rebuild, delete the untracked scratch file"),
    "cleanup",
  );
  assert.equal(spawnScopeClass("diagnostic self-test without recompiling the game"), "diagnostic");
});

test("mixed cleanup and rebuild task stays blocked (fail-closed)", () => {
  assert.equal(spawnScopeClass("cleanup the scratch files and then rebuild the player"), "rebuild");
  assert.equal(
    developerSpawnGuard(verifiedBuild, "cleanup the scratch files and then rebuild the player"),
    BLOCK_TEXT,
  );
});

test("non-build scoped spawns are admitted under a verified build", () => {
  assert.equal(
    developerSpawnGuard(verifiedBuild, "cleanup: remove the untracked scratch file"),
    undefined,
  );
  assert.equal(
    developerSpawnGuard(verifiedBuild, "diagnostic: collect editor telemetry evidence"),
    undefined,
  );
});

test("guard never fires without buildVerified or while qaFailed", () => {
  assert.equal(
    developerSpawnGuard({ buildVerified: false, qaFailed: false }, "rebuild"),
    undefined,
  );
  assert.equal(developerSpawnGuard({ buildVerified: true, qaFailed: true }, "rebuild"), undefined);
  assert.equal(developerSpawnGuard(undefined, "anything"), undefined);
});

test("blockedStageAdmitsSpawn admits QA-infrastructure cleanup runs only", () => {
  const blocked = {
    stage: "BLOCKED",
    blockedReason: "QA infrastructure failure: UNITY_SOURCE_DIRTY, eligibleForQA=false",
  };
  assert.equal(
    blockedStageAdmitsSpawn(blocked, "developer", "cleanup: remove untracked scratch"),
    true,
  );
  // Diagnostic and rebuild tasks are NOT admitted on a BLOCKED stage.
  assert.equal(blockedStageAdmitsSpawn(blocked, "developer", "diagnostic retry"), false);
  assert.equal(blockedStageAdmitsSpawn(blocked, "developer", "rebuild the player"), false);
  // Other agents and unscoped tasks stay blocked.
  assert.equal(blockedStageAdmitsSpawn(blocked, "qa", "cleanup scratch"), false);
  assert.equal(blockedStageAdmitsSpawn(blocked, "developer", "continue product work"), false);
  // Non-BLOCKED stages admit everything as before.
  assert.equal(blockedStageAdmitsSpawn({ stage: "QA_PASSED" }, "developer", "anything"), true);
  assert.equal(blockedStageAdmitsSpawn(undefined, "developer", "anything"), true);
});

test("spawnScopeNote carries honest scope restrictions", () => {
  assert.match(spawnScopeNote("cleanup") ?? "", /cleanup-only/i);
  assert.match(spawnScopeNote("diagnostic") ?? "", /diagnostic/i);
  assert.equal(spawnScopeNote("rebuild"), undefined);
  assert.equal(spawnScopeNote("unscoped"), undefined);
});

test("spawnGate preserves original gate order and reasons", () => {
  // BLOCKED stage still refuses ordinary spawns (same instruction path).
  const blocked = { stage: "BLOCKED", blockedReason: "QA infrastructure failure" };
  assert.deepEqual(spawnGate(blocked, "developer", "continue product work"), {
    kind: "blocked-stage",
  });
  // BLOCKED stage admits QA-infrastructure cleanup for developer.
  assert.equal(
    spawnGate(blocked, "developer", "cleanup: remove untracked scratch file"),
    undefined,
  );
  // Verified-build guard keeps the exact legacy text for rebuild/unscoped tasks.
  assert.deepEqual(spawnGate(verifiedBuild, "developer", "rebuild the player"), {
    kind: "guard",
    reason: BLOCK_TEXT,
  });
  // Non-build scoped tasks pass the gate entirely.
  assert.equal(
    spawnGate(verifiedBuild, "developer", "cleanup: remove untracked scratch"),
    undefined,
  );
  // QA agent is governed by the separate BUILD_NOT_VERIFIED check, not this gate.
  assert.equal(spawnGate({ buildVerified: false }, "qa", "run QA"), undefined);
});

test("admittedSpawnScope reports scope only under an active guard", () => {
  assert.equal(admittedSpawnScope(verifiedBuild, "developer", "cleanup scratch"), "cleanup");
  assert.equal(admittedSpawnScope(verifiedBuild, "developer", "diagnostic evidence"), "diagnostic");
  assert.equal(admittedSpawnScope(verifiedBuild, "developer", "continue work"), "unscoped");
  assert.equal(
    admittedSpawnScope({ buildVerified: false }, "developer", "cleanup scratch"),
    "unscoped",
  );
  assert.equal(
    admittedSpawnScope(
      { stage: "BLOCKED", blockedReason: "QA infrastructure failure", buildVerified: true },
      "developer",
      "cleanup scratch",
    ),
    "cleanup",
  );
  assert.equal(admittedSpawnScope(verifiedBuild, "qa", "cleanup scratch"), "unscoped");
});
