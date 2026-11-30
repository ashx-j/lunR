import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isNativeSupervisorChannelActive } from "./broker/spawn.ts";
import { loadConfig, getAskTimeoutMs } from "./config.ts";
import { readChildOrchestratorMetadata, registerContactSupervisorTool } from "./contact-supervisor-tool.ts";
import { INTERCOM_SESSION_ID_ENV, type IntercomState } from "./intercom-state.ts";
import { registerIntercomTool } from "./intercom-tool.ts";
import { registerOverlayCommands } from "./overlay.ts";
import { ReplyTracker } from "./reply-tracker.ts";
import { registerSessionHooks } from "./session-hooks.ts";
import { registerSubagentRelays } from "./subagent-relay.ts";

// The connection, hooks, tools and overlay live in sibling files and take this factory's IntercomState.
export default function piIntercomExtension(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1" && process.env.PI_SUBAGENT_COMMUNICATION_ENABLED === "0") return;
  const state: IntercomState = {
    pi,
    client: null,
    config: loadConfig(),
    askTimeoutMs: getAskTimeoutMs(),
    runtimeContext: null,
    currentSessionId: null,
    currentModel: "unknown",
    sessionStartedAt: null,
    reconnectTimer: null,
    namePollTimer: null,
    lastPresenceName: null,
    previousIntercomSessionId: process.env[INTERCOM_SESSION_ID_ENV],
    reconnectPromise: null,
    reconnectPromiseGeneration: null,
    startupConnectTimer: null,
    reconnectAttempt: 0,
    shuttingDown: false,
    disposed: true,
    runtimeStarted: false,
    runtimeGeneration: 0,
    agentRunning: false,
    activeTools: new Map(),
    replyTracker: new ReplyTracker(),
    pendingIdleMessages: [],
    inboundFlushTimer: null,
    replyWaiter: null,
    resultDeliveries: new Map(),
    acknowledgedResults: [],
  };

  const unsubscribeSubagentRelays = registerSubagentRelays(state);
  registerSessionHooks(state, unsubscribeSubagentRelays);

  const childOrchestratorMetadata = readChildOrchestratorMetadata();
  const nativeSupervisorChannel = isNativeSupervisorChannelActive();
  if (childOrchestratorMetadata && !nativeSupervisorChannel) {
    registerContactSupervisorTool(state, childOrchestratorMetadata);
  }

  if (!nativeSupervisorChannel) registerIntercomTool(state);

  registerOverlayCommands(state);
}
