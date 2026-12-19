import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { unityWaitExhaustedNote } from "./desktop.js";
import { bindSession, loadState, projectForSession, workflowDir } from "./io.js";
import { knowledgeAdvice } from "./knowledge.js";
import { productPaused } from "./product-pause.js";
import { requestedUnityRoot, stateSummary } from "./support.js";

type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];

export function registerWorkflowPrompt(api: Api, boundSessions: Set<string>): void {
  api.on("before_prompt_build", async (event, ctx) => {
    let projectPath = await projectForSession(ctx.sessionKey);
    if (!projectPath && ctx.agentId === "main" && ctx.sessionKey) {
      projectPath = requestedUnityRoot(event);
      if (projectPath) {
        await bindSession(ctx.sessionKey, projectPath, "manager");
        await mkdir(workflowDir(projectPath), { recursive: true });
      }
    }
    if (projectPath && ctx.sessionKey) boundSessions.add(ctx.sessionKey);
    const paused = projectPath ? await productPaused(projectPath) : false;
    const state = projectPath ? await loadState(projectPath) : undefined;
    const note = unityWaitExhaustedNote(`${event.prompt ?? ""}\n${event.currentUserMessage ?? ""}`);
    const progress = projectPath
      ? await readFile(path.join(workflowDir(projectPath), "TASK_PROGRESS.md"), "utf8").catch(
          () => "",
        )
      : "";
    return {
      prependContext: [
        projectPath && ctx.agentId === "main" && !paused
          ? `Workflow documentation: ${workflowDir(projectPath)}. Manager: write acceptance criteria there and spawn Developer even if the product does not exist. Only Developer may create, edit and build the product. TASK_PROGRESS.md is current notes only; machine state overrides all history.`
          : "",
        paused
          ? "PRODUCT_PAUSED_BY_OWNER: read-only discussion; do not resume, delegate or modify this product."
          : stateSummary(state, ctx.agentId === "main"),
        state?.lastError ? knowledgeAdvice(state.lastError) : "",
        note,
        progress.slice(-5000),
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  });
}
