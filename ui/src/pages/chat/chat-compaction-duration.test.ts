import { expect, it } from "vitest";
import { buildChatItems } from "./chat-thread-build.ts";
import { createProps } from "./chat-thread.test-support.ts";

it("shows a recorded compaction duration and leaves an old divider unchanged", () => {
  const timed = buildChatItems(
    createProps({
      messages: [
        {
          role: "system",
          timestamp: 2_000,
          __openclaw: {
            kind: "compaction",
            id: "checkpoint-timed",
            tokensBefore: 900_000,
            tokensAfter: 24_700,
            durationMs: 1_500,
          },
        },
      ],
    }),
  );
  const timedDivider = timed.find((item) => item.kind === "divider");
  const metric = timedDivider?.kind === "divider" ? timedDivider.metric : undefined;
  expect(metric).toMatch(/875\.3k/);
  expect(metric).toMatch(/97\.3%/);
  expect(metric).toMatch(/· 1s$/);

  const old = buildChatItems(
    createProps({
      messages: [
        {
          role: "system",
          timestamp: 2_000,
          __openclaw: { kind: "compaction", id: "checkpoint-old" },
        },
      ],
    }),
  );
  const oldDivider = old.find((item) => item.kind === "divider");
  expect(oldDivider).toMatchObject({ kind: "divider" });
  expect(oldDivider).not.toHaveProperty("metric");
});
