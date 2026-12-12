import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { beforeEach, expect, it, vi } from "vitest";
import { WebSearchOutputSchema } from "./web-search-output.js";
import { createWebSearchTool } from "./web-search.js";

const mocks = vi.hoisted(() => ({
  runWebSearch: vi.fn(),
}));

vi.mock("../../web-search/runtime.js", () => ({
  resolveWebSearchProviderId: vi.fn(() => "mock"),
  runWebSearch: mocks.runWebSearch,
}));

vi.mock("../../plugins/plugin-registry.js", () => ({
  resolveManifestContractOwnerPluginId: vi.fn(),
}));

vi.mock("../../secrets/runtime-web-tools-state.js", () => ({
  getActiveRuntimeWebToolsMetadataFromState: vi.fn(() => null),
}));

vi.mock("../../secrets/runtime-state.js", () => ({
  getActiveSecretsRuntimeConfigSnapshot: vi.fn(() => null),
}));

const studioSearch = path.resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../../../unity-game-studio/knowledge-base/web/search.mjs",
);

function textOf(result: { content?: Array<{ type?: string; text?: string }> } | undefined) {
  const block = result?.content?.[0];
  return block?.type === "text" ? (block.text ?? "") : "";
}

function tool(library: string) {
  return createWebSearchTool({
    config: {
      tools: { web: { search: { provider: "brave", findingLibrary: library } } },
    },
  });
}

beforeEach(() => {
  mocks.runWebSearch.mockReset();
});

it("answers from a fresh finding and does not call the provider", async () => {
  const library = mkdtempSync(path.join(tmpdir(), "web-search-library-"));
  const { saveWebFinding } = await import("./web-finding-library.js");
  saveWebFinding({
    library,
    query: "Всё будет Челентано афиша Москва",
    title: "Челентано",
    fact: "12 декабря 2026, 13:00, МДМ",
    source: "https://msk.kassir.ru/teatr/vsyo-budet-chelentano",
    retrieved: "2026-12-11",
    freshUntil: "2027-12-12",
  });
  const result = await tool(library)?.execute("call", { query: "билеты Челентано Москва" });
  expect(mocks.runWebSearch).not.toHaveBeenCalled();
  expect(textOf(result)).toContain("LOCAL_WEB_FINDING");
  expect(textOf(result)).toContain("13:00");
  expect(result?.details).toMatchObject({
    kind: "answer",
    provider: "web-library",
    cached: true,
  });
  expect(Value.Check(WebSearchOutputSchema, result?.details)).toBe(true);
});

it("saves one provider result and shares an in-flight duplicate", async () => {
  const library = mkdtempSync(path.join(tmpdir(), "web-search-save-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mocks.runWebSearch.mockImplementation(async () => {
    await gate;
    return {
      provider: "brave",
      result: {
        results: [
          {
            title: "Всё будет Челентано",
            url: "https://example.com/chelentano",
            snippet: "12 декабря 2026, 13:00, МДМ",
          },
        ],
      },
    };
  });
  const search = tool(library);
  const query = "Челентано афиша Москва";
  const first = search?.execute("one", { query });
  const second = search?.execute("two", { query });
  release();
  const [left, right] = await Promise.all([first, second]);
  expect(mocks.runWebSearch).toHaveBeenCalledTimes(1);
  expect(left).toBe(right);
  expect(textOf(left)).toContain("13:00");
  expect(textOf(left)).toContain("Сохранено в локальную библиотеку");
  expect(textOf(left).length).toBeLessThan(8_000);

  const again = await search?.execute("three", { query: "билеты Челентано Москва" });
  expect(mocks.runWebSearch).toHaveBeenCalledTimes(1);
  expect(textOf(again)).toContain("LOCAL_WEB_FINDING");
  expect(textOf(again)).toContain("https://example.com/chelentano");
  expect(textOf(left)).toContain("https://example.com/chelentano");

  if (existsSync(studioSearch)) {
    const found = execFileSync(
      process.execPath,
      [studioSearch, "--library", library, "--query", "Челентано Москва", "--as-of", "2026-12-11"],
      { encoding: "utf8" },
    );
    expect(found).toContain("13:00");
    expect(found).not.toContain("NO_FRESH_WEB_FINDING");
  }
});

it("ignores a fresh card when force is set and stores the new links", async () => {
  const library = mkdtempSync(path.join(tmpdir(), "web-search-force-"));
  const { saveWebFinding } = await import("./web-finding-library.js");
  saveWebFinding({
    library,
    query: "Челентано афиша Москва",
    fact: "старая афиша",
    source: "https://example.com/old",
    retrieved: "2026-12-11",
    freshUntil: "2026-12-20",
  });
  mocks.runWebSearch.mockResolvedValue({
    provider: "brave",
    result: {
      results: [
        { title: "Новая афиша", url: "https://example.com/new", snippet: "18:00" },
        { title: "Ещё дата", url: "https://example.com/more", snippet: "19:00" },
      ],
    },
  });
  const search = tool(library);
  const result = await search?.execute("force", {
    query: "Челентано афиша Москва",
    volatility: "dynamic",
    force: true,
  });
  expect(mocks.runWebSearch).toHaveBeenCalledTimes(1);
  const passed = mocks.runWebSearch.mock.calls[0]?.[0] as { args?: Record<string, unknown> };
  expect(passed.args?.force).toBeUndefined();
  expect(passed.args?.volatility).toBeUndefined();
  expect(textOf(result)).toContain("18:00");
  expect(textOf(result)).toContain("https://example.com/new");
  expect(textOf(result)).toContain("https://example.com/more");
  const again = await search?.execute("after", { query: "билеты Челентано Москва" });
  expect(mocks.runWebSearch).toHaveBeenCalledTimes(1);
  expect(textOf(again)).toContain("LOCAL_WEB_FINDING");
  expect(textOf(again)).toContain("https://example.com/more");
  expect(textOf(again)).not.toContain("старая афиша");
});
