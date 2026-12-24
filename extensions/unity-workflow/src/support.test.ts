import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { observeFailure } from "./failure-policy.ts";
import {
  criteriaProductRoot,
  resolveProject,
  wake,
  isDeferredToolResult,
  jsonResult,
  parseBuild,
  parseCompile,
  prepareSpawnTask,
  requestedUnityRoot,
  spawnOf,
  textOf,
} from "./support.ts";

test("workflow replies classify current score evidence, never a prior window failure", () => {
  const state = { lastError: "COMPUTER_STALE_OBSERVATION" };
  const result = jsonResult({
    ok: false,
    reason: "Interactive score evidence requires two fresh screenshots and score +1.",
    state,
  });
  const payload = JSON.parse(result.content[0]!.text);
  assert.equal(payload.errorCode, "QA_SCORE_EVIDENCE_REQUIRED");
  assert.match(payload.hint, /one click/);
  assert.deepEqual(payload.state, state);
  for (const [reply, expected] of [
    [result, "QA_SCORE_EVIDENCE_REQUIRED"],
    [jsonResult({ ok: true, state }), undefined],
    [jsonResult({ ok: false, reason: "QA buildId mismatch.", state }), undefined],
  ] as const) {
    const wrapped = { tool: { name: "workflow_advance" }, result: { content: reply.content } };
    const text = textOf({ content: [{ text: JSON.stringify(wrapped) }] });
    assert.equal(observeFailure("dispatch_action", text)?.code, expected);
  }
});

test("failed tool output contains the recovery recipe and retry limit", () => {
  const result = jsonResult({ ok: false, output: "Error: EDITOR_NOT_READY" });
  const payload = JSON.parse(result.content[0]!.text);
  assert.equal(payload.errorCode, "EDITOR_NOT_READY");
  assert.match(payload.hint, /Editor.log/);
  assert.equal(payload.maxAttempts, 5);
  assert.equal(JSON.parse(jsonResult({ ok: true }).content[0]!.text).hint, undefined);
});

test("compiler diagnostics from stderr prevent successful compile verification", () => {
  assert.equal(parseCompile("compilationFailed: false\nerror CS1503: wrong argument").failed, true);
  assert.equal(parseCompile("compilationFailed: false").failed, false);
  assert.equal(parseCompile("").failed, true);
});

void test("build status is available while Unity has no terminal result", () => {
  assert.deepEqual(parseBuild("status: building\r\nbuildId: build_23a046a76702\r\n"), {
    status: "building",
    result: undefined,
    id: "build_23a046a76702",
  });
  assert.deepEqual(parseBuild('{"status":"completed","result":"Success","buildId":"build_123"}'), {
    status: "completed",
    result: "Succeeded",
    id: "build_123",
  });
});

test("only an actual deferred tool response is a duplicate, not a dispatch schema error", () => {
  const wrapped = {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          tool: { name: "unity_execute_script" },
          result: { content: [{ type: "text", text: '{"ok":false}' }] },
        }),
      },
    ],
  };
  assert.equal(isDeferredToolResult(wrapped), true);
  assert.equal(
    isDeferredToolResult({
      content: [
        {
          type: "text",
          text: '{"status":"error","tool":"dispatch_action","error":"Invalid arguments for tool"}',
        },
      ],
    }),
    false,
  );
  assert.equal(
    isDeferredToolResult(jsonResult({ ok: false, output: "Error: EDITOR_NOT_READY" })),
    false,
  );
});

test("spawn preserves the full manager assignment instead of the short task label", () => {
  const message = "Implement the requested scene. ".repeat(40) + "Final acceptance criterion";
  const spawn = spawnOf("dispatch_action", {
    id: "sessions_spawn",
    args: { agentId: "developer", task: "setup-v3", message },
  });
  assert.equal(spawn?.task, message);
  const context = "Assigned product root: D:/Projects/Game.";
  const full = prepareSpawnTask(message, context);
  assert.equal(prepareSpawnTask(full, context), full);
  assert.ok(full.startsWith(message + "\n"));
  assert.ok(full.endsWith(context));
});

