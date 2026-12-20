import crypto from "node:crypto";
import { imageMimeFromFormat } from "@openclaw/media-core/mime";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { registerAgentRunDelegatedAuthorityClosedHandler } from "../../infra/agent-run-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readImageMetadataFromHeader } from "../../media/image-header-metadata.js";
import type {
  ComputerActResult,
  ComputerUseV2ActionName,
} from "../../plugins/computer-use-contract.js";
import { COMPUTER_USE_V2_ACTION_NAMES } from "../../plugins/computer-use-contract.js";
import {
  GAME_WINDOW_COMPUTER_ACTIONS,
  gameWindowGrantActions,
  gameWindowSubjectKey,
  isGameWindowComputerAction,
  matchingGameWindow,
  resolveGameWindowSubject,
  type GameWindowSubject,
  type ListedGameWindow,
} from "../../plugins/game-window-computer-grant.js";
import { sleep } from "../../utils/sleep.js";
import type { PreparedPairedComputerUse } from "../computer-use-node-capabilities.js";
import {
  DEFAULT_IMAGE_MAX_DIMENSION_PX,
  resolveImageSanitizationLimits,
} from "../image-sanitization.js";
import { readNodePermissionError } from "../node-permission-error.js";
import type { AgentToolResult } from "../runtime/index.js";
import { markToolExecutionRefused } from "../tool-effect-receipt.js";
import { sanitizeContentBlocksImages } from "../tool-images.js";
import { type AnyAgentTool, readFiniteNumberParam, readToolStringParam } from "./common.js";
import { buildComputerToolDescription } from "./computer-tool-description.js";
import { ComputerToolSession } from "./computer-tool-node.js";
import { buildComputerActParams, isComputerActAction } from "./computer-tool-request.js";
import {
  availableComputerActions,
  COMPUTER_TOOL_ACTIONS,
  createComputerToolSchema,
} from "./computer-tool-schema.js";
import type {
  ComputerContextEpoch,
  ComputerObservationState,
  ComputerToolAction,
  ComputerToolTransport,
  ResolvedComputerTarget,
} from "./computer-tool-shared.js";
import {
  AFTER_ACTION_SCREENSHOT_DELAY_MS,
  COMPUTER_REF_WIDTH,
  computerFrameImageIdentity,
  computerTargetDetails,
  isComputerObservationAction,
  MAX_WAIT_SECONDS,
  MODEL_OBSERVATION_MAX_ELEMENTS,
} from "./computer-tool-shared.js";
import { readGatewayCallOptions } from "./gateway.js";
import {
  getInProcessGatewayToolContext,
  runWithGatewayToolCleanupContext,
} from "./in-process-gateway.js";
import { jsonResult, textResult } from "./tool-results.js";

export type { ComputerContextEpoch, ComputerToolTransport } from "./computer-tool-shared.js";

type ModelObservationProjection = NonNullable<ComputerActResult["observation"]> & {
  truncatedElements?: number;
};

function projectComputerActResultMetadata(result: ComputerActResult) {
  const observation: ModelObservationProjection | undefined = result.observation
    ? { ...result.observation, ...(result.observation.base64 ? { base64: "[image]" } : {}) }
    : undefined;
  const details = result.details ? { ...result.details } : undefined;
  for (const projection of [observation, details]) {
    if (
      Array.isArray(projection?.elements) &&
      projection.elements.length > MODEL_OBSERVATION_MAX_ELEMENTS
    ) {
      const originalLength = projection.elements.length;
      projection.elements = projection.elements.slice(0, MODEL_OBSERVATION_MAX_ELEMENTS);
      projection.truncatedElements = originalLength - MODEL_OBSERVATION_MAX_ELEMENTS;
    }
  }
  return {
    ...result,
    ...(observation ? { observation } : {}),
    ...(details ? { details } : {}),
  };
}

function computerActResultText(action: ComputerToolAction, result: ComputerActResult): string {
  return JSON.stringify({ action, ...projectComputerActResultMetadata(result) });
}

