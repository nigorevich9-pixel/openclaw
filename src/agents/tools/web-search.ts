import type { AgentToolResult } from "../../../packages/agent-core/src/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { WebSearchProviderToolExecutionContext } from "../../plugins/web-provider-types.js";
import { assertSecretOwnerAvailable } from "../../secrets/runtime-degraded-state.js";
import { runtimeWebSecretOwnerId } from "../../secrets/runtime-web-secret-owner.js";
import type { RuntimeWebSearchMetadata } from "../../secrets/runtime-web-tools.types.js";
import {
  truncateSanitizedExternalContent,
  wrapWebContent,
} from "../../security/external-content.js";
import { WebSearchProviderError } from "../../web-search/runtime-error.js";
import { runWebSearch } from "../../web-search/runtime.js";
import type { AnyAgentTool } from "./common.js";
import { asToolParamsRecord, jsonResult, textResult } from "./common.js";
import {
  CITE_SOURCES,
  compactProviderAnswer,
  findingLibraryPath,
  formatWebFindingHits,
  freshUntilFor,
  normalizeWebQuery,
  readVolatility,
  saveWebFinding,
  searchWebFindings,
  sourceBlock,
} from "./web-finding-library.js";
import { normalizeWebSearchOutput, WebSearchOutputSchema } from "./web-search-output.js";
import { MAX_SEARCH_COUNT } from "./web-search-provider-common.js";
import { resolveWebToolRuntimeContext } from "./web-tool-runtime-context.js";

const WebSearchSchema = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", description: "Search query." },
    volatility: {
      type: "string",
      enum: ["static", "dynamic"],
      description:
        "dynamic: events, prices, schedules, and news, kept 1 day. static: documentation and stable reference pages, kept 30 days.",
    },
    force: {
      type: "boolean",
      description:
        "Skip the finding library and search the provider even when a fresh card exists. Use when the user wants a live check.",
    },
    count: {
      type: "number",
      description: "Result count.",
      minimum: 1,
      maximum: MAX_SEARCH_COUNT,
    },
    country: {
      type: "string",
      description: "2-letter country code.",
    },
    language: {
      type: "string",
      description: "ISO 639-1 language.",
    },
    freshness: {
      type: "string",
      description: "Time filter: day/week/month/year.",
    },
    date_after: {
      type: "string",
      description: "Published after YYYY-MM-DD.",
    },
    date_before: {
      type: "string",
      description: "Published before YYYY-MM-DD.",
    },
    search_lang: {
      type: "string",
      description: "Brave result language.",
    },
    ui_lang: {
      type: "string",
      description: "Brave UI locale.",
    },
    domain_filter: {
      type: "array",
      items: { type: "string" },
      description: "Perplexity domain filter.",
    },
    max_tokens: {
      type: "number",
      description: "Perplexity total token budget.",
      minimum: 1,
      maximum: 1000000,
    },
    max_tokens_per_page: {
      type: "number",
      description: "Perplexity tokens per page.",
      minimum: 1,
    },
  },
} satisfies Record<string, unknown>;

function isWebSearchDisabled(config?: OpenClawConfig): boolean {
  return config?.tools?.web?.search?.enabled === false;
}

const MODEL_SEARCH_TEXT_CHARS = 8_000;
const inflightSearches = new Map<string, Promise<AgentToolResult<unknown>>>();

function libraryAnswer(
  query: string,
  text: string,
  hits: Array<{ title: string; source: string; sources: string[] }>,
) {
  const citations: Array<{ url: string; title?: string }> = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const urls = hit.sources.length ? hit.sources : hit.source ? [hit.source] : [];
    for (const url of urls) {
      if (seen.has(url)) continue;
      seen.add(url);
      citations.push(hit.title ? { url, title: hit.title } : { url });
    }
  }
  return {
    kind: "answer" as const,
    provider: "web-library",
    query,
    content: text,
    ...(citations.length ? { citations } : {}),
    externalContent: {
      untrusted: true as const,
      source: "web_search" as const,
      wrapped: true as const,
      provider: "web-library",
    },
    cached: true as const,
  };
}

