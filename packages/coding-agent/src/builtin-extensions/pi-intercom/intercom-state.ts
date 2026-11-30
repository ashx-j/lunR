import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomClient } from "./broker/client.ts";
import type { IntercomConfig } from "./config.ts";
import type { ReplyTracker } from "./reply-tracker.ts";
import type { Message, SessionInfo } from "./types.ts";

const DEFAULT_UNNAMED_SESSION_ALIAS_PREFIX = "subagent-chat";
export const INTERCOM_SESSION_ID_ENV = "PI_INTERCOM_SESSION_ID";
const NAME_POLL_MS_ENV = "PI_INTERCOM_NAME_POLL_MS";

export interface InboundMessageEntry {
  from: SessionInfo;
  message: Message;
  replyCommand?: string;
  bodyText: string;
}

/** What one extension factory shares between its connection, hooks, tools and overlay. The default export in index.ts builds it. */
export interface IntercomState {
  pi: ExtensionAPI;
  config: IntercomConfig;
  askTimeoutMs: number;
  /** PI_INTERCOM_SESSION_ID before this session published its own, put back at shutdown. */
  previousIntercomSessionId: string | undefined;
  client: IntercomClient | null;
  runtimeContext: ExtensionContext | null;
  currentSessionId: string | null;
  currentModel: string;
  sessionStartedAt: number | null;
  reconnectTimer: NodeJS.Timeout | null;
  namePollTimer: NodeJS.Timeout | null;
  lastPresenceName: string | null;
  reconnectPromise: Promise<IntercomClient> | null;
  reconnectPromiseGeneration: number | null;
  startupConnectTimer: NodeJS.Timeout | null;
  reconnectAttempt: number;
  shuttingDown: boolean;
  disposed: boolean;
  runtimeStarted: boolean;
  runtimeGeneration: number;
  agentRunning: boolean;
  activeTools: Map<string, string>;
  replyTracker: ReplyTracker;
  pendingIdleMessages: InboundMessageEntry[];
  inboundFlushTimer: NodeJS.Timeout | null;
  replyWaiter: {
    from: string;
    replyTo: string;
    resolve: (message: Message) => void;
    reject: (error: Error) => void;
  } | null;
  /** Subagent result relays by `generation:requestId`, so a repeated request reuses the first delivery. */
  resultDeliveries: Map<string, Promise<boolean>>;
  acknowledgedResults: string[];
}