async function projectComputerImage(params: {
  image?: { base64: string; mimeType: string };
  action: ComputerToolAction;
  referenceWidth: number;
}) {
  // Keep the delivered pixels within the replay cap so later turns cannot
  // resize the image underneath the coordinates bound to it.
  const content = await sanitizeContentBlocksImages(
    params.image
      ? [{ type: "image", data: params.image.base64, mimeType: params.image.mimeType }]
      : [],
    `computer:${params.action}`,
    { maxDimensionPx: params.referenceWidth },
  );
  const image = content.find((block) => block.type === "image");
  const dimensions = image ? readImageMetadataFromHeader(Buffer.from(image.data, "base64")) : null;
  return { content, image, dimensions };
}

function prepareComputerArguments(args: unknown): unknown {
  if (!isRecord(args)) {
    return args;
  }
  let prepared = args;
  for (const key of ["target", "node", "environmentId"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.trim() === "") {
      if (prepared === args) {
        prepared = { ...args };
      }
      delete prepared[key];
    }
  }
  return prepared;
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let index = 0;
  while (index < max && a[index] === b[index]) {
    index += 1;
  }
  return index;
}

/**
 * Suggests the declared parameter name a confabulated key most likely meant.
 * Confabulated names share a long prefix with the real name (windowRefLocal ->
 * windowRef, durationSeconds -> duration); unrelated names get no suggestion.
 */
