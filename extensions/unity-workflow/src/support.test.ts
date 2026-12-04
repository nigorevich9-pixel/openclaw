import assert from "node:assert/strict";
import test from "node:test";
import { isDeferredToolResult, jsonResult, parseCompile } from "./support.ts";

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
