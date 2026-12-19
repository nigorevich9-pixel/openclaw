import assert from "node:assert/strict";
import test from "node:test";
import { pauseAdmission } from "./product-pause.ts";

const hero = "d:\\projects\\hero-clicker-battle";
const sandbox = "D:/Projects/sandbox-3d-prototype";
const check = (tool: string, params: Record<string, unknown>, project?: string) =>
  pauseAdmission({
    tool,
    params,
    projects: [project],
    paused: [hero],
    lookup: async (key) => (key === "old-manager" ? hero : undefined),
  });

test("paused bound sessions cannot spawn or continue, but can inspect", async () => {
  for (const [tool, params] of [
    ["sessions_spawn", { agentId: "developer" }],
    ["dispatch_action", { id: "unity:workflow_advance", args: { stage: "COMPILED" } }],
    ["exec", { command: "git status" }],
    ["edit", { path: "Assets/Game.cs" }],
    ["subagents", { action: "steer" }],
  ] as const) {
    assert.match(
      (await check(tool, params, "D:/Projects/Hero-Clicker-Battle/")) ?? "",
      /PRODUCT_PAUSED_BY_OWNER/,
    );
  }
  assert.equal(await check("read", { path: "Assets/Game.cs" }, hero), undefined);
  assert.equal(await check("workflow_inspect", {}, hero), undefined);
  assert.equal(await check("sessions_spawn", { agentId: "developer" }, sandbox), undefined);
});

test("unbound Director cannot delegate or write to paused project", async () => {
  assert.match(
    (await check("dispatch_action", {
      id: "sessions_send",
      args: { sessionKey: "old-manager" },
    })) ?? "",
    /PRODUCT_PAUSED_BY_OWNER/,
  );
  assert.match(
    (await check("exec", {
      command: "Set-Content D:/Projects/.unity-workflows/hero-clicker-battle/unity-workflow.json x",
    })) ?? "",
    /PRODUCT_PAUSED_BY_OWNER/,
  );
  assert.match(
    (await check("sessions_spawn", { task: "implement D:/Projects/hero-clicker-battle" })) ?? "",
    /PRODUCT_PAUSED_BY_OWNER/,
  );
  assert.equal(await check("sessions_send", { sessionKey: "platform-engineer" }), undefined);
});
