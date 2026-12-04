import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { knowledgeAdvice } from "./knowledge.ts";

test("automatic knowledge retrieval prioritizes specific runtime causes and handles absent files", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "unity-kb-"));
  mkdirSync(path.join(root, "errors"));
  writeFileSync(
    path.join(root, "errors/TMP_DEFAULT_FONT_NULL.md"),
    "Import TMP essential resources",
  );
  writeFileSync(path.join(root, "errors/BLANK_SCREEN_INVISIBLE_OBJECTS.md"), "Check startup scene");
  writeFileSync(path.join(root, "errors/COMPILER_ERRORS.md"), "Inspect first C# error");
  const result = knowledgeAdvice("blue screen NullReferenceException TMP_Settings", root);
  assert.match(result, /Import TMP essential resources/);
  assert.match(result, /Check startup scene/);
  assert.match(knowledgeAdvice("error CS0136", root), /Inspect first C# error/);
  assert.equal(knowledgeAdvice("unrelated successful operation", root), "");
  assert.equal(knowledgeAdvice("PROJECT_ALREADY_EXISTS", root), "");
});
