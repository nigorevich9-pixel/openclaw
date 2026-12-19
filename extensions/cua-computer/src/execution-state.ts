import type { CuaExecutionResources } from "./execution-resources.js";
import type { CuaRecordingState } from "./recording-actions.js";
import type { HoldAuditEntry } from "./windows-key-hold.js";

export type CuaExecutionState = {
  resources: CuaExecutionResources;
  recording: CuaRecordingState;
  /** Optional hold_key audit sink owned by the plugin host (U1 audit log). */
  audit?: (entry: HoldAuditEntry) => void;
};
