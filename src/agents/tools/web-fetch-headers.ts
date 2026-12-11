import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logWarn } from "../../logger.js";

type WebFetchConfig = NonNullable<NonNullable<OpenClawConfig["tools"]>["web"]>["fetch"];

// Accept and Accept-Language are part of the fetch/readability contract,
// User-Agent has its own tools.web.fetch.userAgent key, and Undici owns
// Sec-Fetch-Mode.
const FETCH_BLOCKED_HEADER_NAMES = new Set([
  "accept",
  "accept-language",
  "user-agent",
  "sec-fetch-mode",
  "connection",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Operator headers web_fetch may actually send. Every dropped entry gets its own
 * warning: a silently ignored routing header looks exactly like working egress.
 * Header names are safe to log; values are not.
 */
export function resolveFetchHeaders(fetch?: WebFetchConfig): Record<string, string> | undefined {
  const configured = fetch?.headers;
  if (!configured) {
    return undefined;
  }
  const resolved = new Map<string, { name: string; value: string }>();
  for (const [rawName, rawValue] of Object.entries(configured)) {
    const name = rawName.trim();
    const lowerName = name.toLowerCase();
    const prior = resolved.get(lowerName);
    if (prior) {
      resolved.delete(lowerName);
      logWarn(
        `[web-fetch] dropped case-colliding tools.web.fetch.headers entry: ${JSON.stringify(prior.name)}`,
      );
    }
    let value: string;
    try {
      value = new Headers([[name, rawValue]]).get(name) ?? "";
    } catch {
      logWarn(
        `[web-fetch] dropped tools.web.fetch.headers entry a request cannot carry: ${JSON.stringify(rawName)}`,
      );
      continue;
    }
    if (FETCH_BLOCKED_HEADER_NAMES.has(lowerName)) {
      logWarn(`[web-fetch] dropped reserved or framing tools.web.fetch.headers entry: ${name}`);
      continue;
    }
    resolved.set(lowerName, { name, value });
  }
  const entries = [...resolved.values()]
    .map(({ name, value }) => [name, value] as const)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
