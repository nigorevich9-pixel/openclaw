import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { jsonResult } from "./support.js";

// Canonical studio platform store directory. Explicit and absolute on purpose:
// the module-relative `here` inside tickets.mjs resolved to the wrong directory
// under the Gateway plugin loader and served a silently empty queue
// (ticket 8985cc356d7dc824). Never resolve the store from module identity.
export const CANONICAL_PLATFORM_DIR = "D:\\Projects\\unity-game-studio\\workflows\\platform";

interface TicketRow {
  id?: string;
  status?: string;
  [key: string]: unknown;
}

interface Store {
  tickets: TicketRow[];
  [key: string]: unknown;
}

interface TicketsModule {
  storePath(directory?: string): string;
  loadStore(file?: string): Store;
  saveStore(file: string, store: Store): void;
  proposeTicket(store: Store, id: string, proposal: string): TicketRow;
  confirmTicket(store: Store, id: string, actor: string, evidence: string): TicketRow;
}

interface StudioPlatformDeps {
  /** Test seam: overrides the canonical platform directory. Production always uses CANONICAL_PLATFORM_DIR. */
  platformDir?: string;
  /** Test seam: overrides the dynamic import of the tickets module. */
  importTickets?: () => Promise<TicketsModule>;
}

const allowed = new Set(["platform-engineer", "product-director", "observer", "qa"]);

function storeDiagnostics(
  platformDir: string,
  storeFile: string,
  moduleStorePath?: string,
): Record<string, unknown> {
  const exists = existsSync(storeFile);
  const sizeBytes = exists ? statSync(storeFile).size : 0;
  let ticketCount: number | null = null;
  let parseError = "";
  if (exists) {
    try {
      const parsed = JSON.parse(readFileSync(storeFile, "utf8"));
      ticketCount = Array.isArray(parsed.tickets) ? parsed.tickets.length : 0;
    } catch (error) {
      ticketCount = null;
      parseError = String(error);
    }
  }
  return {
    platformDir,
    canonicalStorePath: storeFile,
    canonicalExists: exists,
    sizeBytes,
    ticketCount,
    parseError: parseError || undefined,
    moduleStorePath,
    moduleStorePathMatchesCanonical:
      moduleStorePath === undefined ? undefined : moduleStorePath === storeFile,
  };
}

// Refuse to persist an empty ticket view over a store file that still holds
// tickets. The gateway-side empty-store incident showed a load path that could
// yield an empty view while the canonical file held the queue; saving that
// view would clobber it. An empty view over a genuinely empty (or absent) file
// is not a clobber and stays allowed.
function saveGuard(
  storeFile: string,
  view: Store,
): { ok: true } | { ok: false; reason: string; diagnostics: Record<string, unknown> } {
  if (view.tickets.length > 0) {
    return { ok: true };
  }
  if (!existsSync(storeFile)) {
    return { ok: true };
  }
  let fileTicketCount: number;
  try {
    const parsed = JSON.parse(readFileSync(storeFile, "utf8"));
    fileTicketCount = Array.isArray(parsed.tickets) ? parsed.tickets.length : -1;
  } catch {
    fileTicketCount = -1; // unparseable file: treat as holding data, refuse
  }
  if (fileTicketCount !== 0) {
    return {
      ok: false,
      reason: `Refusing to save an empty ticket view over the non-empty store at ${storeFile}.`,
      diagnostics: storeDiagnostics(path.dirname(storeFile), storeFile),
    };
  }
  return { ok: true };
}

export function studioPlatformTool(ctx: { agentId?: string }, deps: StudioPlatformDeps = {}) {
  if (!ctx.agentId || !allowed.has(ctx.agentId)) {
    return null;
  }
  const agentId = ctx.agentId;
  const platformDir = deps.platformDir ?? CANONICAL_PLATFORM_DIR;
  const storeFile = path.resolve(platformDir, "tickets.json");
  const importTickets =
    deps.importTickets ?? (() => import(pathToFileURL(path.join(platformDir, "tickets.mjs")).href));
  const directorUrl = pathToFileURL(path.join(platformDir, "director.mjs")).href;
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
          Type.Literal("tickets_diag"),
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
        if (action === "tickets_diag") {
          const diagnostics = storeDiagnostics(platformDir, storeFile);
          try {
            const tickets = await importTickets();
            Object.assign(
              diagnostics,
              storeDiagnostics(platformDir, storeFile, path.resolve(tickets.storePath())),
            );
          } catch (error) {
            diagnostics.importError = String(error);
          }
          return jsonResult({ ok: true, diagnostics });
        }
        if (
          action !== "tickets_list" &&
          action !== "tickets_propose" &&
          action !== "tickets_confirm" &&
          action !== "director_status" &&
          action !== "director_next"
        ) {
          return jsonResult({ ok: false, reason: `Unknown action: ${action}` });
        }
        // Fail-loud read path: a missing store file is a diagnostic failure,
        // never a silently empty queue.
        if (!existsSync(storeFile)) {
          return jsonResult({
            ok: false,
            reason: `Studio platform store is missing at ${storeFile}; refusing to serve an empty queue.`,
            diagnostics: storeDiagnostics(platformDir, storeFile),
          });
        }
        const tickets = await importTickets();
        const store = tickets.loadStore(storeFile);
        if (action === "tickets_list") {
          return jsonResult({ ok: true, tickets: store.tickets });
        }
        if (action === "tickets_propose") {
          const ticket = tickets.proposeTicket(
            store,
            String(params.id ?? ""),
            String(params.proposal ?? ""),
          );
          const guard = saveGuard(storeFile, store);
          if (!guard.ok) {
            return jsonResult({ ok: false, reason: guard.reason, diagnostics: guard.diagnostics });
          }
          tickets.saveStore(storeFile, store);
          return jsonResult({ ok: true, ticket });
        }
        if (action === "tickets_confirm") {
          const ticket = tickets.confirmTicket(
            store,
            String(params.id ?? ""),
            agentId,
            String(params.evidence ?? ""),
          );
          const guard = saveGuard(storeFile, store);
          if (!guard.ok) {
            return jsonResult({ ok: false, reason: guard.reason, diagnostics: guard.diagnostics });
          }
          tickets.saveStore(storeFile, store);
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
