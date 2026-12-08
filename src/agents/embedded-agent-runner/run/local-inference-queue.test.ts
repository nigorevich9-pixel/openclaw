import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import type { StreamFn } from "../../runtime/index.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./attempt.model-diagnostic-events.js";

const localModel = (provider: string, port: number) =>
  makeProviderModelFixture({
    id: "fixture-model",
    provider,
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${port}/v1`,
  });

function fixture(name: string, started: string[]) {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const message = makeAssistantMessageFixture({ stopReason: "stop", errorMessage: undefined });
  const source: StreamFn = () => {
    started.push(name);
    return {
      async *[Symbol.asyncIterator]() {
        await gate;
      },
      async result() {
        await gate;
        return message;
      },
    };
  };
  const call = wrapStreamFnWithDiagnosticModelCallEvents(source, {
    runId: name,
    agentId: name,
    provider: "ollama",
    model: "fixture-model",
    trace: createDiagnosticTraceContext(),
    nextCallId: () => name,
  });
  return { call, finish };
}

describe("local GPU inference admission", () => {
  it("serializes different local runtimes before model diagnostics and releases at completion", async () => {
    const started: string[] = [];
    const main = fixture("main", started);
    const developer = fixture("developer", started);
    const initial = await main.call(localModel("ollama", 11434), { messages: [] });
    const second = developer.call(localModel("llama-cpp-qwen4", 9933), { messages: [] });
    await nextTurn();
    expect(started).toEqual(["main"]);
    main.finish();
    await initial.result();
    const response = await second;
    expect(started).toEqual(["main", "developer"]);
    developer.finish();
    await response.result();
  });

  it("removes cancelled queued requests and does not serialize unrelated hosted models", async () => {
    const started: string[] = [];
    const first = fixture("first", started);
    const cancelled = fixture("cancelled", started);
    const cloud = fixture("cloud", started);
    const initial = await first.call(localModel("ollama", 11434), { messages: [] });
    const abort = new AbortController();
    const waiting = cancelled.call(
      localModel("ollama", 11434),
      { messages: [] },
      { signal: abort.signal },
    );
    const rejection = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    abort.abort();
    await rejection;
    const remote = await cloud.call(
      makeProviderModelFixture({
        id: "cloud",
        provider: "openai",
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
      }),
      { messages: [] },
    );
    expect(started).toEqual(["first", "cloud"]);
    cloud.finish();
    await remote.result();
    first.finish();
    await initial.result();
  });
});
