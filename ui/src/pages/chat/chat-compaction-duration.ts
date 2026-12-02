import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatItem } from "../../lib/chat/chat-types.ts";

type DividerItem = Extract<ChatItem, { kind: "divider" }>;

export function withCompactionDuration(
  divider: DividerItem,
  source: {
    marker: Record<string, unknown> | null | undefined;
    raw: Record<string, unknown>;
  },
): DividerItem {
  const timing = {
    ...(source.marker ?? {}),
    ...(asRecord(asRecord(source.raw.details)?.openclawCompactionTiming) ?? {}),
  };
  const durationMs = timing.durationMs;
  if (
    divider.metric &&
    typeof durationMs === "number" &&
    Number.isFinite(durationMs) &&
    durationMs >= 0
  ) {
    const seconds = Math.floor(durationMs / 1000);
    divider.metric +=
      seconds < 60 ? ` · ${seconds}s` : ` · ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }
  return divider;
}
