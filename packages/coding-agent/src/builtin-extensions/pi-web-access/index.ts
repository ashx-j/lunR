import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFetchContentTool, registerGetSearchContentTool } from "./content-tools.ts";
import { openCuratorBrowser } from "./curator-browser.ts";
import { registerSearchCommands } from "./search-commands.ts";
import { createWebSession, runSessionCleanups } from "./session-cleanup.ts";
import { createResultStore } from "./storage.ts";
import {
	DEFAULT_SHORTCUTS,
	loadConfigForExtensionInit,
	resolveWorkflow,
	saveConfig,
	type WebSearchWorkflow,
} from "./web-config.ts";
import { registerWebSearchTool } from "./web-search-tool.ts";
import { abortPendingFetches, closeCurator, startSession, updateWidget, type WebAccessState } from "./web-state.ts";

// The tools, commands and helpers live in sibling files and take this factory's WebAccessState.
export default function (pi: ExtensionAPI) {
	const store = createResultStore();
	const webSession = createWebSession();
	const initConfig = loadConfigForExtensionInit();
	const state: WebAccessState = {
		pi,
		...store,
		webSession,
		curateKey: initConfig.shortcuts?.curate || DEFAULT_SHORTCUTS.curate,
		activityKey: initConfig.shortcuts?.activity || DEFAULT_SHORTCUTS.activity,
		pendingFetches: new Map(),
		pendingCurates: new Map(),
		activeCurators: new Map(),
		glimpseWins: new Map(),
		sessionActive: false,
		widgetVisible: false,
		widgetUnsubscribe: null,
		sessionGeneration: 0,
		sessionAbort: new AbortController(),
		warmSummaryReview: null,
	};

	// lunr: expose curator workflow state to core (/settings "Extensions" submenu)
	// so the /settings toggle writes through the same web-search.json saveConfig
	// path as /curator — single source of truth, no forked state.
	(globalThis as Record<symbol, unknown>)[Symbol.for("@lunr/search-curator")] = {
		getWorkflow(): WebSearchWorkflow {
			return resolveWorkflow(loadConfigForExtensionInit().workflow, true);
		},
		setWorkflow(workflow: WebSearchWorkflow): void {
			saveConfig({ workflow });
		},
	};

	pi.registerShortcut(state.curateKey, {
		description: "Review search results",
		handler: async (ctx) => {
			const entries = [...state.pendingCurates.entries()];
			if (entries.length === 0) return;
			const [callId, pc] = entries[entries.length - 1];

			if (pc.phase === "searching") {
				pc.browserPromise = openCuratorBrowser(state, callId, pc, false, ctx);
				ctx.ui.notify("Opening curator — remaining searches will stream in", "info");
				return;
			}
		},
	});

	pi.registerShortcut(state.activityKey, {
		description: "Toggle web search activity",
		handler: async (ctx) => {
			state.widgetVisible = !state.widgetVisible;
			if (state.widgetVisible) {
				state.widgetUnsubscribe = state.webSession.activity.onUpdate(() => updateWidget(state, ctx));
				updateWidget(state, ctx);
			} else {
				state.widgetUnsubscribe?.();
				state.widgetUnsubscribe = null;
				ctx.ui.setWidget("web-activity", undefined);
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => startSession(state, ctx));
	pi.on("session_tree", async (_event, ctx) => startSession(state, ctx));

	pi.on("session_shutdown", async () => {
		state.sessionGeneration++;
		state.sessionAbort.abort();
		state.sessionActive = false;
		abortPendingFetches(state);
		closeCurator(state);
		const cleanup = runSessionCleanups(state.webSession);
		state.clearResults();
		// Unsubscribe before clear() to avoid callback with stale ctx
		state.widgetUnsubscribe?.();
		state.widgetUnsubscribe = null;
		state.webSession.activity.clear();
		state.widgetVisible = false;
		await cleanup;
	});

	if (initConfig.webSearch?.enabled !== false) registerWebSearchTool(state);
	registerFetchContentTool(state);
	registerGetSearchContentTool(state);
	registerSearchCommands(state);
}
