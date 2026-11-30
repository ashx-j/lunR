import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { IntercomClient } from "./broker/client.ts";
import { isNativeSupervisorChannelActive, spawnBrokerIfNeeded } from "./broker/spawn.ts";
import { formatAttachments, toError } from "./format.ts";
import {
  buildPresenceIdentity,
  buildRegistration,
  clearInboundFlushTimer,
  clearNamePollTimer,
  clearReconnectTimer,
  clearStartupConnectTimer,
  getLiveContext,
  getReconnectDelayMs,
  type InboundMessageEntry,
  type IntercomState,
  publishIntercomSessionId,
  rejectReplyWaiter,
  startNamePoll,
} from "./intercom-state.ts";
import type { Message, SessionInfo } from "./types.ts";

const INBOUND_FLUSH_DELAY_MS = 200;
const INBOUND_IDLE_RETRY_MS = 500;

function shouldTriggerInboundMessage(state: IntercomState, entry: InboundMessageEntry, forceTrigger = false): boolean {
  if (forceTrigger) {
    return true;
  }
  if (state.config.inboundTrigger === "always") {
    return true;
  }
  if (state.config.inboundTrigger === "replies") {
    return Boolean(entry.message.replyTo);
  }
  return false;
}
export function sendIncomingMessage(state: IntercomState, entry: InboundMessageEntry, delivery: "trigger" | "followUp", generation = state.runtimeGeneration, forceTrigger = false): void {
  if (state.runtimeStarted && !getLiveContext(state, state.runtimeContext, generation)) {
    return;
  }
  if (delivery !== "followUp") {
    state.replyTracker.queueTurnContext({ from: entry.from, message: entry.message, receivedAt: Date.now() });
  }
  const senderDisplay = entry.from.name || entry.from.id.slice(0, 8);
  const replyInstruction = entry.replyCommand ? `\n\nTo reply, use the intercom tool: ${entry.replyCommand}` : "";
  state.pi.sendMessage(
    {
      customType: "intercom_message",
      content: `**📨 From ${senderDisplay}** (${entry.from.cwd})${replyInstruction}\n\n${entry.bodyText}`,
      display: true,
      details: entry,
    },
    delivery === "trigger" && shouldTriggerInboundMessage(state, entry, forceTrigger)
      ? { triggerTurn: true }
      : { deliverAs: "followUp" }
  );
}
export function scheduleInboundFlush(state: IntercomState, delayMs = INBOUND_FLUSH_DELAY_MS): void {
  if (!getLiveContext(state)) {
    return;
  }
  const scheduledGeneration = state.runtimeGeneration;
  clearInboundFlushTimer(state);
  state.inboundFlushTimer = setTimeout(() => {
    state.inboundFlushTimer = null;
    flushIdleMessages(state, scheduledGeneration);
  }, delayMs);
}
function flushIdleMessages(state: IntercomState, generation = state.runtimeGeneration): void {
  if (state.pendingIdleMessages.length === 0) {
    return;
  }
  const ctx = getLiveContext(state, state.runtimeContext, generation);
  if (!ctx) {
    return;
  }

  let isIdle: boolean;
  try {
    isIdle = ctx.isIdle();
  } catch {
    // Stale contexts are cleaned up by shutdown/reload; do not deliver queued messages through them.
    return;
  }
  if (!isIdle) {
    scheduleInboundFlush(state, INBOUND_IDLE_RETRY_MS);
    return;
  }

  const entries = state.pendingIdleMessages.splice(0, state.pendingIdleMessages.length);
  entries.forEach((entry, index) => {
    sendIncomingMessage(state, entry, index === 0 ? "trigger" : "followUp");
  });
}
function queueIdleMessage(state: IntercomState, entry: InboundMessageEntry): void {
  state.pendingIdleMessages.push(entry);
  scheduleInboundFlush(state);
}
function handleIncomingMessage(state: IntercomState, ctx: ExtensionContext, from: SessionInfo, message: Message): void {
  const messageGeneration = state.runtimeGeneration;
  const liveContext = getLiveContext(state, ctx, messageGeneration);
  if (!liveContext) {
    return;
  }
  if (state.replyWaiter) {
    const senderTarget = from.name || from.id;
    const fromMatches = senderTarget.toLowerCase() === state.replyWaiter.from.toLowerCase()
      || from.id === state.replyWaiter.from;
    const replyMatches = message.replyTo === state.replyWaiter.replyTo;
    if (fromMatches && replyMatches) {
      state.replyWaiter.resolve(message);
      return;
    }
  }
  const attachmentText = message.content.attachments?.length
    ? formatAttachments(message.content.attachments)
    : "";
  const bodyText = `${message.content.text}${attachmentText}`;
  const replyCommand = state.config.replyHint && message.expectsReply
    ? `intercom({ action: "reply", message: "..." })`
    : undefined;
  state.replyTracker.recordIncomingMessage(from, message);
  const entry = { from, message, replyCommand, bodyText };
  void (async () => {
    const activeContext = getLiveContext(state, liveContext, messageGeneration);
    if (!activeContext) {
      return;
    }
    if (!activeContext.isIdle()) {
      if (!activeContext.hasUI) {
        const activeClient = state.client;
        if (!message.replyTo && activeClient?.isConnected()) {
          try {
            const result = await activeClient.send(from.id, {
              text: "This agent is running in non-interactive mode and cannot respond to intercom messages while it is working. It will continue its current task and exit when done.",
              replyTo: message.id,
            });
            if (result.delivered && getLiveContext(state, liveContext, messageGeneration)) {
              state.replyTracker.markReplied(message.id);
            }
          } catch {
            // Best-effort reply; keep the busy non-interactive session running either way.
          }
        }
        return;
      }
      queueIdleMessage(state, entry);
      return;
    }
    if (getLiveContext(state, liveContext, messageGeneration)) {
      sendIncomingMessage(state, entry, "trigger", messageGeneration);
    }
  })();
}
function attachClientHandlers(state: IntercomState, nextClient: IntercomClient): void {
  nextClient.on("message", (from, message) => {
    const liveContext = getLiveContext(state);
    if (state.client !== nextClient || !liveContext) {
      return;
    }
    handleIncomingMessage(state, liveContext, from, message);
  });
  nextClient.on("disconnected", (error: Error) => {
    if (state.client !== nextClient) {
      return;
    }
    rejectReplyWaiter(state, new Error(`Disconnected while waiting for reply: ${error.message}`, { cause: error }));
    state.client = null;
    if (!state.shuttingDown && !state.disposed) {
      clearReconnectTimer(state);
      scheduleReconnect(state);
    }
  });
  nextClient.on("error", () => {
    // Keep broker/socket noise out of the TUI. Reconnect logic runs from the disconnect path.
  });
}
function scheduleReconnect(state: IntercomState): void {
  if (state.disposed || state.shuttingDown || state.reconnectTimer || state.reconnectPromise || !getLiveContext(state)) {
    return;
  }
  const scheduledGeneration = state.runtimeGeneration;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (scheduledGeneration !== state.runtimeGeneration || !getLiveContext(state)) {
      return;
    }
    state.reconnectAttempt += 1;
    void ensureConnected(state, "background").catch(() => {
      // ensureConnected(state, "background") already queued the next retry.
    });
  }, getReconnectDelayMs(state));
}
export async function ensureConnected(state: IntercomState, reason: "startup" | "background" | "tool" | "overlay"): Promise<IntercomClient> {
  if (!state.config.enabled) {
    throw new Error("Intercom disabled");
  }
  if (state.disposed || state.shuttingDown) {
    throw new Error("Intercom shutting down");
  }
  if (state.client && state.client.isConnected()) {
    return state.client;
  }
  const contextAtStart = getLiveContext(state);
  const generationAtStart = state.runtimeGeneration;
  if (!contextAtStart || !state.currentSessionId || state.sessionStartedAt === null) {
    throw new Error("Intercom runtime not initialized");
  }
  clearReconnectTimer(state);
  if (state.reconnectPromise && state.reconnectPromiseGeneration === generationAtStart) {
    return state.reconnectPromise;
  }
  const nextReconnectPromise = (async () => {
    const nextClient = new IntercomClient();
    state.client = nextClient;
    attachClientHandlers(state, nextClient);
    try {
      await spawnBrokerIfNeeded(state.config.brokerCommand, state.config.brokerArgs);
      // buildRegistration throws before the second argument is read when there is no session id.
      await nextClient.connect(buildRegistration(state), state.currentSessionId!);
      if (!getLiveContext(state, contextAtStart, generationAtStart)) {
        await nextClient.disconnect();
        throw new Error("Intercom runtime no longer active");
      }
      state.client = nextClient;
      state.reconnectAttempt = 0;
      return nextClient;
    } catch (error) {
      if (state.client === nextClient) {
        state.client = null;
      }
      if (reason === "background" && getLiveContext(state, contextAtStart, generationAtStart)) {
        scheduleReconnect(state);
      }
      throw toError(error);
    } finally {
      // The try starts with an await, so this finally runs after nextReconnectPromise is assigned.
      if (state.reconnectPromise === nextReconnectPromise!) {
        state.reconnectPromise = null;
        state.reconnectPromiseGeneration = null;
      }
    }
  })();
  state.reconnectPromise = nextReconnectPromise;
  state.reconnectPromiseGeneration = generationAtStart;
  return nextReconnectPromise;
}
export async function resolveSessionTarget(activeClient: IntercomClient, nameOrId: string): Promise<string | null> {
  const sessions = await activeClient.listSessions();
  const byId = sessions.find(s => s.id === nameOrId);
  if (byId) {
    return byId.id;
  }
  const lowerName = nameOrId.toLowerCase();
  const byName = sessions.filter(s => s.name?.toLowerCase() === lowerName);
  if (byName.length > 1) {
    throw new Error(`Multiple sessions named "${nameOrId}" are connected. Use the session ID instead.`);
  }
  if (byName.length === 1) {
    return byName[0]!.id;
  }

  const byIdPrefix = sessions.filter(s => s.id.startsWith(nameOrId));
  if (byIdPrefix.length === 1) {
    return byIdPrefix[0]!.id;
  }
  if (byIdPrefix.length > 1) {
    throw new Error(`Multiple sessions match ID prefix "${nameOrId}". Use a longer session ID prefix.`);
  }
  return null;
}
export function startSessionRuntime(state: IntercomState, ctx: ExtensionContext): void {
  const previousClient = state.client;
  if (previousClient) {
    state.client = null;
    void previousClient.disconnect().catch(() => undefined);
  }
  state.shuttingDown = false;
  state.disposed = false;
  state.runtimeStarted = true;
  state.runtimeGeneration += 1;
  state.reconnectAttempt = 0;
  clearReconnectTimer(state);
  clearStartupConnectTimer(state);
  clearNamePollTimer(state);
  clearInboundFlushTimer(state);
  rejectReplyWaiter(state, new Error("Session replaced"));
  state.replyTracker.reset();
  state.pendingIdleMessages.length = 0;
  state.runtimeContext = ctx;
  state.currentSessionId = ctx.sessionManager.getSessionId();
  publishIntercomSessionId(state.currentSessionId);
  state.currentModel = ctx.model?.id ?? "unknown";
  state.sessionStartedAt = Date.now();
  state.lastPresenceName = buildPresenceIdentity(state.pi, state.currentSessionId).name;
  state.agentRunning = false;
  state.activeTools.clear();
  startNamePoll(state);
  if (isNativeSupervisorChannelActive()) {
    return;
  }
  const startupGeneration = state.runtimeGeneration;
  state.startupConnectTimer = setTimeout(() => {
    state.startupConnectTimer = null;
    if (!getLiveContext(state, ctx, startupGeneration)) {
      return;
    }
    void ensureConnected(state, "startup").catch(() => {
      if (!getLiveContext(state, ctx, startupGeneration)) {
        return;
      }
      state.client = null;
      scheduleReconnect(state);
    });
  }, 0);
}
