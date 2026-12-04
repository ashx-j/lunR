import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Settings } from "./settings-manager.ts";

export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

/**
 * Global settings written to `~/.lunr/agent/settings.json` when it does not exist yet (a fresh install).
 * Seeded by `seedFreshInstallSettings` in migrations.ts; existing settings files are never touched.
 * `browserEnabled` is left out so the installer's browser choice still applies.
 */
export const FRESH_INSTALL_SETTINGS: Settings = {
	defaultProvider: "openai-codex",
	defaultModel: "gpt-6.1-terra",
	defaultThinkingLevel: "high",
	footerMcp: false,
	footerTokens: false,
	footerContext: true,
	footerTps: false,
	footerStatuses: false,
	footerPlan: true,
	footerPlanBar: false,
	defaultPermissionMode: "yolo",
	modelTiers: {
		enabled: true,
		light: "openai-codex/gpt-6-luna",
		lightThinking: "high",
		standard: "openai-codex/gpt-6.1-terra",
		standardThinking: "low",
		heavy: "openai-codex/gpt-6.2-sol",
		heavyThinking: "xhigh",
	},
	smoothStreaming: false,
	defaultProjectTrust: "always",
	modelInstructions: { enabled: true },
	steeringMode: "all",
	todosEnabled: true,
	footerGit: false,
	prWatchDurationMs: 20 * 60_000,
	followUpMode: "one-at-a-time",
	memoryEnabled: false,
	computerUse: false,
};
