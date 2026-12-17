import { describe, expect, it } from "vitest";
import { studioPlatformTool } from "./studio-platform-tool.js";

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
    expect(confirmed?.details).toMatchObject({ ok: false });
    expect(String((confirmed?.details as { reason?: string }).reason)).toMatch(/independent/);
    expect(queued?.details).toMatchObject({ ok: false });
    expect(String((queued?.details as { reason?: string }).reason)).toMatch(/does not queue/);
  });
});
