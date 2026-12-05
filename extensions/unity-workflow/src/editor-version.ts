import { readEditorVersion } from "./io.js";

export const PINNED_EDITOR = "6000.6.7f1";

export function editorVersionError(actual: string | undefined): string | undefined {
  return actual === PINNED_EDITOR
    ? undefined
    : `UNITY_VERSION_MISMATCH: expected ${PINNED_EDITOR}, found ${actual ?? "missing"}. Do not migrate or recreate the project; notify Manager.`;
}

export async function projectVersionError(projectPath: string) {
  return editorVersionError(await readEditorVersion(projectPath));
}

export function explicitEditorVersionError(command: string): string | undefined {
  const versions = [
    ...command.matchAll(
      /(?:--editor-version(?:=|\s+)|[\\/]Hub[\\/]Editor[\\/])["']?([\d.]+[abfp]\d+)/gi,
    ),
  ];
  return versions.map((match) => editorVersionError(match[1])).find(Boolean);
}
