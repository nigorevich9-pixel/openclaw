import { appendFile, mkdir, readFile, readdir, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { Type } from "typebox";
import { qaRejection } from "./developer-recovery.js";
import { PINNED_EDITOR, editorVersionError, projectVersionError } from "./editor-version.js";
import {
  hasVisualCriteria,
  interactionRequirements,
  sceneHashes,
  sameSceneHashes,
} from "./evidence.js";
import { approvedBuildReceipt } from "./finalization.js";
import {
  collectFacts,
  dataDirForExe,
  fileExists,
  gitOk,
  gitHead,
  gitDirty,
  sameUnitySource,
  sha256File,
  resolveInside,
  loadState,
  runCommand,
  saveState,
  workflowDir,
  readEditorVersion,
} from "./io.js";
import { developerRecipes, knowledgeAdvice } from "./knowledge.js";
import { advance, clearAfterCompile, markDeveloperProgress } from "./logic.js";
import { playerFrameMatches } from "./player-frame.js";
import { startupSceneError } from "./startup-scene.js";
import {
  canPersist,
  enclosingUnityProject,
  ensureIgnore,
  jsonResult,
  numberValue,
  parseBuild,
  parseCompile,
  publicState,
  stringValue,
  trim,
  underProjects,
  unity,
  wakeFor,
} from "./support.js";

function versionFailure(reason: string | undefined) {
  return jsonResult({ ok: false, errorCode: "UNITY_VERSION_MISMATCH", reason });
}

type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];

