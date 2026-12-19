import { isRecord } from "@openclaw/normalization-core/record-coerce";

/**
 * Owner grant for one registered game window.
 * The computer tool is the capability owner. A plugin publishes the live
 * subject; it cannot widen the action set, the node, or any other tool.
 */
export const GAME_WINDOW_COMPUTER_ACTIONS = [
  "list_windows",
  "bring_to_front",
  "get_window_state",
  "left_click",
  "right_click",
  "left_click_drag",
  "type",
  "key",
  "hold_key",
] as const;

export function gameWindowGrantActions(): string {
  return GAME_WINDOW_COMPUTER_ACTIONS.join(", ");
}

export type GameWindowComputerAction = (typeof GAME_WINDOW_COMPUTER_ACTIONS)[number];

export type GameWindowSubject = {
  projectPath: string;
  exePath: string;
  exeSha256: string;
  pid: number;
  windowId: number;
};

export type GameWindowSubjectQuery = {
  agentId: string;
  sessionKey: string;
};

export type ListedGameWindow = {
  windowRef?: string;
  pid?: number;
  windowId?: number;
  [key: string]: unknown;
};

type GameWindowSubjectResolver = (
  query: GameWindowSubjectQuery,
) => Promise<GameWindowSubject | undefined>;

let resolver: GameWindowSubjectResolver | undefined;

/** One plugin owns the live build subject. A later registration replaces it. */
export function registerGameWindowSubjectResolver(next: GameWindowSubjectResolver): void {
  resolver = next;
}

export function resetGameWindowSubjectResolverForTests(): void {
  resolver = undefined;
}

export async function resolveGameWindowSubject(
  query: GameWindowSubjectQuery,
): Promise<GameWindowSubject | undefined> {
  const resolved = await resolver?.(query);
  return readGameWindowSubject(resolved);
}

/** Reject a subject that does not name one project, executable, process, and window. */
export function readGameWindowSubject(value: unknown): GameWindowSubject | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { projectPath, exePath, exeSha256, pid, windowId } = value;
  if (
    typeof projectPath !== "string" ||
    projectPath.trim() === "" ||
    typeof exePath !== "string" ||
    exePath.trim() === "" ||
    typeof exeSha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(exeSha256) ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof windowId !== "number" ||
    !Number.isSafeInteger(windowId) ||
    windowId <= 0
  ) {
    return undefined;
  }
  return {
    projectPath,
    exePath,
    exeSha256: exeSha256.toLowerCase(),
    pid,
    windowId,
  };
}

export function gameWindowSubjectKey(subject: GameWindowSubject): string {
  return `${subject.pid}:${subject.windowId}:${subject.exeSha256}:${subject.exePath.toLowerCase()}`;
}

export function isGameWindowComputerAction(action: string): action is GameWindowComputerAction {
  return (GAME_WINDOW_COMPUTER_ACTIONS as readonly string[]).includes(action);
}

/** Keep only the window whose process and window id match the registered build. */
export function matchingGameWindow<T extends ListedGameWindow>(
  windows: readonly T[],
  subject: GameWindowSubject,
): T | undefined {
  return windows.find(
    (window) =>
      window.pid === subject.pid &&
      window.windowId === subject.windowId &&
      typeof window.windowRef === "string" &&
      window.windowRef.length > 0,
  );
}
