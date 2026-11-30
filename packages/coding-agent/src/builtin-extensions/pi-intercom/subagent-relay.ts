import { randomUUID } from "crypto";
import { isDiagnosticControlEvent } from "../pi-subagents/src/runs/shared/subagent-control.ts";
import type { ControlEvent } from "../pi-subagents/src/shared/types.ts";
import { ensureConnected, resolveSessionTarget, sendIncomingMessage } from "./connection.ts";
import { getErrorMessage } from "./format.ts";
import { currentSessionTargetMatches, getLiveContext, type IntercomState } from "./intercom-state.ts";

const SUBAGENT_CONTROL_INTERCOM_EVENT = "subagent:control-intercom";
const SUBAGENT_RESULT_INTERCOM_EVENT = "subagent:result-intercom";
const SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT = "subagent:result-intercom-delivery";

function parseSubagentIntercomPayload(payload: unknown): { to: string; message: string; requestId?: string; ownerNotificationSessionId?: string } | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.to !== "string" || typeof record.message !== "string") {
    return null;
  }
  const requestId = typeof record.requestId === "string" ? record.requestId : undefined;
  const ownerNotificationSessionId = typeof record.ownerNotificationSessionId === "string" ? record.ownerNotificationSessionId : undefined;
  return { to: record.to, message: record.message, ...(requestId ? { requestId } : {}), ...(ownerNotificationSessionId ? { ownerNotificationSessionId } : {}) };
}
function deliverLocalSubagentRelayMessage(state: IntercomState, sender: "subagent-control" | "subagent-result", status: string, messageText: string): void {
  const liveContext = getLiveContext(state);
  const now = Date.now();
  sendIncomingMessage(state, {
    from: {
      id: sender,
      name: sender,
      cwd: liveContext?.cwd ?? "",
      model: sender,
      pid: process.pid,
      startedAt: now,
      lastActivity: now,
      status,
    },
    message: {
      id: randomUUID(),
      timestamp: now,
      content: { text: messageText },
    },
    bodyText: messageText,
  }, "trigger", state.runtimeGeneration, true);
}
function recordSubagentDeliveryError(state: IntercomState, entryType: string, to: string, message: string, error: unknown): void {
  state.pi.appendEntry(entryType, {
    to,
    message,
    error: getErrorMessage(error),
    timestamp: Date.now(),
  });
}
function emitResultDelivery(state: IntercomState, requestId: string | undefined, delivered: boolean, error?: unknown): void {
  if (!requestId) return;
  state.pi.events.emit(SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT, {
    requestId,
    delivered,
    ...(error ? { error: getErrorMessage(error) } : {}),
  });
}
function relaySubagentIntercomPayload(state: IntercomState, payload: unknown, options: {
  sender: "subagent-control" | "subagent-result";
  status: string;
  errorEntryType: string;
  acknowledge?: boolean;
}): void {
  const parsed = parseSubagentIntercomPayload(payload);
  if (!parsed) return;

  const relayGeneration = state.runtimeGeneration;
  const deliverLocal = () => {
    const ctx = getLiveContext(state, state.runtimeContext, relayGeneration);
    const ownerSessionId = ctx?.sessionManager.getSessionFile?.() ?? ctx?.sessionManager.getSessionId();
    // The owner already receives subagent-notify; keep the relay ACK without another model message.
    if (options.sender === "subagent-result" && ownerSessionId && parsed.ownerNotificationSessionId === ownerSessionId) return;
    deliverLocalSubagentRelayMessage(state, options.sender, options.status, parsed.message);
  };
  const key = options.acknowledge && parsed.requestId ? `${relayGeneration}:${parsed.requestId}` : undefined;
  let delivery = key ? state.resultDeliveries.get(key) : undefined;
  if (!delivery) {
    delivery = (async () => {
      const relayStillLive = () => !state.runtimeStarted || Boolean(getLiveContext(state, state.runtimeContext, relayGeneration));
      try {
        if (!relayStillLive()) return false;
        if (currentSessionTargetMatches(state, parsed.to)) {
          deliverLocal();
          return true;
        }
        const activeClient = await ensureConnected(state, "background");
        const target = await resolveSessionTarget(activeClient, parsed.to) ?? parsed.to;
        if (!relayStillLive()) return false;
        if (currentSessionTargetMatches(state, parsed.to, target, activeClient)) {
          deliverLocal();
          return true;
        }
        const result = await activeClient.send(target, { text: parsed.message });
        if (!result.delivered) throw new Error(result.reason ?? "Session may not exist or has disconnected.");
        return true;
      } catch (error) {
        if (relayStillLive()) recordSubagentDeliveryError(state, options.errorEntryType, parsed.to, parsed.message, error);
        return false;
      }
    })();
    if (key) {
      state.resultDeliveries.set(key, delivery);
      void delivery.then((delivered) => {
        if (!delivered) {
          if (state.resultDeliveries.get(key) === delivery) state.resultDeliveries.delete(key);
          return;
        }
        state.acknowledgedResults.push(key);
        while (state.acknowledgedResults.length > 1024) state.resultDeliveries.delete(state.acknowledgedResults.shift()!);
      });
    }
  }
  void delivery.then((delivered) => {
    if (options.acknowledge) emitResultDelivery(state, parsed.requestId, delivered);
  });
}
/** Relays subagent control and result events to their intercom target and returns a function that stops both relays. */
export function registerSubagentRelays(state: IntercomState): () => void {
  const { pi } = state;
  const unsubscribeSubagentControlIntercom = pi.events.on(SUBAGENT_CONTROL_INTERCOM_EVENT, (payload) => {
    // Event bus payloads are untyped; the subagent side emits its ControlEvent as `event`.
    if (isDiagnosticControlEvent((payload as { event?: ControlEvent } | undefined)?.event)) return;
    relaySubagentIntercomPayload(state, payload, {
      sender: "subagent-control",
      status: "needs_attention",
      errorEntryType: "intercom_control_error",
    });
  });
  const unsubscribeSubagentResultIntercom = pi.events.on(SUBAGENT_RESULT_INTERCOM_EVENT, (payload) => {
    relaySubagentIntercomPayload(state, payload, {
      sender: "subagent-result",
      status: "result",
      errorEntryType: "intercom_result_error",
      acknowledge: true,
    });
  });
  return () => {
    unsubscribeSubagentControlIntercom();
    unsubscribeSubagentResultIntercom();
  };
}
