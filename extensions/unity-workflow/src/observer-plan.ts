import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { jsonResult } from "./support.js";

const plannerUrl = pathToFileURL(
  "D:/Projects/unity-game-studio/workflows/observer/planner.mjs",
).href;

export function observerPlanTool(ctx: { agentId?: string; sessionKey?: string }) {
  const key = ctx.sessionKey?.toLowerCase();
  if (
    ctx.agentId !== "observer" ||
    !key?.startsWith("agent:observer:") ||
    key.startsWith("agent:observer:night-shapes") ||
    key.includes(":subagent:") ||
    key.includes(":cron:")
  ) {
    return null;
  }
  return {
    name: "observer_plan",
    label: "Plan Unity features",
    description:
      "Observer chat only. list (optional id) reads plans. create/revise needs id, title and summary (full specification). plan needs id, architecture, ordered stages and optional project folder name. Drafts stay idle. Only queue with id on explicit user request.",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("create"),
          Type.Literal("revise"),
          Type.Literal("plan"),
          Type.Literal("queue"),
        ]),
        id: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        summary: Type.Optional(Type.String()),
        project: Type.Optional(Type.String()),
        architecture: Type.Optional(Type.String()),
        stages: Type.Optional(
          Type.Array(
            Type.Object(
              { title: Type.String(), objective: Type.String() },
              { additionalProperties: false },
            ),
          ),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_callId: string, params: Record<string, unknown>) {
      try {
        const { plan } = await import(plannerUrl);
        return jsonResult({ ok: true, result: plan(params) });
      } catch (error) {
        return jsonResult({ ok: false, reason: String(error) });
      }
    },
  };
}