test("pins the requested Unity product before project creation instead of deriving it from a child label", () => {
  if (process.platform !== "win32") {
    return;
  }
  assert.equal(
    requestedUnityRoot({
      prompt:
        "Create a Unity project in D:\\Projects\\clicker-game4. Assets are D:\\Projects\\assets.",
    }),
    "D:\\Projects\\clicker-game4",
  );
  assert.equal(
    requestedUnityRoot({ prompt: "Read Unity assets from D:\\Projects\\assets." }),
    undefined,
  );
  assert.equal(
    requestedUnityRoot({
      prompt: "Unity project D:\\Projects\\old",
      currentUserMessage: "Unity project D:\\Projects\\new",
    }),
    "D:\\Projects\\new",
  );
});

test("asset paths cannot bind a Unity session; the chosen criteria folder binds the pending product", () => {
  if (process.platform !== "win32") {
    return;
  }
  const assets = "D:/Projects/assets";
  const game = "D:/Projects/Night Roadmap";
  assert.equal(requestedUnityRoot({ prompt: "Unity assets at `" + assets + "`." }), undefined);
  assert.equal(
    requestedUnityRoot({ prompt: 'Unity assetsDir: D:/Projects/art. productRoot: "' + game + '"' }),
    "D:\\Projects\\Night Roadmap",
  );
  assert.equal(
    criteriaProductRoot("dispatch_action", {
      id: "write",
      args: { file_path: "D:/Projects/.unity-workflows/Night Roadmap/ACCEPTANCE_CRITERIA.md" },
    }),
    "D:\\Projects\\Night Roadmap",
  );
  assert.equal(
    criteriaProductRoot("write", {
      path: "D:/Projects/.unity-workflows/assets/ACCEPTANCE_CRITERIA.md",
    }),
    undefined,
  );
});

test("watchdog steers an active manager, otherwise admits a normal session event, not Cron", async () => {
  const calls: string[] = [];
  let active = true;
  const target = {};
  const api = {
    logger: { warn: (text: string) => calls.push(text) },
    session: {
      workflow: {
        steerActiveRun: async () => {
          calls.push("steer");
          return { steered: active };
        },
        scheduleSessionTurn: async () => {
          throw new Error("must not schedule unauthenticated automation");
        },
      },
    },
    runtime: {
      system: {
        captureSessionEventTarget: async () => {
          calls.push("capture");
          return target;
        },
        enqueueSessionEvent: (_text: string, options: { expectedTarget: object }) => {
          assert.equal(options.expectedTarget, target);
          calls.push("enqueue");
          return {
            accepted: Promise.resolve({ ok: true }),
            settled: Promise.resolve({ status: "completed" }),
          };
        },
      },
    },
  } as unknown as Parameters<typeof wake>[0];
  assert.equal(await wake(api, "agent:main:dashboard:test", "watchdog"), true);
  assert.deepEqual(calls, ["steer"]);
  active = false;
  assert.equal(await wake(api, "agent:main:dashboard:test", "watchdog"), true);
  assert.deepEqual(calls, ["steer", "steer", "capture", "enqueue"]);
});

test("resolveProject parses project-root switches only from real shell commands", async () => {
  // Reproduction (REL-3.1 #3): a `-ProjectPath <value>` token inside free-form
  // tool text must never be parsed as a project-root switch, or ordinary
  // manager messages/reports get falsely blocked against a foreign root.
  assert.equal(
    await resolveProject(
      "sessions_send",
      { message: "report: the build used -ProjectPath D:\\Projects\\foreign-root yesterday" },
      undefined,
    ),
    undefined,
  );
  assert.equal(
    await resolveProject(
      "dispatch_action",
      {
        id: "unity:workflow_inspect",
        args: { note: "see --project-path D:\\Projects\\foreign-root for context" },
      },
      undefined,
    ),
    undefined,
  );
  // Real shell commands keep the protection for foreign project roots.
  const fromExec = await resolveProject(
    "exec",
    { command: "tools\\cli.exe --project-path rel\\target-project run" },
    undefined,
  );
  assert.equal(fromExec, path.resolve(process.cwd(), "rel\\target-project"));
  const fromDispatchedExec = await resolveProject(
    "dispatch_action",
    { id: "node:exec", args: { command: "cli -ProjectPath rel\\other-project" } },
    undefined,
  );
  assert.equal(fromDispatchedExec, path.resolve(process.cwd(), "rel\\other-project"));
});