function closestDeclaredParameterName(
  name: string,
  declared: ReadonlySet<string>,
): string | undefined {
  const lowered = name.toLowerCase();
  let best: string | undefined;
  let bestScore = 0;
  for (const candidate of declared) {
    const score = commonPrefixLength(lowered, candidate.toLowerCase());
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return bestScore >= 4 ? best : undefined;
}

/**
 * Fallback for confabulated names the prefix heuristic cannot match (short
 * names like `key`, or semantic renames): suggests the unique declared
 * parameter whose description mentions the name as a whole word. Ambiguous or
 * absent mentions yield no suggestion. Derived from the declared schema,
 * never a hardcoded mapping.
 */
function descriptionMentionedParameterName(
  name: string,
  descriptions: ReadonlyMap<string, string>,
): string | undefined {
  const token = name.toLowerCase();
  if (token.length < 2) {
    return undefined;
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\b${escaped}\\b`, "i");
  let best: string | undefined;
  for (const [candidate, description] of descriptions) {
    if (pattern.test(description)) {
      if (best !== undefined) {
        return undefined;
      }
      best = candidate;
    }
  }
  return best;
}

function declaredParameterDescriptionIndex(schema: unknown): Map<string, string> {
  const index = new Map<string, string>();
  const properties = (schema as { properties?: Record<string, unknown> }).properties;
  if (!properties) {
    return index;
  }
  for (const [name, spec] of Object.entries(properties)) {
    const description = (spec as { description?: unknown }).description;
    if (typeof description === "string" && description.trim()) {
      index.set(name, description);
    }
  }
  return index;
}

function unknownParameterMessage(
  params: Record<string, unknown>,
  declared: ReadonlySet<string>,
  descriptions: ReadonlyMap<string, string>,
): string | undefined {
  const unknown = Object.keys(params).filter((key) => !declared.has(key));
  if (unknown.length === 0) {
    return undefined;
  }
  return unknown
    .map((key) => {
      const closest =
        closestDeclaredParameterName(key, declared) ??
        descriptionMentionedParameterName(key, descriptions);
      return closest ? `unknown parameter ${key}; expected ${closest}` : `unknown parameter ${key}`;
    })
    .join("; ");
}

function listedGameWindows(details: ComputerActResult["details"]): ListedGameWindow[] {
  const windows = details && Array.isArray(details.windows) ? details.windows : [];
  return windows.flatMap((entry) => {
    if (!isRecord(entry)) {
      return [];
    }
    return [
      {
        ...entry,
        windowRef: typeof entry.windowRef === "string" ? entry.windowRef : undefined,
        pid: typeof entry.pid === "number" ? entry.pid : undefined,
        windowId: typeof entry.windowId === "number" ? entry.windowId : undefined,
      },
    ];
  });
}

export function createComputerTool(options?: {
  config?: OpenClawConfig;
  computerExecutionId?: string;
  /** Stable run scope used to deduplicate a replayed model tool call on the node. */
  idempotencyScope?: string;
  /** Tracks whether the current screenshot pixels still reach model context. */
  contextEpoch?: ComputerContextEpoch;
  /** Host-owned session desktop; omitted for ordinary paired-node selection. */
  transport?: ComputerToolTransport;
  /** Host-prepared effective paired-node action surface for pre-execution serialization. */
  pairedNodeComputerUse?: PreparedPairedComputerUse;
  /** Owner grant for one registered game window. Full desktop control stays unavailable. */
  gameWindow?: {
    node: string;
    agentId: string;
    sessionKey: string;
  };
  /** Attempt owner for deterministic provider-execution cleanup. */
  registerRunCleanup?: (cleanup: (reason: string) => Promise<void>) => void;
}): AnyAgentTool {
  const executionId = options?.computerExecutionId ?? crypto.randomUUID();
  const hasCleanupOwner = options?.registerRunCleanup !== undefined;
  const availableActions = (actions: readonly ComputerUseV2ActionName[]) =>
    availableComputerActions(actions, hasCleanupOwner).filter(
      (action) => !options?.gameWindow || isGameWindowComputerAction(action),
    );
  const configuredLimits = resolveImageSanitizationLimits(options?.config);
  // Replay sanitization must not resize the image underneath its coordinate frame.
  const referenceWidth = Math.max(
    1,
    Math.min(COMPUTER_REF_WIDTH, configuredLimits.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX),
  );
  const targetScope = options?.transport
    ? "session"
    : options?.pairedNodeComputerUse?.gateway?.configured === false
      ? "node"
      : "paired";
  // Harnesses serialize the schema before execution; a prepared desktop must
  // advertise its full action surface before the first observation.
  const initialCapabilities =
    options?.transport?.computerUse ?? options?.pairedNodeComputerUse?.guidanceCapabilities;
  const preparedPairedActions = options?.transport ? undefined : options?.pairedNodeComputerUse;
  const initialPairedActions = preparedPairedActions
    ? COMPUTER_USE_V2_ACTION_NAMES.filter(
        (action) =>
          COMPUTER_TOOL_ACTIONS.includes(action) || preparedPairedActions.actions.includes(action),
      )
    : COMPUTER_TOOL_ACTIONS;
  const gameWindow = options?.gameWindow;
  const grantedTargetScope = gameWindow ? "node" : targetScope;
  const parameterSchema = createComputerToolSchema(
    availableActions(
      gameWindow
        ? GAME_WINDOW_COMPUTER_ACTIONS
        : (options?.transport?.computerUse?.actions ?? initialPairedActions),
    ),
    grantedTargetScope,
  );
  // Fail-fast parameter strictness (ticket 6e7581271d72e573): harness schema
  // validation silently drops unknown properties, so a confabulated parameter
  // name (windowRefLocal instead of windowRef) otherwise surfaces only as a
  // confusing missing-parameter refusal after repeated retries. Allowed names
  // derive from the declared schema properties, never a hardcoded list.
  const declaredParameterNames = new Set<string>([
    ...Object.keys((parameterSchema as { properties?: Record<string, unknown> }).properties ?? {}),
    // Routing and gateway parameters the tool code reads regardless of target
    // scope. Session scope omits them from the advertised schema while the code
    // still accepts them (prepareComputerArguments trims the selectors;
    // readGatewayCallOptions and target resolution read the rest).
    "target",
    "node",
    "environmentId",
    "gatewayUrl",
    "gatewayToken",
    "timeoutMs",
  ]);
  const declaredParameterDescriptions = declaredParameterDescriptionIndex(parameterSchema);
  let capabilityNotice: string | undefined;
  let grantedWindow: { ref: string; key: string } | undefined;
  let activeSubject: GameWindowSubject | undefined;
  const refuseGameWindow = (code: string, message: string) =>
    markToolExecutionRefused(jsonResult({ status: "refused", code, message }), {
      kind: "gated",
      reason: code,
    });
  const prepareGrantedCall = async (
    params: Record<string, unknown>,
    action: string,
    receivedCallKeys: readonly string[],
  ) => {
    if (!gameWindow) {
      return undefined;
    }
    if (action === "left_mouse_down" || action === "left_mouse_up") {
      return refuseGameWindow(
        "COMPUTER_UNSUPPORTED_ACTION",
        `${action} is not available on the Windows game-window grant. For sustained pointer input use left_click_drag with button:"right", or modifiers:"alt" plus deliveryMode:"foreground", and duration (<=10 seconds): the gesture holds the pointer button for its bounded duration and always releases it.`,
      );
    }
    if (!isGameWindowComputerAction(action)) {
      return refuseGameWindow(
        "QA_GAME_WINDOW_ACTION",
        `This grant allows ${gameWindowGrantActions()} on the registered game window only.`,
      );
    }
    const requestedNode = readToolStringParam(params, "node");
    const requestedTarget = readToolStringParam(params, "target");
    if (
      readToolStringParam(params, "environmentId") ||
      requestedTarget === "gateway" ||
      (requestedNode !== undefined && requestedNode !== gameWindow.node)
    ) {
      return refuseGameWindow(
        "QA_GAME_WINDOW_NODE",
        `This grant controls node ${gameWindow.node} only.`,
      );
    }
    params.target = "node";
    params.node = gameWindow.node;
    delete params.environmentId;
    activeSubject = await resolveGameWindowSubject({
      agentId: gameWindow.agentId,
      sessionKey: gameWindow.sessionKey,
    });
    if (!activeSubject) {
      grantedWindow = undefined;
      return refuseGameWindow(
        "QA_GAME_WINDOW_UNBOUND",
        "Launch the registered build with the studio launcher so its project, executable, process, and window are recorded, then list_windows.",
      );
    }
    const key = gameWindowSubjectKey(activeSubject);
    if (grantedWindow?.key !== key) {
      grantedWindow = undefined;
    }
    if (action === "list_windows") {
      return undefined;
    }
    const windowRef = readToolStringParam(params, "windowRef");
    if (!grantedWindow || windowRef !== grantedWindow.ref) {
      // Echo the expected and received parameter keys so a wrong or confabulated
      // parameter name self-corrects in one round instead of burning retries
      // (ticket 6e7581271d72e573). receivedCallKeys reflects the model's original
      // call, before this grant path injects target/node.
      const receivedKeys = [...receivedCallKeys].sort();
      const expectation = grantedWindow?.ref
        ? `Expected the windowRef returned by list_windows; received call keys: ${receivedKeys.join(", ") || "(none)"}.`
        : `No registered window bound yet; call list_windows first; received call keys: ${receivedKeys.join(", ") || "(none)"}.`;
      return refuseGameWindow(
        "QA_GAME_WINDOW_MISMATCH",
        `list_windows first and use only the windowRef it returned for the registered build. ${expectation}`,
      );
    }
    return undefined;
  };
  // Serialize execute() per tool instance. This runtime can dispatch parallel
  // tool calls (some providers enable it by default), but desktop input and the
  // shared target/frame/button state must apply in model order, not completion
  // order: a click racing a type could type into the wrong app, and split
  // mouse down/move/up could interleave. Chaining preserves invocation order.
  let opQueue: Promise<unknown> = Promise.resolve();
  const serialize = (
    fn: () => Promise<AgentToolResult<unknown>>,
  ): Promise<AgentToolResult<unknown>> => {
    const run = async () => {
      const result = await fn();
      if (capabilityNotice) {
        result.content.push({ type: "text", text: capabilityNotice });
        capabilityNotice = undefined;
      }
      return result;
    };
    const result = opQueue.then(run, run);
    opQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const session = new ComputerToolSession({
    executionId,
    idempotencyScope: options?.idempotencyScope,
    contextEpoch: options?.contextEpoch,
    transport: gameWindow ? undefined : options?.transport,
    gatewayStatus: options?.pairedNodeComputerUse?.gateway,
    onCapabilitiesChanged: (capabilities) => {
      // Live target facts append to history, never rewrite the provider prefix.
      capabilityNotice = `Current computer capabilities: ${JSON.stringify({
        actions: availableActions(capabilities?.actions ?? COMPUTER_TOOL_ACTIONS),
        targets: capabilities?.targets,
        observations: capabilities?.observations,
        deliveryModes: capabilities?.deliveryModes,
      })}`;
    },
    registerRunCleanup: options?.registerRunCleanup,
    getOperationQueue: () => opQueue,
  });
  if (options?.computerExecutionId && !hasCleanupOwner) {
    const context = getInProcessGatewayToolContext();
    const stop = registerAgentRunDelegatedAuthorityClosedHandler((closed, approvalReason) => {
      if (!approvalReason && closed.operationalRunInstance.instanceId === executionId) {
        stop();
        void runWithGatewayToolCleanupContext(
          () => session.dispose("run-ended"),
          () => context,
        ).catch((error: unknown) =>
          createSubsystemLogger("agents/computer").warn(formatErrorMessage(error)),
        );
      }
    });
  }

  const captureAndDeliverScreenshot = async (params: {
    noteLines: string[];
    resolved: ResolvedComputerTarget;
    action: ComputerToolAction;
    toolCallId: string;
    signal?: AbortSignal;
  }) => {
    const capture = await session.captureScreenshot(params.resolved, referenceWidth, params.signal);
    const target = params.resolved.target;
    const { noteLines, action } = params;
    const frameId = crypto.randomUUID();
    const { content, dimensions } = await projectComputerImage({
      image: capture,
      action,
      referenceWidth,
    });
    const dims = dimensions ? `${dimensions.width}x${dimensions.height}` : "unknown size";
    const screenshotText = [
      ...noteLines,
      `screenshot ${dims} (screen ${target.screenIndex}, frameId ${frameId})`,
    ].join("\n");
    const result: AgentToolResult<unknown> = {
      content: [{ type: "text", text: screenshotText }, ...content],
      details: {
        ...computerTargetDetails(target),
        action,
        width: dimensions?.width,
        height: dimensions?.height,
        screenIndex: target.screenIndex,
        frameId,
        refWidth: referenceWidth,
        media: { outbound: false },
      },
    };
    const imageIdentity = computerFrameImageIdentity(result.content);
    const previousFrame = session.refreshUnchangedFrame({
      target: params.resolved.target,
      capture,
      imageIdentity,
    });
    if (previousFrame) {
      const text = [
        ...params.noteLines,
        `screen unchanged since previous frame (frameId ${previousFrame.id}); screenshot omitted — keep using this frameId for coordinates`,
      ].join("\n");
      return textResult(text, {
        ...computerTargetDetails(params.resolved.target),
        action: params.action,
        screenIndex: params.resolved.target.screenIndex,
        frameId: previousFrame.id,
        refWidth: referenceWidth,
      });
    }
    session.bindDeliveredFrame({
      resolved: params.resolved,
      capture,
      frameId,
      toolCallId: params.toolCallId,
      imageIdentity,
    });
    return result;
  };

  const tool: AnyAgentTool = {
    label: "Computer",
    name: "computer",
    // Catalog bridges serialize nested results as JSON, which strips the
    // model-visible screenshot block that coordinate actions depend on.
    catalogMode: "direct-only",
    executionMode: "sequential",
    // Observing a desktop repeats by design; input actions still count.
    repeatable: { actions: ["screenshot", "wait"] },
    description: gameWindow
      ? `Control only the registered game window on node ${JSON.stringify(gameWindow.node)}. Call list_windows. For interactive checks use bring_to_front with the returned windowRef to focus the player, then get_window_state for its image and observationId. ${gameWindowGrantActions()} use that windowRef and observationId and return a fresh image. left_click_drag is a bounded gesture: button, modifiers (on Windows an Alt-modified drag needs deliveryMode:"foreground"), and duration (<=10 seconds) hold the pointer button for the drag and always release it; a right-button drag or Alt+left drag produces sustained camera input. hold_key sustains keys on the registered window for a bounded duration (<=10 seconds) and always releases; it uses the windowRef from list_windows. Coordinates are pixels of the latest window image. Other windows, the desktop, and other nodes are outside this grant.`
      : buildComputerToolDescription(initialCapabilities, targetScope),
    parameters: parameterSchema,
    prepareArguments: prepareComputerArguments,
    execute: (toolCallId, args, signal) =>
      serialize(async () => {
        signal?.throwIfAborted();
        const params = prepareComputerArguments(args) as Record<string, unknown>;
        if (isRecord(params)) {
          const unknownMessage = unknownParameterMessage(
            params,
            declaredParameterNames,
            declaredParameterDescriptions,
          );
          if (unknownMessage) {
            return markToolExecutionRefused(
              jsonResult({
                status: "refused",
                code: "UNKNOWN_PARAMETER",
                message: unknownMessage,
              }),
              { kind: "gated", reason: "unknown_parameter" },
            );
          }
        }
        const action = readToolStringParam(params, "action", {
          required: true,
        }) as ComputerToolAction;
        const grantedRefusal = await prepareGrantedCall(
          params,
          action,
          isRecord(args) ? Object.keys(args) : [],
        );
        if (grantedRefusal) {
          return grantedRefusal;
        }
        const gatewayOpts = readGatewayCallOptions(params);
        const resolved = await session.resolveTarget({
          action,
          input: params,
          gatewayOpts,
          signal,
        });
        if ("unavailableAction" in resolved) {
          return markToolExecutionRefused(
            jsonResult({
              status: "refused",
              reason: "action_unavailable",
              action: resolved.unavailableAction,
              availableActions: gameWindow
                ? resolved.availableActions.filter(isGameWindowComputerAction)
                : resolved.availableActions,
            }),
            { kind: "gated", reason: "action_unavailable" },
          );
        }
        const deliverObservation = async (
          result: ComputerActResult,
          observationAction = action,
          precedingAction?: { action: ComputerToolAction; result: ComputerActResult },
        ) => {
          session.setTarget(resolved.target);
          const target = resolved.target;
          const observation = result.observation;
          // Observation images have no context-presence tracking, so they must never be deduplicated.
          const { content, image, dimensions } = await projectComputerImage({
            image: observation?.base64
              ? {
                  base64: observation.base64,
                  mimeType: imageMimeFromFormat(observation.format ?? "png") ?? "image/png",
                }
              : undefined,
            action: observationAction,
            referenceWidth,
          });
          // Pixels belong only in image content. Metadata describes the delivered bitmap;
          // accessibility bounds retain the provider's coordinate space.
          const metadata = projectComputerActResultMetadata(result);
          if (metadata.observation && dimensions) {
            Object.assign(metadata.observation, dimensions, {
              format: image?.mimeType === "image/jpeg" ? "jpeg" : "png",
            });
          }
          let imageCoordinates: ComputerObservationState["imageCoordinates"];
          if (result.details?.coordinateSpace === "image-pixels") {
            imageCoordinates =
              dimensions && observation?.width && observation.height
                ? {
                    kind: "available",
                    scaleX: observation.width / dimensions.width,
                    scaleY: observation.height / dimensions.height,
                  }
                : { kind: "unavailable" };
          }
          const projected: AgentToolResult<unknown> = {
            content: [
              ...(precedingAction
                ? [
                    {
                      type: "text" as const,
                      text: computerActResultText(precedingAction.action, precedingAction.result),
                    },
                  ]
                : []),
              { type: "text", text: JSON.stringify({ action: observationAction, ...metadata }) },
              ...content,
            ],
            details: {
              ...computerTargetDetails(target),
              action: precedingAction?.action ?? observationAction,
              screenIndex: target.screenIndex,
              // Keep mutation evidence separate from the read's coordinate space and other metadata.
              result: precedingAction
                ? projectComputerActResultMetadata(precedingAction.result)
                : metadata,
              ...(precedingAction ? { followUpObservation: metadata } : {}),
              media: { outbound: false },
            },
          };
          session.recordObservation(resolved, result, imageCoordinates);
          return projected;
        };

        if (action === "screenshot" || action === "wait" || action === "take_control") {
          const noteLines: string[] = [];
          if (action === "take_control") {
            await session.takeControl(resolved, toolCallId, signal);
            noteLines.push(
              "Agent took control of this desktop; the operator can take control again.",
            );
          }
          if (action === "wait") {
            const seconds =
              readFiniteNumberParam(params, "duration", {
                min: 0,
                max: MAX_WAIT_SECONDS,
                message: `duration must be 0-${MAX_WAIT_SECONDS} seconds for wait`,
              }) ?? 1;
            await sleep(Math.round(seconds * 1000), signal);
            noteLines.push(`waited ${seconds}s`);
          }
          return await captureAndDeliverScreenshot({
            noteLines,
            resolved,
            action,
            toolCallId,
            signal,
          });
        }

        if (!isComputerActAction(action)) {
          throw new Error(`Unknown action: ${action}`);
        }
        const wireParams = buildComputerActParams({
          action,
          input: params,
          executionId,
          screenIndex: resolved.target.screenIndex,
          displayFrameId: resolved.frame?.displayFrameId,
          refWidth: referenceWidth,
        });
        const actResult = await session.invokeComputerAct({
          resolved,
          wireParams,
          toolCallId,
          signal,
        });
        if (gameWindow && action === "list_windows") {
          if (!actResult.ok || !activeSubject) {
            return jsonResult(actResult);
          }
          const match = matchingGameWindow(listedGameWindows(actResult.details), activeSubject);
          if (!match?.windowRef) {
            grantedWindow = undefined;
            return refuseGameWindow(
              "QA_GAME_WINDOW_MISMATCH",
              `No window matched the registered build process ${activeSubject.pid} and window ${activeSubject.windowId}.`,
            );
          }
          grantedWindow = { ref: match.windowRef, key: gameWindowSubjectKey(activeSubject) };
          return jsonResult({ action: "list_windows", windows: [match] });
        }
        if (actResult.observation || isComputerObservationAction(action, params.dialogAction)) {
          return await deliverObservation(actResult);
        }
        // Browser preparation can launch a different window; its old native target is not an after-image.
        const windowRef = "windowRef" in wireParams ? wireParams.windowRef : undefined;
        const observeWindow =
          windowRef &&
          action !== "browser_prepare" &&
          resolved.capabilities?.actions.includes("get_window_state");
        try {
          await sleep(AFTER_ACTION_SCREENSHOT_DELAY_MS, signal);
          if (observeWindow) {
            const observation = await session.invokeComputerAct({
              resolved,
              wireParams: { action: "get_window_state", executionId, windowRef },
              toolCallId,
              purpose: "follow-up-observation",
              signal,
            });
            if (!observation.ok || !observation.observation?.observationId) {
              throw new Error(computerActResultText("get_window_state", observation));
            }
            return await deliverObservation(observation, "get_window_state", {
              action,
              result: actResult,
            });
          }
          if (gameWindow) {
            // A scoped grant must never fall back to a desktop screenshot.
            return jsonResult({ action, ...actResult });
          }
          return await captureAndDeliverScreenshot({
            noteLines: [computerActResultText(action, actResult)],
            resolved,
            action,
            toolCallId,
            signal,
          });
        } catch (err) {
          session.setTarget(resolved.target);
          signal?.throwIfAborted();
          // Input landed; a failed follow-up observation should not fail the action.
          const permissionMissing = readNodePermissionError(err);
          return textResult(
            `${computerActResultText(action, actResult)}\nfollow-up ${observeWindow ? "observation" : "screenshot"} failed: ${formatErrorMessage(err)}`,
            {
              ...computerTargetDetails(resolved.target),
              action,
              screenIndex: resolved.target.screenIndex,
              result: actResult,
              ...(permissionMissing ? { permissionMissing } : {}),
            },
          );
        }
      }),
  };
  return tool;
}
