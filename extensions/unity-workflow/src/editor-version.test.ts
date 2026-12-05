import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { editorVersionError, explicitEditorVersionError, PINNED_EDITOR } from "./editor-version.ts";
import { createProjectTool } from "./tools.ts";

test("the model cannot choose an older or newer editor", async () => {
  assert.equal(editorVersionError(PINNED_EDITOR), undefined);
  for (const version of ["2023.2.15f1", "6000.6.8f1"]) {
    const result = await createProjectTool().execute("test", {
      name: "never-created",
      outputDir: "D:/Projects",
      editorVersion: version,
    });
    assert.equal(JSON.parse(result.content[0]!.text).errorCode, "UNITY_VERSION_MISMATCH");
    assert.match(
      explicitEditorVersionError("unity projects open --editor-version " + version) ?? "",
      /UNITY_VERSION_MISMATCH/,
    );
  }
  assert.equal(
    explicitEditorVersionError("unity projects open --editor-version 6000.6.7f1"),
    undefined,
  );
});

test(
  "an existing wrong-version project is rejected without modification",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await mkdtemp("D:/Projects/.unity-version-test-");
    const versionFile = path.join(root, "ProjectSettings", "ProjectVersion.txt");
    const manifest = path.join(root, "Packages", "manifest.json");
    try {
      await mkdir(path.dirname(versionFile));
      await mkdir(path.dirname(manifest));
      await writeFile(versionFile, "m_EditorVersion: 2023.2.15f1");
      await writeFile(manifest, "{}");
      const result = await createProjectTool().execute("test", {
        name: path.basename(root),
        outputDir: path.dirname(root),
      });
      assert.equal(JSON.parse(result.content[0]!.text).errorCode, "UNITY_VERSION_MISMATCH");
      assert.equal(await readFile(versionFile, "utf8"), "m_EditorVersion: 2023.2.15f1");
    } finally {
      await rm(versionFile, { force: true });
      await rm(manifest, { force: true });
      await import("node:fs/promises").then(async ({ rmdir }) => {
        await rmdir(path.dirname(versionFile));
        await rmdir(path.dirname(manifest));
        await rmdir(root);
      });
    }
  },
);
