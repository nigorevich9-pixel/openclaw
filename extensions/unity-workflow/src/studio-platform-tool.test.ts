import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CANONICAL_PLATFORM_DIR, studioPlatformTool } from "./studio-platform-tool.js";

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "pe-8985-"));
}

function writeStore(dir: string, tickets: unknown[]): string {
  writeFileSync(path.join(dir, "tickets.json"), JSON.stringify({ tickets }, null, 2), "utf8");
  return path.join(dir, "tickets.json");
}

function fakeTicketsModule(overrides: {
  storePath?: (directory?: string) => string;
  loadStore?: (file?: string) => { tickets: Array<Record<string, unknown>> };
  saveStore?: (file: string, store: { tickets: unknown[] }) => void;
  proposeTicket?: (
    store: { tickets: Array<Record<string, unknown>> },
    id: string,
    proposal: string,
  ) => Record<string, unknown>;
  confirmTicket?: (
    store: { tickets: Array<Record<string, unknown>> },
    id: string,
    actor: string,
    evidence: string,
  ) => Record<string, unknown>;
}) {
  return {
    storePath:
      overrides.storePath ?? ((directory?: string) => path.join(directory ?? "", "tickets.json")),
    loadStore:
      overrides.loadStore ??
      ((file?: string) => {
        const parsed = JSON.parse(readFileSync(file ?? "", "utf8"));
        return { tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [] };
      }),
    saveStore:
      overrides.saveStore ??
      ((file: string, store: { tickets: unknown[] }) => {
        writeFileSync(file, JSON.stringify({ tickets: store.tickets }, null, 2), "utf8");
      }),
    proposeTicket:
      overrides.proposeTicket ??
      ((store: { tickets: Array<Record<string, unknown>> }, id: string, proposal: string) => {
        const ticket = store.tickets.find((row) => row.id === id);
        if (!ticket || ticket.status !== "open") {
          throw new Error("Ticket is not open");
        }
        ticket.proposal = proposal;
        return ticket;
      }),
    confirmTicket:
      overrides.confirmTicket ??
      ((
        store: { tickets: Array<Record<string, unknown>> },
        id: string,
        _actor: string,
        evidence: string,
      ) => {
        const ticket = store.tickets.find((row) => row.id === id);
        if (!ticket) {
          throw new Error("Unknown ticket");
        }
        ticket.status = "ready";
        ticket.evidence = evidence;
        return ticket;
      }),
  };
}