export function workflowAdvanceTool(api: Api, editorVersion: string) {
  return {
    name: "workflow_advance",
    label: "Workflow advance",
    description:
      "Record evidence. Visual tasks require EDITOR_VERIFIED before build. For an incomplete frame record passed=false, scenePath, screenshotPath and defect. QA_FAILED records the tested buildId and defect independently of current HEAD. QA_PASSED requires fresh evidence for that build and accepts a later commit when Assets, Packages and ProjectSettings are unchanged.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        stage: Type.Union([
          Type.Literal("PROJECT_READY"),
          Type.Literal("IMPLEMENTED"),
          Type.Literal("COMPILED"),
          Type.Literal("EDITOR_VERIFIED"),
          Type.Literal("COMMITTED"),
          Type.Literal("BUILD_VERIFIED"),
          Type.Literal("QA_PASSED"),
          Type.Literal("QA_FAILED"),
        ]),
        buildId: Type.Optional(Type.String()),
        visualEvidence: Type.Optional(
          Type.String({
            description: "What the inspected Game View shows for each visual criterion.",
          }),
        ),
        interactionEvidence: Type.Optional(Type.String()),
        scenePath: Type.Optional(Type.String()),
        scriptPath: Type.Optional(Type.String()),
        screenshotPath: Type.Optional(Type.String()),
        beforeScreenshot: Type.Optional(Type.String()),
        afterScreenshot: Type.Optional(Type.String()),
        scoreBefore: Type.Optional(Type.Number()),
        scoreAfter: Type.Optional(Type.Number()),
        passed: Type.Optional(Type.Boolean()),
        playerLog: Type.Optional(
          Type.String({
            description:
              "Required on QA FAIL: fresh Player.log error excerpt, or explicit reason the log is unavailable.",
          }),
        ),
        defect: Type.Optional(
          Type.String({
            description: "On FAIL describe the actual visual or functional defect.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const versionProblem = await projectVersionError(projectPath);
      if (versionProblem) return versionFailure(versionProblem);
      const requestedStage = stringValue(params.stage);
      const failed =
        requestedStage === "QA_FAILED" ||
        (params.passed === false && ["QA_PASSED", "BUILD_VERIFIED"].includes(requestedStage ?? ""));
      const stage = failed ? "QA_PASSED" : requestedStage;
      if (!stage) {
        return jsonResult({ ok: false, reason: "stage is required" });
      }
      if (!(await canPersist(projectPath))) {
        return jsonResult({
          ok: false,
          reason:
            "Initialize a valid Unity project first. Example unity_create_project {name: my-game, outputDir: D:/Projects}.",
        });
      }
      const playerLog = stringValue(params.playerLog);
      if (failed && !playerLog) {
        return jsonResult({
          ok: false,
          reason:
            'QA FAIL requires fresh Player.log evidence or explicit reason unavailable. Example: workflow_advance {"projectPath":"D:/Projects/my-game","stage":"QA_FAILED","buildId":"build_...","defect":"Blue screen","playerLog":"NullReferenceException ..."}.',
        });
      }
      const state = await loadState(projectPath);
      const criteria = await readFile(
        path.join(workflowDir(projectPath), "ACCEPTANCE_CRITERIA.md"),
        "utf8",
      ).catch(() => "");
      Object.assign(state, interactionRequirements(criteria), {
        visualRequired: hasVisualCriteria(criteria),
      });
      if (
        (state.visualRequired || state.interactiveRequired) &&
        params.passed !== false &&
        (stage === "EDITOR_VERIFIED" || stage === "BUILD_VERIFIED")
      ) {
        const problem = await startupSceneError(
          projectPath,
          stage === "EDITOR_VERIFIED" ? stringValue(params.scenePath) : state.verifiedScenePath,
          stage === "EDITOR_VERIFIED",
        );
        if (problem) {
          return jsonResult({ ok: false, reason: problem, recipe: developerRecipes("build") });
        }
      }
      if (stage === "QA_PASSED" && !stringValue(params.buildId))
        return jsonResult({ ok: false, reason: "QA verdict requires exact tested buildId." });
      if (stage === "QA_PASSED" && !failed) {
        if (state.stage === "BLOCKED" && (state.qaInfrastructureFailures ?? 0) >= 5) {
          return jsonResult({
            ok: false,
            code: "QA_INFRASTRUCTURE_BLOCKED",
            reason: state.blockedReason,
          });
        }
        const rejectQa = async (code: string, reason: string) => {
          const next = code === "BUILD_NOT_VERIFIED" ? state : qaRejection(state, code);
          await saveState(next);
          return jsonResult({ ok: false, code, reason, state: publicState(next) });
        };
        if (!state.buildVerified || !state.exeSha256 || !state.buildPath) {
          return rejectQa(
            "BUILD_NOT_VERIFIED",
            "The build is not registered (buildVerified or EXE SHA-256 missing). Developer must finish BUILD_VERIFIED on committed source; do not recapture or retry QA against this build.",
          );
        }
        if (stringValue(params.buildId) !== state.buildId) {
          return rejectQa("BUILD_ID_MISMATCH", "Use the exact verified buildId.");
        }
        const frames = [stringValue(params.beforeScreenshot)];
        if (state.interactiveRequired || params.afterScreenshot) {
          frames.push(stringValue(params.afterScreenshot));
        }
        for (const frame of frames) {
          if (!(await playerFrameMatches(projectPath, frame, state.buildPath, state.exeSha256))) {
            return rejectQa(
              "QA_FRAME_INVALID",
              "Capture the assigned Player with Launch-WindowsGame.ps1 -OutDir <project>/Logs/QA. Use -Action capture -ManifestPath for fresh frames, inspect each image, and submit the PNG path as beforeScreenshot. Keep its adjacent .capture.json; workflow reads it automatically.",
            );
          }
        }
      }
      const compileResult =
        stage === "COMPILED"
          ? await unity(projectPath, ["script", "recompile_status"], 30_000)
          : undefined;
      const compile = compileResult
        ? parseCompile(`${compileResult.stdout}\n${compileResult.stderr}`)
        : undefined;
      if (compileResult && compileResult.code !== 0 && compile) compile.failed = true;
      if (stage === "BUILD_VERIFIED") {
        const head = await gitHead(projectPath);
        if (
          !head ||
          !state.buildSourceHead ||
          !(await sameUnitySource(projectPath, state.buildSourceHead, head))
        ) {
          return jsonResult({
            ok: false,
            reason:
              "BUILD_VERIFIED: the recorded build was not produced from the current Unity source. Call unity_build_windows on the current EDITOR_VERIFIED source; do not retry manual registration of the old build.",
          });
        }
      }
      const buildProbe =
        stage === "BUILD_VERIFIED"
          ? await unity(projectPath, ["build", "status"], 30_000)
          : undefined;
      const build = buildProbe?.code === 0 ? parseBuild(buildProbe.stdout) : undefined;
      if (build && (!state.buildId || state.buildId !== build.id))
        return jsonResult({
          ok: false,
          reason:
            "Build status does not match recorded build ID. Use unity_build_windows for a fresh build.",
        });
      if (failed && state.buildPath && !state.buildSceneHashes)
        state.buildSceneHashes = await sceneHashes(state.buildPath);
      const facts = await collectFacts({
        projectPath,
        expectedEditorVersion: editorVersion,
        scenePath: stringValue(params.scenePath),
        scriptPath: stringValue(params.scriptPath),
        screenshotPath: stringValue(params.screenshotPath),
        beforeScreenshot: stringValue(params.beforeScreenshot),
        afterScreenshot: stringValue(params.afterScreenshot),
        exePath: state.buildPath,
        buildResult: build?.result,
        buildId: build?.id ?? state.buildId,
        buildCommit: stage === "QA_PASSED" && !failed ? state.commitSha : undefined,
        compilationFailed: compile?.failed,
        compileErrors: compile?.errors,
      });
      const result = advance(
        state,
        {
          stage: stage as Parameters<typeof advance>[1]["stage"],
          scenePath: stringValue(params.scenePath),
          scriptPath: stringValue(params.scriptPath),
          screenshotPath: stringValue(params.screenshotPath),
          beforeScreenshot: resolveInside(projectPath, stringValue(params.beforeScreenshot)),
          afterScreenshot: stringValue(params.afterScreenshot),
          scoreBefore: numberValue(params.scoreBefore),
          scoreAfter: numberValue(params.scoreAfter),
          passed: failed ? false : typeof params.passed === "boolean" ? params.passed : undefined,
          buildId: stringValue(params.buildId),
          interactionEvidence: stringValue(params.interactionEvidence),
          visualEvidence: stringValue(params.visualEvidence),
          defect:
            stringValue(params.defect) && playerLog
              ? `${stringValue(params.defect)}\nPlayer.log: ${playerLog.slice(0, 3000)}`
              : stringValue(params.defect),
        },
        facts,
      );
      await saveState(result.state);
      if (result.ok && failed)
        await appendFile(
          path.join(workflowDir(projectPath), "BUILD_HISTORY.md"),
          `\nQA FAIL: ${params.buildId} — ${result.state.lastError}\n`,
          "utf8",
        );
      if (result.ok && result.wake) {
        const advice = failed ? knowledgeAdvice(result.state.lastError ?? "") : "";
        if (advice) api.logger.info("unity-workflow KB auto-retrieval: QA_FAILED");
        await wakeFor(
          api,
          result.state,
          result.wake,
          [result.reason, advice].filter(Boolean).join("\n\n"),
        );
      }
      return jsonResult({
        ok: result.ok,
        stage: result.state.stage,
        reason: result.reason,
        state: publicState(result.state),
        finalReceipt: approvedBuildReceipt(result.state),
      });
    },
  };
}

