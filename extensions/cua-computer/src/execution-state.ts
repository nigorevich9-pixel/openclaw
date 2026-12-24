import type { CuaExecutionResources } from "./execution-resources.js";
import type { CuaRecordingState } from "./recording-actions.js";
import type { HoldAuditEntry } from "./windows-key-hold.js";
import type { KeyTapAuditEntry, MouseDragAuditEntry } from "./windows-mouse-hold.js";

export type CuaExecutionState = {
  resources: CuaExecutionResources;
  recording: CuaRecordingState;
  /** Optional host-owned bounded-gesture audit sink (U1 audit log). */
  audit?: (entry: HoldAuditEntry | MouseDragAuditEntry | KeyTapAuditEntry) => void;
};