describe("studio platform tool", () => {
  it("is limited to the studio roles that own the queue", () => {
    for (const agentId of ["main", "developer"]) {
      expect(studioPlatformTool({ agentId })).toBeNull();
    }
    expect(studioPlatformTool({ agentId: "platform-engineer" })?.name).toBe("studio_platform");
    expect(studioPlatformTool({ agentId: "product-director" })?.name).toBe("studio_platform");
  });

  it("refuses self-confirmation and observer queueing without touching the store", async () => {
    const engineer = studioPlatformTool({ agentId: "platform-engineer" });
    const observer = studioPlatformTool({ agentId: "observer" });
    expect(engineer).toBeTruthy();
    expect(observer).toBeTruthy();
    const confirmed = await engineer?.execute("1", {
      action: "tickets_confirm",
      id: "x",
      evidence: "measured",
    });
    const queued = await observer?.execute("2", { action: "director_next" });
    expect(confirmed?.details).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/independent/),
    });
    expect(queued?.details).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/does not queue/),
    });
  });

  it("pins the explicit canonical store directory", () => {
    expect(CANONICAL_PLATFORM_DIR).toBe("D:\\Projects\\unity-game-studio\\workflows\\platform");
  });

  it("fails loud with diagnostics when the store file is missing, never an empty queue", async () => {
    const dir = tempDir();
    try {
      const tool = studioPlatformTool(
        { agentId: "platform-engineer" },
        { platformDir: dir, importTickets: async () => fakeTicketsModule({}) },
      );
      const listed = await tool?.execute("1", { action: "tickets_list" });
      expect(listed?.details).toMatchObject({ ok: false });
      const details = listed?.details as { reason?: string; diagnostics?: Record<string, unknown> };
      expect(String(details.reason)).toMatch(/missing/i);
      expect(details.diagnostics?.canonicalExists).toBe(false);
      expect(details.diagnostics?.canonicalStorePath).toBe(path.resolve(dir, "tickets.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists tickets from an explicit store file", async () => {
    const dir = tempDir();
    try {
      writeStore(dir, [
        { id: "t1", status: "open" },
        { id: "t2", status: "ready" },
      ]);
      const tool = studioPlatformTool(
        { agentId: "product-director" },
        { platformDir: dir, importTickets: async () => fakeTicketsModule({}) },
      );
      const listed = await tool?.execute("1", { action: "tickets_list" });
      expect(listed?.details).toMatchObject({ ok: true });
      expect(listed?.details).toHaveProperty("tickets");
      const details = listed?.details as { tickets?: unknown[] } | undefined;
      expect(details?.tickets).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to save an empty view over a non-empty store (confirm path)", async () => {
    const dir = tempDir();
    try {
      const file = writeStore(dir, [
        { id: "t1", status: "open" },
        { id: "t2", status: "open" },
      ]);
      const tool = studioPlatformTool(
        { agentId: "qa" },
        {
          platformDir: dir,
          importTickets: async () =>
            fakeTicketsModule({
              // A broken load path yields an empty view while the file is intact;
              // the mutation reports success without populating the view.
              loadStore: () => ({ tickets: [] }),
              confirmTicket: () => ({ id: "ghost", status: "ready" }),
            }),
        },
      );
      const confirmed = await tool?.execute("1", {
        action: "tickets_confirm",
        id: "t1",
        evidence: "x",
      });
      expect(confirmed?.details).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/empty ticket view/i),
      });
      // The canonical file must be untouched.
      const persisted = JSON.parse(readFileSync(file, "utf8")) as { tickets: unknown[] };
      expect(persisted.tickets).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to save an empty view over a non-empty store (propose path)", async () => {
    const dir = tempDir();
    try {
      const file = writeStore(dir, [{ id: "t1", status: "open" }]);
      const tool = studioPlatformTool(
        { agentId: "platform-engineer" },
        {
          platformDir: dir,
          importTickets: async () =>
            fakeTicketsModule({
              loadStore: () => ({ tickets: [] }),
              proposeTicket: () => ({ id: "ghost", proposal: "p" }),
            }),
        },
      );
      const proposed = await tool?.execute("1", {
        action: "tickets_propose",
        id: "t1",
        proposal: "fix",
      });
      expect(proposed?.details).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/empty ticket view/i),
      });
      const persisted = JSON.parse(readFileSync(file, "utf8")) as { tickets: unknown[] };
      expect(persisted.tickets).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows saving an empty view when the store file is genuinely empty", async () => {
    const dir = tempDir();
    try {
      const file = writeStore(dir, []);
      const tool = studioPlatformTool(
        { agentId: "platform-engineer" },
        {
          platformDir: dir,
          importTickets: async () =>
            fakeTicketsModule({
              loadStore: () => ({ tickets: [] }),
              // Reports success without populating the view; the file holds no
              // tickets, so persisting the empty view loses nothing.
              proposeTicket: () => ({ id: "ghost", proposal: "p" }),
            }),
        },
      );
      const proposed = await tool?.execute("1", {
        action: "tickets_propose",
        id: "t1",
        proposal: "fix",
      });
      expect(proposed?.details).toMatchObject({ ok: true });
      const persisted = JSON.parse(readFileSync(file, "utf8")) as { tickets: unknown[] };
      expect(persisted.tickets).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves a mutated non-empty view normally", async () => {
    const dir = tempDir();
    try {
      const file = writeStore(dir, [{ id: "t1", status: "open" }]);
      const tool = studioPlatformTool(
        { agentId: "qa" },
        { platformDir: dir, importTickets: async () => fakeTicketsModule({}) },
      );
      const confirmed = await tool?.execute("1", {
        action: "tickets_confirm",
        id: "t1",
        evidence: "measured translation and rotation",
      });
      expect(confirmed?.details).toMatchObject({ ok: true });
      const persisted = JSON.parse(readFileSync(file, "utf8")) as {
        tickets: Array<{ status?: string }>;
      };
      expect(persisted.tickets[0]?.status).toBe("ready");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tickets_diag reports resolved path, existsSync, size, count and module resolution", async () => {
    const dir = tempDir();
    try {
      writeStore(dir, [
        { id: "t1", status: "open" },
        { id: "t2", status: "open" },
      ]);
      const elsewhere = path.join(tempDir(), "tickets.json");
      const tool = studioPlatformTool(
        { agentId: "platform-engineer" },
        {
          platformDir: dir,
          importTickets: async () => fakeTicketsModule({ storePath: () => elsewhere }),
        },
      );
      const diag = await tool?.execute("1", { action: "tickets_diag" });
      expect(diag?.details).toMatchObject({ ok: true });
      const details = diag?.details as { diagnostics?: Record<string, unknown> } | undefined;
      const diagnostics = details?.diagnostics;
      expect(diagnostics).toBeDefined();
      expect(diagnostics?.canonicalStorePath).toBe(path.resolve(dir, "tickets.json"));
      expect(diagnostics?.canonicalExists).toBe(true);
      expect(Number(diagnostics?.sizeBytes)).toBeGreaterThan(0);
      expect(diagnostics?.ticketCount).toBe(2);
      expect(diagnostics?.moduleStorePath).toBe(path.resolve(elsewhere));
      expect(diagnostics?.moduleStorePathMatchesCanonical).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tickets_diag survives a failing tickets module import", async () => {
    const dir = tempDir();
    try {
      writeStore(dir, [{ id: "t1", status: "open" }]);
      const tool = studioPlatformTool(
        { agentId: "platform-engineer" },
        {
          platformDir: dir,
          importTickets: async () => {
            throw new Error("loader context broken");
          },
        },
      );
      const diag = await tool?.execute("1", { action: "tickets_diag" });
      expect(diag?.details).toMatchObject({ ok: true });
      const details = diag?.details as { diagnostics?: Record<string, unknown> } | undefined;
      const diagnostics = details?.diagnostics;
      expect(diagnostics).toBeDefined();
      expect(diagnostics?.canonicalExists).toBe(true);
      expect(diagnostics?.ticketCount).toBe(1);
      expect(String(diagnostics?.importError)).toMatch(/loader context broken/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses unknown actions instead of falling through to the director path", async () => {
    const dir = tempDir();
    try {
      writeStore(dir, [{ id: "t1", status: "open" }]);
      const tool = studioPlatformTool(
        { agentId: "platform-engineer" },
        { platformDir: dir, importTickets: async () => fakeTicketsModule({}) },
      );
      const bogus = await tool?.execute("1", { action: "tickets_clobber" });
      expect(bogus?.details).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/Unknown action/),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
