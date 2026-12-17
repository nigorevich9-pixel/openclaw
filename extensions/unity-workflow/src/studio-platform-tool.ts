import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { jsonResult } from "./support.js";

const ticketsUrl = pathToFileURL(
  "D:/Projects/unity-game-studio/workflows/platform/tickets.mjs",
).href;
const directorUrl = pathToFileURL(
  "D:/Projects/unity-game-studio/workflows/platform/director.mjs",
).href;

const allowed = new Set(["platform-engineer", "product-director", "observer", "qa"]);

export function studioPlatformTool(ctx: { agentId?: string }) {
  if (!ctx.agentId || !allowed.has(ctx.agentId)) return null;
  const agentId = ctx.agentId;
  return {
    name: "studio_platform",
    label: "Studio platform queue",
    description:
      "Durable infrastructure tickets and the product director's dependency choice. Platform Engineer cannot confirm a ticket. Product Director chooses the next unblocked product. Records survive a process restart.",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("tickets_list"),
          Type.Literal("tickets_propose"),
          Type.Literal("tickets_confirm"),
          Type.Literal("director_next"),
          Type.Literal("director_status"),
        ]),
        id: Type.Optional(Type.String()),
        proposal: Type.Optional(Type.String()),
        evidence: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    async execute(_callId: string, params: Record<string, unknown>) {
      const action = String(params.action ?? "");
      try {
        if (action === "tickets_propose" && agentId !== "platform-engineer") {
          return jsonResult({ ok: false, reason: "Only Platform Engineer proposes a fix" });
        }
        if (action === "tickets_confirm" && agentId !== "qa" && agentId !== "observer") {
          return jsonResult({ ok: false, reason: "Only an independent agent confirms a fix" });
        }
        if (
          (action === "director_next" || action === "director_status") &&
          agentId !== "product-director" &&
          agentId !== "observer"
        ) {
          return jsonResult({
            ok: false,
            reason: "Only Product Director chooses the next product",
          });
        }
        if (action === "director_next" && agentId !== "product-director") {
          return jsonResult({ ok: false, reason: "Observer reads status and does not queue" });
        }
        const tickets = await import(ticketsUrl);
        const store = tickets.loadStore();
        if (action === "tickets_list") return jsonResult({ ok: true, tickets: store.tickets });
        if (action === "tickets_propose") {
          const ticket = tickets.proposeTicket(
            store,
            String(params.id ?? ""),
            String(params.proposal ?? ""),
          );
          tickets.saveStore(tickets.storePath(), store);
          return jsonResult({ ok: true, ticket });
        }
        if (action === "tickets_confirm") {
          const ticket = tickets.confirmTicket(
            store,
            String(params.id ?? ""),
            agentId,
            String(params.evidence ?? ""),
          );
          tickets.saveStore(tickets.storePath(), store);
          return jsonResult({ ok: true, ticket });
        }
        const director = await import(directorUrl);
        const memory = director.loadMemory();
        if (action === "director_status") {
          return jsonResult({ ok: true, memory, tickets: store.tickets });
        }
        const choice = director.chooseNext({ tickets: store.tickets, memory });
        director.saveMemory(director.memoryPath(), {
          blocked: choice.blocked,
          queued: choice.queued,
        });
        return jsonResult({ ok: true, choice });
      } catch (error) {
        return jsonResult({ ok: false, reason: String(error) });
      }
    },
  };
}
