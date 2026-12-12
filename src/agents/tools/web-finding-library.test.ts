import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  compactProviderAnswer,
  findingLibraryPath,
  formatWebFindingHits,
  freshUntilFor,
  isSearchEngineResultsUrl,
  publicHttpUrl,
  saveWebFinding,
  searchWebFindings,
} from "./web-finding-library.js";

describe("web finding library", () => {
  it("returns a fresh hit and ignores a stale one", () => {
    const library = mkdtempSync(path.join(tmpdir(), "web-findings-"));
    saveWebFinding({
      library,
      query: "Всё будет Челентано афиша Москва",
      title: "Челентано",
      fact: "12 декабря 2026, 13:00, МДМ",
      source: "https://msk.kassir.ru/teatr/vsyo-budet-chelentano",
      retrieved: "2026-12-11",
      freshUntil: "2026-12-12",
    });
    const hit = searchWebFindings(library, "билеты Челентано Москва", "2026-12-11");
    expect(formatWebFindingHits(hit)).toContain("13:00");
    expect(formatWebFindingHits(hit)).toContain("LOCAL_WEB_FINDING");
    expect(searchWebFindings(library, "билеты Челентано Москва", "2026-12-12")).toEqual([]);
  });

  it("rejects a private source and keeps the previous file", () => {
    const library = mkdtempSync(path.join(tmpdir(), "web-findings-"));
    expect(
      saveWebFinding({
        library,
        query: "secret",
        fact: "hidden",
        source: "http://127.0.0.1/secret",
        retrieved: "2026-12-11",
        freshUntil: "2026-12-12",
      }),
    ).toBeNull();
    expect(publicHttpUrl("https://example.com/a")).toBe("https://example.com/a");
  });

  it("keeps a provider answer short enough for the model", () => {
    const compact = compactProviderAnswer({
      kind: "results",
      results: [
        {
          title: "Show",
          url: "https://example.com/show",
          snippet: "x".repeat(2000),
        },
      ],
    });
    expect(compact?.source).toBe("https://example.com/show");
    expect(compact?.text.length).toBeLessThan(2000);
  });

  it("treats ticket questions as fresh for one day", () => {
    expect(freshUntilFor("билеты на мюзикл", "2026-12-11")).toBe("2026-12-12");
    expect(freshUntilFor("Unity canvas recipe", "2026-12-11")).toBe("2026-12-25");
  });

  it("uses the caller volatility instead of the query heuristic", () => {
    expect(freshUntilFor("Unity canvas recipe", "2026-12-11", "dynamic")).toBe("2026-12-12");
    expect(freshUntilFor("билеты на мюзикл", "2026-12-11", "static")).toBe("2027-01-10");
  });

  it("keeps every public source and the retrieval time", () => {
    const library = mkdtempSync(path.join(tmpdir(), "web-findings-"));
    saveWebFinding({
      library,
      query: "Челентано афиша",
      fact: "13:00 в МДМ",
      source: "https://example.com/a",
      sources: ["https://example.com/b", "http://127.0.0.1/no"],
      retrieved: "2026-12-12",
      retrievedAt: "2026-12-12T12:49:36.000Z",
      freshUntil: "2026-12-13",
      volatility: "dynamic",
    });
    const text = formatWebFindingHits(searchWebFindings(library, "Челентано афиша", "2026-12-12"));
    expect(text).toContain("https://example.com/a");
    expect(text).toContain("https://example.com/b");
    expect(text).not.toContain("127.0.0.1");
    expect(text).toContain("RetrievedAt: 2026-12-12T12:49:36.000Z");
    expect(text).toContain("Volatility: dynamic");
    expect(text).toContain("отдельной строкой");
  });

  it("recovers links from an older card that stored them inside the fact", () => {
    const library = mkdtempSync(path.join(tmpdir(), "web-findings-"));
    writeFileSync(
      path.join(library, "old.md"),
      [
        "# Old show",
        "",
        "Tags: web",
        "Query: old show tickets",
        "Retrieved: 2026-12-12",
        "FreshUntil: 2026-12-13",
        "Source: https://example.com/a",
        "Fact: see https://example.com/b for the time",
        "",
      ].join("\n"),
      "utf8",
    );
    const text = formatWebFindingHits(searchWebFindings(library, "old show tickets", "2026-12-12"));
    expect(text).toContain("- https://example.com/a");
    expect(text).toContain("- https://example.com/b");
  });

  it("recognizes search-engine result pages and the configured library", () => {
    expect(isSearchEngineResultsUrl("https://www.google.com/search?q=test")).toBe(true);
    expect(isSearchEngineResultsUrl("https://yandex.ru/search/?text=test")).toBe(true);
    expect(isSearchEngineResultsUrl("https://html.duckduckgo.com/html/?q=test")).toBe(true);
    expect(isSearchEngineResultsUrl("https://example.com/article")).toBe(false);
    expect(
      findingLibraryPath({
        tools: { web: { search: { findingLibrary: " D:/findings " } } },
      }),
    ).toBe("D:/findings");
  });
});