export function createWebSearchTool(options?: {
  config?: OpenClawConfig;
  enabled?: boolean;
  agentDir?: string;
  sandboxed?: boolean;
  runtimeWebSearch?: RuntimeWebSearchMetadata;
  lateBindRuntimeConfig?: boolean;
  modelSelection?: WebSearchProviderToolExecutionContext["modelSelection"];
  assertInvocationCurrent?: () => void;
}): AnyAgentTool | null {
  if (options?.enabled === false || isWebSearchDisabled(options?.config)) {
    return null;
  }

  return {
    label: "Web Search",
    name: "web_search",
    resultContentSource: "network",
    description:
      "Search the web once. Pass volatility dynamic for events, prices, schedules, and news (kept 1 day) or static for documentation and stable pages (kept 30 days). Pass force true when the user wants a live check: that skips the finding library and spends a provider request. A fresh library hit does not spend a request. A new result is saved with its retrieval time and source links. The user-facing answer must list every source URL, one per line. Pass one query. Do not repeat it and do not open search-engine result pages.",
    parameters: WebSearchSchema,
    outputSchema: WebSearchOutputSchema,
    execute: async (_toolCallId, args, signal) => {
      // Late binding lets long-lived agents pick up runtime web-search credentials/config without
      // rebuilding the tool object.
      const {
        config,
        preferRuntimeProviders,
        providerSelectionId,
        runtimeMetadata: runtimeWebSearch,
      } = resolveWebToolRuntimeContext({
        kind: "search",
        config: options?.config,
        lateBindRuntimeConfig: options?.lateBindRuntimeConfig,
        runtimeMetadata: options?.runtimeWebSearch,
      });
      if (isWebSearchDisabled(config)) {
        throw new Error("web_search is disabled.");
      }
      if (providerSelectionId) {
        assertSecretOwnerAvailable(
          "capability",
          runtimeWebSecretOwnerId("search", providerSelectionId),
        );
      }
      const toolArgs = { ...asToolParamsRecord(args) };
      const volatility = readVolatility(toolArgs.volatility);
      const force = toolArgs.force === true || toolArgs.force === "true" || toolArgs.force === 1;
      delete toolArgs.volatility;
      delete toolArgs.force;
      if (typeof toolArgs.count === "number" && toolArgs.count > 5) toolArgs.count = 5;
      const query = typeof toolArgs.query === "string" ? toolArgs.query.trim() : "";
      const library = findingLibraryPath(config);
      const asOf = new Date().toISOString().slice(0, 10);
      const retrievedAt = new Date().toISOString();
      const run = async () => {
        const result = await runWebSearch({
          config,
          agentDir: options?.agentDir,
          sandboxed: options?.sandboxed,
          runtimeWebSearch,
          preferRuntimeProviders,
          args: toolArgs,
          modelSelection: options?.modelSelection,
          assertCurrent: options?.assertInvocationCurrent,
          signal,
        }).catch((error: unknown) => {
          signal?.throwIfAborted();
          if (!(error instanceof WebSearchProviderError)) {
            throw error;
          }
          return error.toResult();
        });
        const normalized = normalizeWebSearchOutput({
          result: result.result,
          provider: result.provider,
          query,
        });
        if (normalized.kind === "error") return jsonResult(normalized);
        const compact = compactProviderAnswer(normalized);
        let saved = false;
        if (library && query && compact?.source) {
          saved = Boolean(
            saveWebFinding({
              library,
              query,
              title: query,
              fact: compact.fact,
              source: compact.source,
              sources: compact.sources,
              retrieved: asOf,
              retrievedAt,
              freshUntil: freshUntilFor(query, asOf, volatility),
              ...(volatility ? { volatility } : {}),
            }),
          );
        }
        if (normalized.kind === "raw") {
          const rawText = JSON.stringify(normalized);
          const bounded = truncateSanitizedExternalContent(rawText, MODEL_SEARCH_TEXT_CHARS);
          const modelText = bounded.truncated
            ? `${truncateSanitizedExternalContent(rawText, MODEL_SEARCH_TEXT_CHARS - 12).text}\n[truncated]`
            : bounded.text;
          return textResult(wrapWebContent(modelText, "web_search"), normalized);
        }
        const visible =
          compact?.text ?? JSON.stringify(normalized).slice(0, MODEL_SEARCH_TEXT_CHARS);
        const links = compact?.sources.length
          ? `\n${sourceBlock({ source: compact.source, sources: compact.sources })}\n${CITE_SOURCES}`
          : "";
        const note = saved
          ? "\nСохранено в локальную библиотеку. Повторный web_search по этому вопросу не нужен, пока FreshUntil не наступил."
          : "";
        return textResult(`${wrapWebContent(visible, "web_search")}${links}${note}`, normalized);
      };
      if (!library || !query) return run();
      if (!force) {
        const hits = searchWebFindings(library, query, asOf);
        const local = formatWebFindingHits(hits);
        if (local) return textResult(local, libraryAnswer(query, local, hits));
      }
      const key = normalizeWebQuery(query);
      const pending = inflightSearches.get(key);
      if (pending) return pending;
      let flight!: Promise<AgentToolResult<unknown>>;
      flight = run().finally(() => {
        if (inflightSearches.get(key) === flight) inflightSearches.delete(key);
      });
      inflightSearches.set(key, flight);
      return flight;
    },
  };
}