export function createProjectTool() {
  return {
    name: "unity_create_project",
    label: "Create Unity project",
    description:
      "Create a local Unity project. outputDir is the parent directory, normally D:\\Projects, never an existing Unity project. The command uses --no-cloud and does not delete an existing folder. Unity is pinned to 6000.6.7f1. An existing project is returned unchanged only if its version matches. Never pre-create the product folder; write criteria in the external workflow documentation directory.",
    parameters: Type.Object(
      {
        name: Type.String(),
        outputDir: Type.String(),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const name = stringValue(params.name)?.trim();
      const outputDir = stringValue(params.outputDir);
      if (!name || name.includes("..") || /[\\/]/.test(name) || !outputDir) {
        return jsonResult({
          ok: false,
          reason: "name must be a single folder name and outputDir must be the parent directory.",
        });
      }
      const version = PINNED_EDITOR;
      if (params.editorVersion !== undefined && params.editorVersion !== version) {
        return versionFailure(editorVersionError(stringValue(params.editorVersion)));
      }
      const projectPath = path.join(path.resolve(outputDir), name);
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "outputDir must stay under D:\\Projects." });
      }
      const enclosing = await enclosingUnityProject(path.resolve(outputDir));
      if (enclosing) {
        return jsonResult({
          ok: false,
          reason: `outputDir is inside an existing Unity project: ${enclosing}. Use that project. outputDir must be the parent, normally D:\\Projects.`,
        });
      }
      if (await fileExists(projectPath)) {
        // Unity CLI creates the directory itself; a user-created empty target is safe to reuse.
        const existingVersion = await readEditorVersion(projectPath);
        if (existingVersion && existingVersion !== version) {
          return versionFailure(editorVersionError(existingVersion));
        }
        if (
          existingVersion &&
          (await fileExists(path.join(projectPath, "Packages", "manifest.json")))
        ) {
          return jsonResult({
            ok: true,
            projectPath,
            editorVersion: existingVersion,
            existing: true,
          });
        }
        const entries = await readdir(projectPath).catch(() => undefined);
        if (!entries || entries.length) {
          return jsonResult({ ok: false, reason: `Project already exists: ${projectPath}` });
        }
        await rmdir(projectPath);
      }
      const created = await runCommand(
        "unity",
        [
          "--non-interactive",
          "projects",
          "create",
          name,
          "--output-dir",
          path.resolve(outputDir),
          "--template",
          "2d",
          "--editor-version",
          version,
          "--no-cloud",
          "--format",
          "json",
        ],
        600_000,
      );
      if (created.code !== 0 || !(await fileExists(projectPath))) {
        return jsonResult({ ok: false, reason: trim(`${created.stdout}\n${created.stderr}`) });
      }
      const versionProblem = await projectVersionError(projectPath);
      if (versionProblem) return versionFailure(versionProblem);
      if (!(await gitOk(projectPath))) {
        await runCommand("git", ["-C", projectPath, "init", "-b", "main"], 20_000);
      }
      await ensureIgnore(projectPath);
      return jsonResult({ ok: true, projectPath, editorVersion: version });
    },
  };
}

