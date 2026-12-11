import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAILY = /today|сегодня|featured|афиш|билет|расписан|\bцен\b|концерт|показ|мюзикл/i;

export type WebFinding = {
  title: string;
  query: string;
  retrieved: string;
  freshUntil: string;
  source: string;
  fact: string;
  file: string;
};

type SearchHit = WebFinding & { score: number };

export function normalizeWebQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

export function findingLibraryPath(config: unknown): string {
  const search = readSearchConfig(config);
  const value = search?.findingLibrary;
  return typeof value === "string" ? value.trim() : "";
}

export function isSearchEngineResultsUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const pathName = url.pathname.toLowerCase();
  if (host === "google.com" || host.endsWith(".google.com")) return pathName.startsWith("/search");
  if (host === "bing.com" || host.endsWith(".bing.com")) return pathName.startsWith("/search");
  if (host === "yandex.ru" || host === "yandex.com" || host.endsWith(".yandex.ru")) {
    return pathName.startsWith("/search");
  }
  if (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) {
    return pathName === "/" || pathName.startsWith("/html");
  }
  if (host === "search.brave.com" || host === "search.deepl.com") return true;
  return false;
}

export function freshUntilFor(query: string, retrieved: string): string {
  const days = DAILY.test(query) ? 1 : 14;
  const match = DATE.exec(retrieved);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  const day = Number(match?.[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new Error("retrieved date must be YYYY-MM-DD");
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function searchWebFindings(library: string, query: string, asOf: string): SearchHit[] {
  const phrase = query.trim();
  if (!phrase) return [];
  const terms = [...new Set(phrase.split(/[\s,;]+/).filter((term) => term.length >= 2))];
  let names: string[] = [];
  try {
    names = readdirSync(library).filter((name) => name.endsWith(".md"));
  } catch {
    return [];
  }
  const hits: SearchHit[] = [];
  for (const name of names) {
    const file = path.join(library, name);
    let finding: WebFinding;
    try {
      finding = parseFinding(readFileSync(file, "utf8"), file);
    } catch {
      continue;
    }
    if (!finding.fact || !isFresh(finding, asOf)) continue;
    const score = scoreFinding(finding, phrase, terms);
    if (score > 0) hits.push({ ...finding, score });
  }
  hits.sort((left, right) => right.score - left.score || left.file.localeCompare(right.file));
  return hits.slice(0, 3);
}

export function formatWebFindingHits(hits: SearchHit[]): string {
  if (!hits.length) return "";
  return [
    "LOCAL_WEB_FINDING. Запрос в интернет не отправлен.",
    ...hits.map(
      (hit) =>
        `${hit.title}\nQuery: ${hit.query}\nFreshUntil: ${hit.freshUntil}\nSource: ${hit.source}\nFact: ${hit.fact}`,
    ),
  ].join("\n\n");
}

export function compactProviderAnswer(output: {
  kind?: string;
  query?: string;
  content?: string;
  results?: Array<{ title?: string; url?: string; snippet?: string }>;
  citations?: Array<{ url?: string; title?: string }>;
}): { text: string; source: string; fact: string } | null {
  if (output.kind === "results" && Array.isArray(output.results)) {
    const lines: string[] = [];
    let source = "";
    for (const result of output.results.slice(0, 3)) {
      const url = publicHttpUrl(result.url ?? "");
      const title = plainProse(result.title, 180);
      const snippet = plainProse(result.snippet, 400);
      if (!title && !url && !snippet) continue;
      if (!source && url) source = url;
      lines.push([`${lines.length + 1}. ${title}`, url, snippet].filter(Boolean).join("\n"));
    }
    const text = lines.join("\n\n").slice(0, 1800);
    if (!text) return null;
    return { text, source, fact: text };
  }
  if (output.kind === "answer") {
    const text = plainProse(output.content, 1500);
    const source =
      output.citations?.map((item) => publicHttpUrl(item.url ?? "")).find(Boolean) ?? "";
    if (!text) return null;
    return { text: source ? `${text}\nSource: ${source}` : text, source, fact: text };
  }
  return null;
}

export function saveWebFinding(input: {
  library: string;
  query: string;
  fact: string;
  source: string;
  retrieved: string;
  freshUntil: string;
  title?: string;
}): string | null {
  const query = oneLine(input.query, 500);
  const fact = oneLine(input.fact, 1500);
  const source = publicHttpUrl(input.source);
  const retrieved = input.retrieved.trim();
  const freshUntil = input.freshUntil.trim();
  if (!query || !fact || !source) return null;
  if (!DATE.test(retrieved) || !DATE.test(freshUntil) || freshUntil <= retrieved) return null;
  const file = path.join(input.library, `${slug(query)}.md`);
  const root = path.resolve(input.library);
  if (!path.resolve(file).startsWith(root + path.sep)) return null;
  mkdirSync(input.library, { recursive: true });
  const title = oneLine(input.title, 300) || query;
  writeFileSync(
    file,
    [
      `# ${title}`,
      "",
      "Tags: web",
      `Query: ${query}`,
      `Retrieved: ${retrieved}`,
      `FreshUntil: ${freshUntil}`,
      `Source: ${source}`,
      `Fact: ${fact}`,
      "",
    ].join("\n"),
    "utf8",
  );
  return file;
}

function readSearchConfig(config: unknown): { findingLibrary?: unknown } | undefined {
  if (!config || typeof config !== "object") return undefined;
  const tools = (config as { tools?: { web?: { search?: { findingLibrary?: unknown } } } }).tools;
  return tools?.web?.search;
}

function parseFinding(text: string, file: string): WebFinding {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const field = (name: string) => {
    const prefix = `${name.toLowerCase()}:`;
    const line = lines.find((item) => item.toLowerCase().startsWith(prefix));
    return line ? line.slice(line.indexOf(":") + 1).trim() : "";
  };
  return {
    title: (lines[0] ?? "").replace(/^#\s*/, "").trim(),
    query: field("Query"),
    retrieved: field("Retrieved"),
    freshUntil: field("FreshUntil"),
    source: field("Source"),
    fact: field("Fact"),
    file,
  };
}

function isFresh(finding: WebFinding, asOf: string): boolean {
  return DATE.test(finding.freshUntil) && DATE.test(asOf) && finding.freshUntil > asOf;
}

function scoreFinding(finding: WebFinding, phrase: string, terms: string[]): number {
  const query = finding.query.toLowerCase();
  const fact = `${finding.fact}\n${finding.title}\n${finding.source}`.toLowerCase();
  const needle = phrase.toLowerCase();
  let score = 0;
  if (needle && query.includes(needle)) score += 100;
  if (needle && finding.fact.toLowerCase().includes(needle)) score += 40;
  for (const term of terms) {
    const token = term.toLowerCase();
    if (query.includes(token)) score += 12;
    if (fact.includes(token)) score += 3;
  }
  if (terms.length > 1 && terms.every((term) => `${query}\n${fact}`.includes(term.toLowerCase()))) {
    score += 25;
  }
  return score;
}

function slug(query: string): string {
  const value = query
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return value || "finding";
}

function oneLine(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function plainProse(value: unknown, max: number): string {
  return oneLine(
    String(value ?? "")
      .replace(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]+">>>/g, "")
      .replace(/<<<END_EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]+">>>/g, "")
      .replace(/^Source: Web Search\s*$/gim, "")
      .replace(/^---\s*$/gm, ""),
    max,
  );
}

export function publicHttpUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return null;
  }
  if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) {
    return null;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if ([a, b, c, d].some((part) => !Number.isInteger(part) || part > 255)) return null;
    const privateAddress =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
    if (privateAddress) return null;
  }
  return url.toString();
}
