import { randomUUID } from "node:crypto";
import { getEventStreamCompletion } from "@openclaw/ai/internal/runtime";
import { isCloudModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { isLoopbackIpAddress } from "@openclaw/net-policy/ip";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { SessionControllerWatchdogAttempt } from "../../../sessions/session-controller.watchdog.js";
import type { StreamFn } from "../../runtime/index.js";
import type { MutableAssistantMessageEventStream } from "../../stream-compat.js";
import { log } from "../logger.js";
import { createAbortableError } from "./abortable.js";
import { wrapStreamObjectSettlement } from "./stream-wrapper.js";

type QueueIdentity = { runId: string; sessionKey?: string; agentId?: string };
type Ticket = {
  id: string;
  provider: string;
  model: string;
  identity: QueueIdentity;
  queuedAt: number;
  startedAt?: number;
  signal?: AbortSignal;
  resolve: (release: (outcome: string) => void) => void;
  reject: (error: Error) => void;
  onAbort: () => void;
};

// A single physical GPU serves the loopback Ollama and llama.cpp endpoints,
// regardless of their provider IDs, model names, or agent command lanes.
// Hold a slot only for model inference, never for the surrounding tool loop.
const pending: Ticket[] = [];
let active: Ticket | undefined;
const nativeCompletion = new WeakMap<object, Promise<unknown>>();

export function inheritLocalInferenceCompletion(observed: object, source: object): void {
  const completion = getEventStreamCompletion(source);
  if (completion) nativeCompletion.set(observed, completion);
}

function record(ticket: Ticket, phase: string, outcome?: string): void {
  const now = Date.now();
  // No prompt, response, headers or credentials in the operational log.
  log.info(
    `local-inference-queue ${JSON.stringify({
      phase,
      requestId: ticket.id,
      ...ticket.identity,
      provider: ticket.provider,
      model: ticket.model,
      queuedAt: ticket.queuedAt,
      waitMs: (ticket.startedAt ?? now) - ticket.queuedAt,
      ...(ticket.startedAt !== undefined
        ? { startedAt: ticket.startedAt, serviceMs: now - ticket.startedAt }
        : {}),
      waiting: pending.length,
      active: active ? 1 : 0,
      ...(outcome ? { outcome } : {}),
    })}`,
  );
}

function dispatch(): void {
  if (active) return;
  const ticket = pending.shift();
  if (!ticket) return;
  ticket.signal?.removeEventListener("abort", ticket.onAbort);
  if (ticket.signal?.aborted) {
    ticket.reject(createAbortableError(ticket.signal));
    record(ticket, "cancelled", "queued-abort");
    dispatch();
    return;
  }
  active = ticket;
  ticket.startedAt = Date.now();
  record(ticket, "started");
  ticket.resolve((outcome) => {
    if (active !== ticket) return;
    active = undefined;
    record(ticket, "finished", outcome);
    dispatch();
  });
}

function acquire(model: Parameters<StreamFn>[0], identity: QueueIdentity, signal?: AbortSignal) {
  return new Promise<(outcome: string) => void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortableError(signal));
      return;
    }
    const ticket: Ticket = {
      id: randomUUID(),
      provider: model.provider,
      model: model.id,
      identity,
      queuedAt: Date.now(),
      signal,
      resolve,
      reject,
      onAbort: () => {
        const index = pending.indexOf(ticket);
        if (index < 0 || !signal) return;
        pending.splice(index, 1);
        signal.removeEventListener("abort", ticket.onAbort);
        record(ticket, "cancelled", "queued-abort");
        reject(createAbortableError(signal));
      },
    };
    pending.push(ticket);
    signal?.addEventListener("abort", ticket.onAbort, { once: true });
    record(ticket, "queued");
    dispatch();
  });
}

export function isLocalGpuModel(model: Parameters<StreamFn>[0], config?: OpenClawConfig): boolean {
  const provider = model.provider?.toLowerCase();
  if (
    !provider ||
    !(
      provider === "ollama" ||
      provider.startsWith("ollama-") ||
      provider === "llama-cpp" ||
      provider.startsWith("llama-cpp-")
    )
  )
    return false;
  if (
    provider === "ollama-cloud" ||
    isCloudModelRef(model.id) ||
    config?.models?.providers?.[provider]?.remote === true
  )
    return false;
  const host = URL.parse(model.baseUrl)
    ?.hostname.replace(/^\[|\]$/g, "")
    .toLowerCase();
  return host === "localhost" || host === "0.0.0.0" || Boolean(host && isLoopbackIpAddress(host));
}

/**
 * Must wrap the model diagnostics and provider watchdog, not be put inside
 * their first-event timer. The ordinary enclosing run deadline still applies.
 */
export function wrapLocalInferenceQueue(
  streamFn: StreamFn,
  identity: QueueIdentity,
  config?: OpenClawConfig,
  watchdog?: SessionControllerWatchdogAttempt,
): StreamFn {
  return (model, context, options) => {
    if (!isLocalGpuModel(model, config)) return streamFn(model, context, options);
    return (async () => {
      // Waiting for the physical GPU is healthy capacity admission, not a
      // silent model or a stuck controller. The enclosing run can still abort.
      const queued = Boolean(active || pending.length);
      const wait = queued
        ? watchdog?.beginWait({
            kind: "global_capacity",
            isCurrent: () => !options?.signal?.aborted && watchdog.isCurrent(),
          })
        : undefined;
      let release: (outcome: string) => void;
      try {
        release = await acquire(model, identity, options?.signal);
      } finally {
        wait?.close();
      }
      let stream: MutableAssistantMessageEventStream;
      try {
        options?.signal?.throwIfAborted();
        stream = await streamFn(model, context, options);
      } catch (error) {
        release("error");
        throw error;
      }
      // Do not invoke consumer result decorators early. Native providers
      // publish actual producer settlement; structural streams release on
      // iterator exhaustion/close or explicit result settlement.
      const completion = nativeCompletion.get(stream) ?? getEventStreamCompletion(stream);
      if (completion) {
        void completion.then(
          (result) =>
            release(
              result && typeof result === "object" && "stopReason" in result
                ? String(result.stopReason)
                : "completed",
            ),
          () => release("error"),
        );
        return stream;
      }
      return wrapStreamObjectSettlement(
        stream,
        async () => release("settled"),
        () => false,
        async () => release("closed"),
      );
    })();
  };
}
