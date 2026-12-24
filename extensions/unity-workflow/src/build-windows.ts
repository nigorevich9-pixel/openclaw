import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import {
  playerSettingsMatch,
  resolveEditorViewport,
  targetViewport,
  viewportProblem,
} from "./build-preflight.js";
import { projectVersionError } from "./editor-version.js";
import {
  hasVisualCriteria,
  interactionRequirements,
  sceneHashes,
  sameSceneHashes,
} from "./evidence.js";
import { developerBuildReceipt, writeDeveloperHandoff } from "./finalization.js";
import {
  dataDirForExe,
  fileExists,
  gitHead,
  gitDirty,
  sameUnitySource,
  sha256File,
  resolveInside,
  loadState,
  saveState,
  workflowDir,
} from "./io.js";
import { developerRecipes } from "./knowledge.js";
import { clearAfterCompile, markDeveloperProgress } from "./logic.js";
import { startupSceneError } from "./startup-scene.js";
import {
  jsonResult,
  parseBuild,
  parseCompile,
  stringValue,
  trim,
  underProjects,
  unity,
  versionFailure,
} from "./support.js";

export function buildWindowsTool(runUnity = unity, startupCheck = startupSceneError) {
  const activeCalls = new Set<string>();
  return {
    name: "unity_build_windows",
    label: "Build Windows player",
    description:
      "Build a StandaloneWindows64 player. When the result includes buildPending and buildId, call this tool with the same projectPath and buildId to continue polling. Success requires Unity confirmation, a complete player and matching Git source.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        outputExe: Type.Optional(Type.String()),
        buildId: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const key = projectPath.toLowerCase();
      if (activeCalls.has(key)) {
        return jsonResult({
          ok: false,
          reason: "A build request for this project is already active. Wait for its response.",
        });
      }
      activeCalls.add(key);
      try {
        return await executeBuild(projectPath, params);
      } finally {
        activeCalls.delete(key);
      }
    },
  };

  async function executeBuild(projectPath: string, params: Record<string, unknown>) {
    let state = await loadState(projectPath);
    const requestedId = stringValue(params.buildId);
    let buildId = state.buildPending ? state.buildId : undefined;
    let startHead = state.buildSourceHead;
    let outputExe = state.buildPath;
    if (requestedId && requestedId !== buildId) {
      return jsonResult({
        ok: false,
        reason: "The requested build ID is not pending for this project. Inspect workflow state.",
        buildId,
      });
    }
    if (!buildId) {
      const criteria = await readFile(
        path.join(workflowDir(projectPath), "ACCEPTANCE_CRITERIA.md"),
        "utf8",
      ).catch(() => "");
      Object.assign(state, interactionRequirements(criteria), {
        visualRequired: hasVisualCriteria(criteria),
      });
      const versionProblem = await projectVersionError(projectPath);
      if (versionProblem) {
        return versionFailure(versionProblem);
      }
      if (state.visualRequired || state.interactiveRequired) {
        const settings = await readFile(
          path.join(projectPath, "ProjectSettings", "ProjectSettings.asset"),
          "utf8",
        ).catch(() => "");
        if (!playerSettingsMatch(settings, targetViewport(criteria))) {
          return jsonResult({
            ok: false,
            code: "PLAYER_SETTINGS_NOT_PREPARED",
            reason:
              "Call unity_prepare_build before committing and capturing EDITOR_VERIFIED; do not change settings during the build.",
          });
        }
        const editorViewport = await resolveEditorViewport(projectPath, state);
        const problem = viewportProblem(criteria, editorViewport);
        if (problem) {
          return jsonResult({ ok: false, code: "EDITOR_VIEWPORT_MISMATCH", reason: problem });
        }
      }
      const compileStatus = await runUnity(projectPath, ["script", "recompile_status"], 30_000);
      const compile = parseCompile(`${compileStatus.stdout}\n${compileStatus.stderr}`);
      if (compileStatus.code !== 0 || compile.failed) {
        state.compileVerified = false;
        state.lastError =
          compile.errors.join("; ") || `recompile status unavailable (exit ${compileStatus.code})`;
        await saveState(state);
        return jsonResult({
          ok: false,
          errors: compile.errors.length ? compile.errors : [state.lastError],
          reason: "Compilation is not clean.",
        });
      }
      Object.assign(state, markDeveloperProgress(clearAfterCompile(state), "compiled"));
      await saveState(state);
      startHead = await gitHead(projectPath);
      const startDirty = await gitDirty(projectPath);
      if (!startHead || startDirty) {
        return jsonResult({
          ok: false,
          reason:
            "Commit intended Assets, Packages and ProjectSettings before building. Then call unity_build_windows again.",
        });
      }
      if (
        state.editorVerifiedHead &&
        startHead !== state.editorVerifiedHead &&
        (await sameUnitySource(projectPath, state.editorVerifiedHead, startHead))
      ) {
        state.editorVerifiedHead = startHead;
      }
      if (state.visualRequired || state.interactiveRequired) {
        // Ticket cfe91466f5826291: an honest EDITOR_VERIFIED passed=false
        // record on this head (defect + scene + frame preserved in state)
        // is a completed inspection with a negative verdict. It does not
        // machine-block the build; the verdict itself stays honest and the
        // QA gates still require a matching editor self-test.
        const record = state.editorFailedRecord;
        const honestRecord =
          !state.editorVerified &&
          record?.head === startHead &&
          Boolean(record.scenePath) &&
          Boolean(state.lastEditorFrame);
        const admitted = state.editorVerified
          ? state.editorVerifiedHead === startHead && Boolean(state.verifiedScenePath)
          : honestRecord;
        const scenePath = state.editorVerified ? state.verifiedScenePath : record?.scenePath;
        const problem = !admitted
          ? "Commit source and record EDITOR_VERIFIED: reopen saved startup scene, inspect a fresh Game View, supply scenePath, screenshotPath and visualEvidence. For interactive tasks include input evidence."
          : await startupCheck(projectPath, scenePath, false);
        if (problem) {
          return jsonResult({ ok: false, reason: problem, recipe: developerRecipes("build") });
        }
      }
      outputExe = resolveInside(
        projectPath,
        stringValue(params.outputExe) ??
          path.join("Builds", `Windows-${Date.now()}`, `${path.basename(projectPath)}.exe`),
      );
      if (!outputExe || !outputExe.toLowerCase().endsWith(".exe")) {
        return jsonResult({
          ok: false,
          reason: "outputExe must be inside project and end in .exe",
        });
      }
      if ((await fileExists(outputExe)) || (await fileExists(dataDirForExe(outputExe)))) {
        return jsonResult({
          ok: false,
          reason: "Use a fresh output folder, never overwrite the previous build.",
        });
      }
      state.stage = "COMPILED";
      state.buildVerified = false;
      state.qaVerified = false;
      state.buildPath = outputExe;
      state.buildSourceHead = startHead;
      state.buildId = undefined;
      state.exeSha256 = undefined;
      await saveState(state);
      await mkdir(path.dirname(outputExe), { recursive: true });
      const launched = await runUnity(
        projectPath,
        [
          "build",
          "run",
          "--target",
          "StandaloneWindows64",
          "--output-path",
          outputExe,
          "--confirm",
          "true",
        ],
        600_000,
      );
      buildId = parseBuild(launched.stdout).id;
      if (!buildId) {
        return jsonResult({
          ok: false,
          reason:
            "Unity did not confirm a build ID. Inspect the launch output and current Unity build status.",
          output: trim(`${launched.stdout}\n${launched.stderr}`),
        });
      }
      state.buildId = buildId;
      state.buildPending = true;
      await saveState(state);
    }

    if (!buildId || !startHead || !outputExe) {
      return jsonResult({
        ok: false,
        buildId,
        reason: "The build identity is incomplete. Inspect workflow state.",
      });
    }

    const deadline = Date.now() + 120_000;
    const statusArgs = ["build", "status", "--id", buildId];
    let probe = await runUnity(projectPath, statusArgs, 30_000);
    let status = parseBuild(probe.stdout);
    const activeStatus = /^(?:building|running|queued|pending|progress)$/i;
    const pending = () =>
      probe.code !== 0 ||
      status.id !== buildId ||
      !status.result ||
      status.result.toLowerCase() === "unknown" ||
      activeStatus.test(status.result) ||
      activeStatus.test(status.status ?? "");
    while (pending() && Date.now() < deadline) {
      await delay(15_000);
      probe = await runUnity(projectPath, statusArgs, 30_000);
      status = parseBuild(probe.stdout);
    }
    const result = pending() ? undefined : status.result;
    if (!result) {
      const confirmed = probe.code === 0 && status.id === buildId ? status.status : undefined;
      const progress = confirmed && activeStatus.test(confirmed) ? confirmed : "unknown";
      return jsonResult({
        ok: false,
        buildPending: true,
        status: progress,
        buildId,
        outputExe,
        reason:
          progress === "unknown"
            ? "Unity did not confirm the current status for this build ID."
            : "Unity is still building this player.",
        next: { tool: "unity_build_windows", args: { projectPath, buildId } },
      });
    }

    state = await loadState(projectPath);
    if (!state.buildPending || state.buildId !== buildId) {
      return jsonResult({
        ok: false,
        reason: "The recorded build changed during polling. Inspect workflow state.",
        buildId,
      });
    }
    const statusText = `${probe.stdout}\n${probe.stderr}`;
    const exeSize = (await stat(outputExe).catch(() => undefined))?.size ?? 0;
    const dataOk = await fileExists(dataDirForExe(outputExe));
    const playerOk = await fileExists(path.join(path.dirname(outputExe), "UnityPlayer.dll"));
    const previousHashes = state.buildSceneHashes;
    const previousFailed = state.qaFailed;
    state.buildPending = undefined;
    const ok = result === "Succeeded" && exeSize > 0 && dataOk && playerOk;
    const head = await gitHead(projectPath);
    const exeHash = ok ? await sha256File(outputExe) : undefined;
    const endDirty = await gitDirty(projectPath);
    const sameSource = Boolean(
      head && (head === startHead || (await sameUnitySource(projectPath, startHead, head))),
    );
    state.buildVerified = Boolean(ok && exeHash && head && sameSource && !endDirty);
    if (state.buildVerified) {
      state.stage = "BUILD_VERIFIED";
      state.qaFailed = false;
      state.qaInfrastructureFailures = 0;
      state.qaRejectionCode = undefined;
      state.qaRejectionCount = 0;
      state.qaFrame = undefined;
      state.commitSha = head;
      state.editorVerifiedHead = head;
      state.exeSha256 = exeHash;
      state.recoveryPending = false;
      state.buildSceneHashes = await sceneHashes(outputExe);
      state.buildWarning =
        previousFailed && sameSceneHashes(previousHashes, state.buildSceneHashes)
          ? "Rendering data unchanged since failed build. Inspect scene/save/build selection before another QA if fixing visuals."
          : undefined;
      Object.assign(state, markDeveloperProgress(state, "build"));
    }
    await saveState(state);
    const checkpoint = path.join(workflowDir(projectPath), "BUILD_HISTORY.md");
    await appendFile(
      checkpoint,
      `\n## Build ${new Date().toISOString()}\nProject: ${projectPath}\nHEAD: ${head ?? "unknown"}\nBuild: ${outputExe}\nResult: ${result}; verified: ${state.buildVerified}\nWarning: ${state.buildWarning ?? "none"}\nNext: ${state.buildVerified ? "Observe existing build against requested criteria" : "Inspect build evidence and resolve the verification failure"}\n`,
      "utf8",
    );
    const handoffWritten = state.buildVerified
      ? await writeDeveloperHandoff(state).then(
          () => true,
          () => false,
        )
      : false;
    return jsonResult({
      ok: state.buildVerified,
      status: status.status ?? "completed",
      result,
      buildId,
      outputExe,
      dataDir: dataDirForExe(outputExe),
      output: trim(statusText),
      warning: state.buildWarning,
      handoff: developerBuildReceipt(state),
      handoffWritten,
      sourceHeadAtStart: startHead,
      sourceHeadAtEnd: head,
      sourceDirtyAtEnd: endDirty,
      reason: state.buildVerified
        ? "BUILD_VERIFIED recorded. Finish your run NOW with the returned buildId, outputExe, sourceHeadAtEnd and editor evidence. Do not re-register BUILD_VERIFIED, generate another report, inspect again or rebuild. Manager will assign QA; keep Editor open."
        : result !== "Succeeded"
          ? `Unity finished build ${buildId} with result ${result}. Inspect the build output and Editor.log.`
          : !ok || !exeHash
            ? "Unity reported success but the player files or EXE hash are incomplete. Inspect the recorded output."
            : "Build succeeded but source changed during build. Inspect git status --short -- Assets Packages ProjectSettings. Commit only intended source changes (including Unity-generated render/settings assets), reopen the saved scene, capture a fresh Game View on that HEAD, record EDITOR_VERIFIED, then rebuild once. Do not commit IDE files or evidence.",
    });
  }
}
