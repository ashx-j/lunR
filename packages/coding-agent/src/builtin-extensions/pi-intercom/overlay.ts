import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomClient } from "./broker/client.ts";
import { ensureConnected } from "./connection.ts";
import { getErrorMessage, shortSessionId } from "./format.ts";
import { getLiveContext, type IntercomState, notifyIfLive, syncPresenceIdentity } from "./intercom-state.ts";
import type { SessionInfo } from "./types.ts";
import { ComposeOverlay, type ComposeResult } from "./ui/compose.ts";
import { SessionListOverlay } from "./ui/session-list.ts";

function duplicateSessionNames(sessions: SessionInfo[]): Set<string> {
  return new Set(
    sessions
      .map(s => s.name?.toLowerCase())
      .filter((name): name is string => Boolean(name))
      .filter((name, index, names) => names.indexOf(name) !== index)
  );
}
function formatSessionLabel(session: SessionInfo, duplicates: Set<string>): string {
  if (!session.name) {
    return session.id;
  }
  return duplicates.has(session.name.toLowerCase())
    ? `${session.name} (${shortSessionId(session.id)})`
    : session.name;
}

async function openIntercomOverlay(state: IntercomState, ctx: ExtensionContext): Promise<void> {
  const overlayGeneration = state.runtimeGeneration;
  const liveContext = getLiveContext(state, ctx, overlayGeneration);
  if (!liveContext?.hasUI || (liveContext as ExtensionContext & { mode?: string }).mode !== "tui") return;

  let overlayClient: IntercomClient;
  try {
    overlayClient = await ensureConnected(state, "overlay");
  } catch (error) {
    notifyIfLive(state, ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
    return;
  }
  if (!getLiveContext(state, ctx, overlayGeneration)) return;

  syncPresenceIdentity(state, ctx.sessionManager.getSessionId());

  let currentSession: SessionInfo;
  let sessions: SessionInfo[];
  let duplicates: Set<string>;
  try {
    const mySessionId = overlayClient.sessionId;
    const allSessions = await overlayClient.listSessions();
    if (!getLiveContext(state, ctx, overlayGeneration)) return;
    const foundCurrentSession = allSessions.find(s => s.id === mySessionId);
    if (!foundCurrentSession) {
      notifyIfLive(state, ctx, "Current session is missing from intercom session list", "error", overlayGeneration);
      return;
    }
    currentSession = foundCurrentSession;
    duplicates = duplicateSessionNames(allSessions);
    sessions = allSessions.filter(s => s.id !== mySessionId);
  } catch (error) {
    notifyIfLive(state, ctx, `Failed to list sessions: ${getErrorMessage(error)}`, "error", overlayGeneration);
    return;
  }

  const selectedSession = await ctx.ui.custom<SessionInfo | undefined>(
    (_tui, theme, keybindings, done) => new SessionListOverlay(theme, keybindings, currentSession, sessions, done),
    { overlay: true, overlayOptions: { width: 88 } }
  ).catch(() => undefined);

  if (!selectedSession || !getLiveContext(state, ctx, overlayGeneration)) return;

  try {
    overlayClient = await ensureConnected(state, "overlay");
  } catch (error) {
    notifyIfLive(state, ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
    return;
  }
  if (!getLiveContext(state, ctx, overlayGeneration)) return;

  const targetLabel = formatSessionLabel(selectedSession, duplicates);

  const result = await ctx.ui.custom<ComposeResult>(
    (tui, theme, keybindings, done) => new ComposeOverlay(tui, theme, keybindings, selectedSession, targetLabel, overlayClient, done),
    { overlay: true, overlayOptions: { width: 72 } }
  ).catch(() => undefined);

  if (result?.sent && result.messageId && result.text && getLiveContext(state, ctx, overlayGeneration)) {
    state.pi.appendEntry("intercom_sent", {
      to: selectedSession.name || selectedSession.id,
      message: { text: result.text },
      messageId: result.messageId,
      timestamp: Date.now(),
    });
    notifyIfLive(state, ctx, `Message sent to ${targetLabel}`, "info", overlayGeneration);
  }
}

/** Registers `/intercom` and alt+m, which open the session list and compose overlays. */
export function registerOverlayCommands(state: IntercomState): void {
  const { pi } = state;
  pi.registerCommand("intercom", {
    description: "Open session intercom overlay",
    handler: async (_args, ctx) => openIntercomOverlay(state, ctx),
  });

  pi.registerShortcut("alt+m", {
    description: "Open session intercom",
    handler: async (ctx) => openIntercomOverlay(state, ctx),
  });
}
