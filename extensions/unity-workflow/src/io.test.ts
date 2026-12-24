import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadState, saveState, statePath, workflowDir } from "./io.ts";
import { emptyState } from "./logic.ts";

// BL-026: concurrent handlers in one gateway process used to share the
// `<pid>.tmp` name in saveState and collided on rename (EPERM/ENOENT), while
// loadState silently returned emptyState on any read error, turning a
// transient race into a false EDITOR_VIEWPORT_MISMATCH refusal.

async function makeProject(): Promise<{ root: string; project: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "uw-io-test-"));
  const project = path.join(root, "product");
  await mkdir(project, { recursive: true });
  return { root, project };
}

test("concurrent saveState calls do not collide on the temp name", async () => {
  const { root, project } = await makeProject();
  try {
    const states = Array.from({ length: 8 }, (_, index) => {
      const state = emptyState(project);
      state.consecutiveFailures = index;
      return state;
    });
    await Promise.all(states.map((state) => saveState(state)));
    const parsed = JSON.parse(await readFile(statePath(project), "utf8")) as { version: number };
    assert.equal(parsed.version, 1);
    const leftovers = (await readdir(workflowDir(project))).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadState returns emptyState only for a genuinely missing file", async () => {
  const { root, project } = await makeProject();
  try {
    const state = await loadState(project);
    assert.equal(state.version, 1);
    assert.equal(state.projectPath, project);
    assert.equal(state.stage, "NEW");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadState surfaces a read failure instead of a silent emptyState", async () => {
  const { root, project } = await makeProject();
  try {
    await mkdir(statePath(project), { recursive: true }); // a directory where the file must be
    await assert.rejects(() => loadState(project), /state read failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadState falls back to the legacy location when the primary file is missing", async () => {
  const { root, project } = await makeProject();
  try {
    const legacy = emptyState(project);
    legacy.stage = "COMPILED";
    await mkdir(path.join(project, ".openclaw"), { recursive: true });
    await writeFile(
      path.join(project, ".openclaw", "unity-workflow.json"),
      JSON.stringify(legacy),
      "utf8",
    );
    const state = await loadState(project);
    assert.equal(state.stage, "COMPILED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadState surfaces corrupt state instead of an empty one", async () => {
  const { root, project } = await makeProject();
  try {
    await mkdir(workflowDir(project), { recursive: true });
    await writeFile(statePath(project), "{ not json", "utf8");
    await assert.rejects(() => loadState(project), /state read failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadState resets a state object that does not match the project", async () => {
  const { root, project } = await makeProject();
  try {
    await mkdir(workflowDir(project), { recursive: true });
    const foreign = emptyState(path.join(os.tmpdir(), "elsewhere"));
    await writeFile(statePath(project), JSON.stringify(foreign), "utf8");
    const state = await loadState(project);
    assert.equal(state.projectPath, project);
    assert.equal(state.stage, "NEW");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
