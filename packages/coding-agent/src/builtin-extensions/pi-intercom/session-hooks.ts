import { scheduleInboundFlush, startSessionRuntime } from "./connection.ts";
import {
  buildPresenceIdentity,
  clearInboundFlushTimer,
  clearNamePollTimer,
  clearReconnectTimer,
  clearStartupConnectTimer,
  currentStatus,
  getLiveContext,
  type IntercomState,
  rejectReplyWaiter,
  restoreIntercomSessionId,
  syncPresenceIdentity,
  syncPresenceStatus,
} from "./intercom-state.ts";
import type { Message, SessionInfo } from "./types.ts";
import { InlineMessageComponent } from "./ui/inline-message.ts";

/** Registers the session lifecycle and presence hooks, the inbound message renderer and the tool error marker. `unsubscribeSubagentRelays` stops the subagent relays at shutdown. */
export function registerSessionHooks(state: IntercomState, unsubscribeSubagentRelays: () => void): void {
  const { pi, config } = state;
  pi.on("session_start", (_event, ctx) => {
    if (!config.enabled) {
      return;
    }
    startSessionRuntime(state, ctx);
  });
  
  pi.on("session_shutdown", async () => {
    unsubscribeSubagentRelays();
    state.shuttingDown = true;
    state.disposed = true;
    state.runtimeGeneration += 1;
    clearStartupConnectTimer(state);
    clearReconnectTimer(state);
    clearNamePollTimer(state);
    restoreIntercomSessionId(state);
    rejectReplyWaiter(state, new Error("Session shutting down"));
    state.replyTracker.reset();
    state.pendingIdleMessages.length = 0;
    clearInboundFlushTimer(state);
    state.agentRunning = false;
    state.activeTools.clear();
    if (state.client) {
      await state.client.disconnect();
      state.client = null;
    }
    state.runtimeContext = null;
    state.currentSessionId = null;
    state.sessionStartedAt = null;
  });
  pi.on("turn_end", () => {
    if (!getLiveContext(state)) {
      return;
    }
    state.replyTracker.endTurn();
    scheduleInboundFlush(state, 0);
  });
  pi.on("agent_start", () => {
    if (!getLiveContext(state)) {
      return;
    }
    state.agentRunning = true;
    state.activeTools.clear();
    syncPresenceStatus(state);
  });
  pi.on("tool_execution_start", (event) => {
    if (!getLiveContext(state)) {
      return;
    }
    state.activeTools.set(event.toolCallId, event.toolName);
    syncPresenceStatus(state);
  });
  pi.on("tool_execution_end", (event) => {
    if (!getLiveContext(state)) {
      return;
    }
    state.activeTools.delete(event.toolCallId);
    syncPresenceStatus(state);
  });
  pi.on("agent_end", () => {
    if (!getLiveContext(state)) {
      return;
    }
    state.agentRunning = false;
    state.activeTools.clear();
    syncPresenceStatus(state);
    scheduleInboundFlush(state, 0);
  });
  pi.on("turn_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!state.currentSessionId || sessionId !== state.currentSessionId) {
      if (!config.enabled) {
        return;
      }
      startSessionRuntime(state, ctx);
      state.replyTracker.beginTurn();
      return;
    }
    if (!getLiveContext(state, ctx)) {
      return;
    }
    syncPresenceIdentity(state, sessionId);
    state.replyTracker.beginTurn();
  });
  pi.on("model_select", (event, ctx) => {
    if (!getLiveContext(state, ctx)) {
      return;
    }
    state.currentModel = event.model.id;
    if (state.client) {
      state.client.updatePresence({
        ...buildPresenceIdentity(pi, ctx.sessionManager.getSessionId()),
        model: event.model.id,
        status: currentStatus(state),
      });
    }
  });

  pi.registerMessageRenderer("intercom_message", (message, options, theme) => {
    const details = message.details as { from: SessionInfo; message: Message; replyCommand?: string; bodyText?: string } | undefined;
    if (!details) return undefined;
    // lunr: hide subagent relay messages (subagent-result, subagent-control) from the chat — the subagent tool result view
    // already shows the outcome (✓/stats); the message stays in the transcript for
    // the model. Returning undefined would fall back to the default boxed renderer,
    // so return a zero-line component instead.
    const sender = details.from?.name || details.from?.id;
    if (sender === "subagent-result" || sender === "subagent-control") {
      return { render: () => [], invalidate() {} };
    }
    return new InlineMessageComponent(details.from, details.message, theme, details.replyCommand, details.bodyText, !options.expanded);
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "intercom" && event.toolName !== "contact_supervisor") {
      return;
    }
    if (!event.details || typeof event.details !== "object") {
      return;
    }

    const details = event.details as { error?: unknown; delivered?: unknown };
    if (details.error === true || details.delivered === false) {
      return { isError: true };
    }
  });
}
