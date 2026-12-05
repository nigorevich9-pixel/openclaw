import { readdir } from "node:fs/promises";
import path from "node:path";
import { dataDirForExe, sha256File } from "./io.js";

// Prefer explicit criteria markers; infer older MVP checklists only from positive requirements.
export function interactionRequirements(criteria: string): {
  interactiveRequired: boolean;
  scoreRequired: boolean;
} {
  const lines = criteria
    .split(/\r?\n/)
    .filter((line) => !/\b(?:no|not required|optional|without)\b|без |не требуется/i.test(line));
  const positive = lines.join("\n");
  const marker = criteria.match(/^\s*Interaction required:\s*(yes|no)\s*$/im)?.[1];
  const scoreRequired =
    /(?:score|counter|\u0441\u0447[\u0435\u0451]\u0442).*(?:by 1\b|\+1\b|\u043d\u0430 1\b|by one\b)/i.test(
      positive,
    );
  const interactiveRequired = marker
    ? marker.toLowerCase() === "yes"
    : scoreRequired ||
      /\b(?:clicking|clickable|player input|keyboard|movement|dragging|interactive)\b|клик|нажат|управлен|перемещен/i.test(
        positive,
      );
  return { interactiveRequired, scoreRequired: interactiveRequired && scoreRequired };
}

export function hasVisualCriteria(criteria: string): boolean {
  const marker = criteria.match(/^\s*Visual verification required:\s*(yes|no)\s*$/im);
  if (marker) {
    return marker[1]?.toLowerCase() === "yes";
  }
  return /\b(?:visual|visible|display|render|screen|shapes?|sprite|camera|canvas|UI|HUD|background|game view)\b|визуал|видим|виден|видна|видны|отображ|надпис|фигур|экран|интерфейс/i.test(
    criteria,
  );
}

export async function sceneHashes(exe: string): Promise<Record<string, string>> {
  const dir = dataDirForExe(exe);
  const files = (await readdir(dir).catch(() => []))
    .filter((name) => /^level\d+$|^sharedassets\d+\.assets$|^globalgamemanagers$/i.test(name))
    .sort();
  const hashes: Record<string, string> = {};
  for (const name of files) {
    const hash = await sha256File(path.join(dir, name));
    if (hash) hashes[name] = hash;
  }
  return hashes;
}

export function sameSceneHashes(
  previous?: Record<string, string>,
  next?: Record<string, string>,
): boolean {
  const keys = Object.keys(previous ?? {});
  return (
    keys.length > 0 &&
    keys.length === Object.keys(next ?? {}).length &&
    keys.every((key) => previous?.[key] === next?.[key])
  );
}
