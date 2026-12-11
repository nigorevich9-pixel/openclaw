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
  compactProviderAnswer,
  findingLibraryPath,
  formatWebFindingHits,
  freshUntilFor,
  normalizeWebQuery,
  saveWebFinding,
  searchWebFindings,
} from "./web-finding-library.js";
import { normalizeWebSearchOutput, WebSearchOutputSchema } from "./web-search-output.js";
import { MAX_SEARCH_COUNT } from "./web-search-provider-common.js";
import { resolveWebToolRuntimeContext } from "./web-tool-runtime-context.js";

const WebSearchSchema = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", description: "Search query." },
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

function libraryAnswer(query: string, text: string) {
  const source = text.match(/Source: (https?:\/\/\S+)/)?.[1];
  return {
    kind: "answer" as const,
    provider: "web-library",
    query,
    content: text,
    ...(source ? { citations: [{ url: source }] } : {}),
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
      "Search the web once. A configured finding library is checked first and does not spend a provider request when a fresh hit exists. A new result is saved automatically. Pass one query. Do not repeat it and do not open search-engine result pages. Supports freshness and date-range filters (freshness, date_after/date_before) and domain filtering (domain_filter).",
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
      if (typeof toolArgs.count === "number" && toolArgs.count > 5) toolArgs.count = 5;
      const query = typeof toolArgs.query === "string" ? toolArgs.query.trim() : "";
      const library = findingLibraryPath(config);
      const asOf = new Date().toISOString().slice(0, 10);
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
              retrieved: asOf,
              freshUntil: freshUntilFor(query, asOf),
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
        const note = saved
          ? "\nСохранено в локальную библиотеку. Повторный web_search по этому вопросу не нужен."
          : "";
        return textResult(`${wrapWebContent(visible, "web_search")}${note}`, normalized);
      };
      if (!library || !query) return run();
      const local = formatWebFindingHits(searchWebFindings(library, query, asOf));
      if (local) return textResult(local, libraryAnswer(query, local));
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
