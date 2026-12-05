import { readFileSync } from "node:fs";
import path from "node:path";
import type { WorkflowState } from "./logic.js";

export const UNITY_KB = "D:/Projects/unity-game-studio/knowledge-base";
const rules: Array<[RegExp, string]> = [
  [/TMP_Settings|defaultFontAsset|TMP_DEFAULT_FONT_NULL/i, "errors/TMP_DEFAULT_FONT_NULL.md"],
  [/\bCS\d{4}\b/i, "errors/COMPILER_ERRORS.md"],
  [
    /EDITOR_NOT_READY|PIPELINE_UNAVAILABLE|SCRIPT_TIMEOUT|COMPILE_STATUS_UNAVAILABLE|SAFE_MODE/i,
    "errors/EDITOR_PIPELINE_NOT_READY.md",
  ],
  [/PROJECT_ALREADY_EXISTS|project already exists/i, "errors/PROJECT_ALREADY_EXISTS.md"],
  [/INVALID_COMMAND_ARGS/i, "errors/INVALID_COMMAND_ARGS.md"],
  [
    /COMPUTER_DRIVER_UNAVAILABLE|COMPUTER_STALE_OBSERVATION/i,
    "errors/COMPUTER_DRIVER_UNAVAILABLE.md",
  ],
  [
    /blank screen|blue screen|black screen|empty scene|invisible|missing (?:sprites|figures|text)|not visible|синий экран|черный экран|чёрный экран|не видны|не отображаются/i,
    "errors/BLANK_SCREEN_INVISIBLE_OBJECTS.md",
  ],
  [
    /NullReferenceException|MissingReferenceException|UnassignedReferenceException/i,
    "errors/SCRIPT_REFERENCES_AND_NULL.md",
  ],
  [
    /Resources\.Load|sprite null|could not (?:find|load) sprite/i,
    "errors/ASSET_LOADING_AND_IMPORT.md",
  ],
  [
    /click.*(?:not working|does not|failed)|score.*(?:not increment|does not)|InputSystemUIInputModule|StandaloneInputModule|клик не работает|счётчик не увеличивается/i,
    "errors/INPUT_NOT_WORKING.md",
  ],
  [/SAVE_SCENE_DIALOG|SaveScene|changes.*lost/i, "errors/EDITOR_RUNTIME_AND_SCENE_PERSISTENCE.md"],
  [/BUILD_FAILED|BUILD_UNKNOWN/i, "recipes/WINDOWS-BUILD.md"],
];

export function knowledgeAdvice(symptom: string, root = UNITY_KB): string {
  const matches = rules.filter(([pattern]) => pattern.test(symptom)).slice(0, 2);
  return articleExcerpts(
    matches.map(([, relative]) => relative),
    root,
  );
}

export function developerRecipes(phase: "implementation" | "build", root = UNITY_KB): string {
  return articleExcerpts(
    phase === "build"
      ? ["recipes/WINDOWS-BUILD.md"]
      : ["recipes/WORLD-SPRITE-RENDERING.md", "recipes/STATIC-UI-TEXT.md"],
    root,
  );
}

// Spawn prompts carry references, not entire articles. Read the relevant recipe on demand.
export function developerRecipePointers(state: WorkflowState | undefined, visual: boolean): string {
  const buildOnly = Boolean(state?.editorVerified && !state.qaFailed && !state.buildVerified);
  const recipes = [
    ...(visual && !buildOnly
      ? ["WORLD-SPRITE-RENDERING.md", "CANVAS-IMAGE.md", "STATIC-UI-TEXT.md"]
      : []),
    "WINDOWS-BUILD.md",
  ];
  return [
    buildOnly
      ? "Resume at build verification: inspect HEAD and saved editor evidence, refresh only if stale, then call unity_build_windows. Do not recreate or redesign verified visuals without a concrete defect."
      : "Inspect existing source and implement only missing criteria.",
    `Relevant Unity KB recipes (read as needed): ${recipes.map((name) => `${UNITY_KB}/recipes/${name}`).join(", ")}.`,
  ].join("\n");
}

function articleExcerpts(files: string[], root: string): string {
  const hits = files.flatMap((relative) => {
    try {
      const article = readFileSync(path.join(root, relative), "utf8");
      const limit = 1800;
      const excerpt =
        article.length <= limit
          ? article
          : article.slice(0, limit).split("\n\n").slice(0, -1).join("\n\n");
      return [
        `Source: ${relative}\n${excerpt || article.slice(0, limit)}${article.length > limit ? `\nRead remaining details in ${path.join(root, relative)} if needed.` : ""}`,
      ];
    } catch {
      return [];
    }
  });
  return hits.length
    ? `Unity KB automatic retrieval (verify against fresh evidence):\n${hits.join("\n\n")}`
    : "";
}