function resolveIntercomPresenceName(sessionName: string | undefined, sessionId: string): string {
  const trimmedName = sessionName?.trim();
  if (trimmedName) {
    return trimmedName;
  }
  const normalizedSessionId = sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
  return `${DEFAULT_UNNAMED_SESSION_ALIAS_PREFIX}-${normalizedSessionId.slice(0, 8)}`;
}
export function buildPresenceIdentity(pi: ExtensionAPI, sessionId: string): { name: string } {
  return {
    name: resolveIntercomPresenceName(pi.getSessionName(), sessionId),
  };
}
function getNamePollMs(): number {
  const configured = process.env[NAME_POLL_MS_ENV];
  if (configured !== undefined) {
    const value = Number(configured);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return 1000;
}
export function waitForReply(state: IntercomState, from: string, replyTo: string, signal?: AbortSignal, onCancel?: () => void): Promise<Message> {
  if (state.replyWaiter) {
    return Promise.reject(new Error("Already waiting for a reply"));
  }
  if (signal?.aborted) {
    return Promise.reject(new Error("Cancelled"));
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      onCancel?.();
      const timeoutDescription = state.askTimeoutMs % 60000 === 0 ? `${state.askTimeoutMs / 60000} minutes` : `${state.askTimeoutMs}ms`;
      rejectReplyWaiter(state, new Error(`No reply from "${from}" within ${timeoutDescription}`));
    }, state.askTimeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      if (state.replyWaiter?.replyTo === replyTo) {
        state.replyWaiter = null;
      }
    };
    const onAbort = () => {
      onCancel?.();
      cleanup();
      reject(new Error("Cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    state.replyWaiter = {
      from,
      replyTo,
      resolve: (message) => {
        cleanup();
        resolve(message);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    };
  });
}
export function rejectReplyWaiter(state: IntercomState, error: Error): void {
  state.replyWaiter?.reject(error);
}
export function clearReconnectTimer(state: IntercomState): void {
  if (!state.reconnectTimer) {
    return;
  }
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
}
export function clearStartupConnectTimer(state: IntercomState): void {
  if (!state.startupConnectTimer) {
    return;
  }
  clearTimeout(state.startupConnectTimer);
  state.startupConnectTimer = null;
}
export function clearNamePollTimer(state: IntercomState): void {
  if (!state.namePollTimer) {
    return;
  }
  clearInterval(state.namePollTimer);
  state.namePollTimer = null;
}
export function clearInboundFlushTimer(state: IntercomState): void {
  if (!state.inboundFlushTimer) {
    return;
  }
  clearTimeout(state.inboundFlushTimer);
  state.inboundFlushTimer = null;
}
export function getLiveContext(state: IntercomState, ctx: ExtensionContext | null = state.runtimeContext, generation = state.runtimeGeneration): ExtensionContext | null {
  if (state.disposed || state.shuttingDown || generation !== state.runtimeGeneration || !ctx) {
    return null;
  }
  try {
    if (state.currentSessionId && ctx.sessionManager.getSessionId() !== state.currentSessionId) {
      return null;
    }
    void ctx.hasUI;
    return ctx;
  } catch {
    // A context that throws while reading session/UI state is no longer usable.
    return null;
  }
}
export function notifyIfLive(state: IntercomState, ctx: ExtensionContext, message: string, level: "info" | "warning" | "error", generation = state.runtimeGeneration): void {
  const liveContext = getLiveContext(state, ctx, generation);
  if (!liveContext?.hasUI) {
    return;
  }
  try {
    liveContext.ui.notify(message, level);
  } catch {
    // The UI can disappear during session shutdown/reload while async overlay work is settling.
  }
}
export function getReconnectDelayMs(state: IntercomState): number {
  const backoffMs = [1000, 2000, 5000, 10000, 30000];
  return backoffMs[Math.min(state.reconnectAttempt, backoffMs.length - 1)]!;
}
export function currentStatus(state: IntercomState): string {
  const activeToolName = state.activeTools.values().next().value;
  const lifecycleStatus = activeToolName ? `tool:${activeToolName}` : state.agentRunning ? "thinking" : "idle";
  return state.config.status ? `${lifecycleStatus} · ${state.config.status}` : lifecycleStatus;
}
export function buildRegistration(state: IntercomState): Omit<SessionInfo, "id"> {
  const liveContext = getLiveContext(state);
  if (!liveContext || !state.currentSessionId || state.sessionStartedAt === null) {
    throw new Error("Intercom runtime not initialized");
  }

  const identity = buildPresenceIdentity(state.pi, state.currentSessionId);
  return {
    name: identity.name,
    cwd: liveContext.cwd,
    model: state.currentModel,
    pid: process.pid,
    startedAt: state.sessionStartedAt,
    lastActivity: Date.now(),
    status: currentStatus(state),
  };
}
export function syncPresenceIdentity(state: IntercomState, sessionId: string): void {
  if (!state.client || !getLiveContext(state)) {
    return;
  }
  const identity = buildPresenceIdentity(state.pi, sessionId);
  state.lastPresenceName = identity.name;
  state.client.updatePresence({ ...identity, status: currentStatus(state) });
}
export function startNamePoll(state: IntercomState): void {
  clearNamePollTimer(state);
  state.lastPresenceName = state.currentSessionId ? buildPresenceIdentity(state.pi, state.currentSessionId).name : null;
  state.namePollTimer = setInterval(() => {
    if (!state.currentSessionId || !getLiveContext(state)) {
      return;
    }
    const identity = buildPresenceIdentity(state.pi, state.currentSessionId);
    if (identity.name !== state.lastPresenceName) {
      syncPresenceIdentity(state, state.currentSessionId);
    }
  }, getNamePollMs());
  state.namePollTimer.unref?.();
}
export function publishIntercomSessionId(sessionId: string): void {
  process.env[INTERCOM_SESSION_ID_ENV] = sessionId;
}
export function restoreIntercomSessionId(state: IntercomState): void {
  if (state.previousIntercomSessionId === undefined) {
    delete process.env[INTERCOM_SESSION_ID_ENV];
    return;
  }
  process.env[INTERCOM_SESSION_ID_ENV] = state.previousIntercomSessionId;
}
export function syncPresenceStatus(state: IntercomState): void {
  if (!state.client || !state.currentSessionId || !getLiveContext(state)) {
    return;
  }
  state.client.updatePresence({ status: currentStatus(state) });
}
export function currentSessionTargetMatches(state: IntercomState, to: string, resolvedTo?: string | null, activeClient?: IntercomClient): boolean {
  const targets = new Set<string>();
  const addTarget = (target: string | undefined | null) => {
    const trimmed = target?.trim();
    if (trimmed) targets.add(trimmed.toLowerCase());
  };
  addTarget(state.currentSessionId);
  addTarget(activeClient?.sessionId);
  addTarget(state.pi.getSessionName());
  if (state.currentSessionId) addTarget(buildPresenceIdentity(state.pi, state.currentSessionId).name);
  return Boolean(resolvedTo && activeClient?.sessionId && resolvedTo === activeClient.sessionId)
    || targets.has(to.trim().toLowerCase());
}