export function executeScriptTool() {
  return {
    name: "unity_execute_script",
    label: "Execute Unity script",
    description:
      "Run C# in the Unity Editor by writing it to a file outside Assets and calling script eval --file. Do not pass inline quoted code.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        code: Type.String(),
        timeoutSeconds: Type.Optional(Type.Number()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const versionProblem = await projectVersionError(projectPath);
      if (versionProblem) return versionFailure(versionProblem);
      const code = stringValue(params.code);
      if (!code) {
        return jsonResult({ ok: false, reason: "code is required" });
      }
      const timeout = Math.min(Math.max(numberValue(params.timeoutSeconds) ?? 120, 5), 600);
      const dir = path.join(projectPath, ".openclaw", "eval");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "run.cs");
      await writeFile(file, code, "utf8");
      const relative = path.relative(projectPath, file);
      const result = await unity(
        projectPath,
        ["script", "eval", "--file", relative, "--timeout", String(timeout)],
        timeout * 1000 + 10_000,
      );
      return jsonResult({
        ok: result.code === 0,
        output: trim(`${result.stdout}\n${result.stderr}`),
      });
    },
  };
}

export function buildWindowsTool() {
  return {
    name: "unity_build_windows",
    label: "Build Windows player",
    description:
      "Build a StandaloneWindows64 player. Success requires result Succeeded, a non-empty exe, and the matching _Data directory. Compiler errors are returned and the build is not started.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        outputExe: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const state = await loadState(projectPath);
      const criteria = await readFile(
        path.join(workflowDir(projectPath), "ACCEPTANCE_CRITERIA.md"),
        "utf8",
      ).catch(() => "");
      Object.assign(state, interactionRequirements(criteria), {
        visualRequired: hasVisualCriteria(criteria),
      });
      const versionProblem = await projectVersionError(projectPath);
      if (versionProblem) return versionFailure(versionProblem);
      const compileStatus = await unity(projectPath, ["script", "recompile_status"], 30_000);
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
      const startHead = await gitHead(projectPath);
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
        const problem =
          !state.editorVerified ||
          state.editorVerifiedHead !== startHead ||
          !state.verifiedScenePath
            ? "Commit source and record EDITOR_VERIFIED: reopen saved startup scene, inspect a fresh Game View, supply scenePath, screenshotPath and visualEvidence. For interactive tasks include input evidence."
            : await startupSceneError(projectPath, state.verifiedScenePath, false);
        if (problem) {
          return jsonResult({ ok: false, reason: problem, recipe: developerRecipes("build") });
        }
      }
      const previousHashes = state.buildSceneHashes;
      const previousFailed = state.qaFailed;
      const outputExe = resolveInside(
        projectPath,
        stringValue(params.outputExe) ??
          path.join("Builds", `Windows-${Date.now()}`, `${path.basename(projectPath)}.exe`),
      );
      if (!outputExe || !outputExe.toLowerCase().endsWith(".exe"))
        return jsonResult({
          ok: false,
          reason: "outputExe must be inside project and end in .exe",
        });
      if ((await fileExists(outputExe)) || (await fileExists(dataDirForExe(outputExe))))
        return jsonResult({
          ok: false,
          reason: "Use a fresh output folder, never overwrite the previous build.",
        });
      state.stage = "COMPILED";
      state.buildVerified = false;
      state.qaVerified = false;
      state.buildPath = outputExe;
      state.buildSourceHead = startHead;
      state.buildId = undefined;
      state.exeSha256 = undefined;
      await saveState(state);
      await mkdir(path.dirname(outputExe), { recursive: true });
      const built = await unity(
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
      let status = parseBuild((await unity(projectPath, ["build", "status"], 30_000)).stdout);
      const deadline = Date.now() + 120_000;
      while (
        (!status.result || /running|queued|progress/i.test(status.result)) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 15000));
        status = parseBuild((await unity(projectPath, ["build", "status"], 30_000)).stdout);
      }
      const statusText = `${built.stdout}\nresult: ${status.result ?? "missing"} id: ${status.id ?? "none"}`;
      const exeOk = await fileExists(outputExe);
      const exeSize = exeOk ? ((await stat(outputExe).catch(() => undefined))?.size ?? 0) : 0;
      const dataOk = await fileExists(dataDirForExe(outputExe));
      const playerOk = await fileExists(path.join(path.dirname(outputExe), "UnityPlayer.dll"));
      state.buildPath = outputExe;
      state.buildId = status.id;
      const ok =
        built.code === 0 &&
        status.result === "Succeeded" &&
        exeOk &&
        exeSize > 0 &&
        dataOk &&
        playerOk;
      const head = await gitHead(projectPath);
      const exeHash = ok ? await sha256File(outputExe) : undefined;
      const endDirty = await gitDirty(projectPath);
      const sameSource = Boolean(
        head && (head === startHead || (await sameUnitySource(projectPath, startHead, head))),
      );
      state.buildVerified = Boolean(
        ok && status.id && exeHash && head && sameSource && !startDirty && !endDirty,
      );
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
        `\n## Build ${new Date().toISOString()}\nProject: ${projectPath}\nHEAD: ${head ?? "unknown"}\nBuild: ${outputExe}\nResult: ${status.result ?? "unknown"}; verified: ${state.buildVerified}\nWarning: ${state.buildWarning ?? "none"}\nNext: ${ok ? "Observe existing build against requested criteria" : "Inspect build log and fix only the cause"}\n`,
        "utf8",
      );
      return jsonResult({
        ok: state.buildVerified,
        result: status.result ?? "missing",
        buildId: status.id,
        outputExe,
        dataDir: dataDirForExe(outputExe),
        output: trim(statusText),
        warning: state.buildWarning,
        sourceHeadAtStart: startHead,
        sourceHeadAtEnd: head,
        sourceDirtyAtEnd: endDirty,
        reason: state.buildVerified
          ? "Build verified. Give QA the exact outputExe in its original directory; do not relocate files."
          : !ok
            ? "Build did not produce a complete player with UnityPlayer.dll."
            : !status.id || !exeHash
              ? "Build identity is incomplete (buildId or EXE hash missing). Inspect the recorded output."
              : "Build succeeded but source changed during build. Inspect git status --short -- Assets Packages ProjectSettings. Commit only intended source changes (including Unity-generated render/settings assets), reopen the saved scene, capture a fresh Game View on that HEAD, record EDITOR_VERIFIED, then rebuild once. Do not commit IDE files or evidence.",
      });
    },
  };
}

export function inspectTool() {
  return {
    name: "workflow_inspect",
    label: "Inspect existing Unity work",
    description:
      "Read actual Git status and build evidence. If a terminal Developer left no recorded executable, recovery is recorded automatically. If a build exists or an operation is blocked, provide recoveryNote describing the observed result and changed strategy.",
    parameters: Type.Object({
      projectPath: Type.String(),
      recoveryNote: Type.Optional(Type.String()),
    }),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!(await canPersist(projectPath))) {
        if (!underProjects(projectPath)) {
          return jsonResult({ ok: false, reason: "Unknown Unity project" });
        }
        const pending = await loadState(projectPath);
        if (pending.recoveryPending) {
          pending.recoveryPending = false;
          await saveState(pending);
        }
        return jsonResult({
          ok: true,
          projectPath,
          state: publicState(pending),
          next: "Project not initialized. Delegate exact-root creation and implementation to Developer.",
        });
      }
      const state = await loadState(projectPath);
      const status = await runCommand("git", ["-C", projectPath, "status", "--short"], 15000);
      const diff = await runCommand("git", ["-C", projectPath, "diff", "--stat"], 15000);
      const progressPath = path.join(workflowDir(projectPath), "TASK_PROGRESS.md");
      const progress = await readFile(progressPath, "utf8").catch(() => "");
      const buildExists = Boolean(state.buildPath && (await fileExists(state.buildPath)));
      const note =
        stringValue(params.recoveryNote) ??
        (state.recoveryPending && !state.buildVerified && !status.code && !diff.code
          ? `No verified build exists. Git status: ${status.stdout.slice(0, 1500)}. Reassign Developer to inspect the existing scene/source, fix ${state.lastError ?? "missing verified build"}, and register a fresh build without recreating the project.`
          : undefined);
      if (note && !status.code && !diff.code) {
        state.recoveryPending = false;
        if (state.stage === "BLOCKED" && (state.qaInfrastructureFailures ?? 0) >= 5) {
          // An agent note cannot clear the infrastructure retry ceiling.
          return jsonResult({ ok: false, reason: state.blockedReason, state: publicState(state) });
        }
        // Explicit recovery review permits a new strategy, without marking compilation/build successful.
        if (stringValue(params.recoveryNote) && state.blockedFingerprints.length > 0) {
          state.failures = [];
          state.blockedFingerprints = [];
          state.consecutiveFailures = 0;
          if (state.stage === "BLOCKED") state.stage = state.previousStage ?? "NEW";
          state.blockedReason = undefined;
        }
        await mkdir(path.dirname(progressPath), { recursive: true });
        await appendFile(
          path.join(workflowDir(projectPath), "RECOVERY_HISTORY.md"),
          `\n## Recovery ${new Date().toISOString()}\n${note}\n`,
          "utf8",
        );
        await saveState(state);
      }
      return jsonResult({
        ok: status.code === 0 && diff.code === 0,
        recoveryRecorded: Boolean(note && !status.code && !diff.code),
        projectPath,
        head: await gitHead(projectPath),
        gitStatus: status.stdout || status.stderr,
        diff: diff.stdout,
        state: publicState(state),
        finalReceipt: approvedBuildReceipt(state),
        buildExists: Boolean(state.buildPath && (await fileExists(state.buildPath))),
        dataExists: Boolean(state.buildPath && (await fileExists(dataDirForExe(state.buildPath)))),
        progress: progress.slice(-5000),
        next: state.qaVerified
          ? "SUCCESS: independent QA is recorded for the verified build. Report the result."
          : state.buildVerified && buildExists
            ? "READY_FOR_QA: verify the exact recorded outputExe in its original directory; do not rebuild or move it."
            : buildExists
              ? "Existing build is unregistered. Delegate Developer to register a fresh verified build; do not spawn QA or edit game code merely to fix registration."
              : "No recorded build. Spawn Developer with only missing criteria; inspect source/scene and fresh logs before edits. For blocked operations, supply recoveryNote describing the changed strategy.",
      });
    },
  };
}
