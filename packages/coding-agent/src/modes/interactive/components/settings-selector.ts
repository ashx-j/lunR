import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Transport } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	getCapabilities,
	getKeybindings,
	Input,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SettingItem,
	type SettingSection,
	SettingsList,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { getCustomizeBridge } from "../../../core/customize.ts";
import { formatHttpIdleTimeoutMs, HTTP_IDLE_TIMEOUT_CHOICES } from "../../../core/http-dispatcher.ts";
import { MEMORY_CHAR_CAP_DEFAULT, MEMORY_CHAR_CAP_MAX, MEMORY_CHAR_CAP_MIN } from "../../../core/memory-cap.ts";
import { PERMISSION_MODES, permissionModeLabel } from "../../../core/permissions.ts";
import { PR_WATCH_DEFAULT_DURATION_MS, validPrWatchDuration } from "../../../core/pr-watch/types.ts";
import type { SearchCuratorSetting } from "../../../core/search-curator.ts";
import {
	type AttentionNotification,
	type DefaultPermissionMode,
	type DefaultProjectTrust,
	type ModelInstructionsSettings,
	type ModelTierName,
	type ModelTiersSettings,
	type ReasoningDisplay,
	type RollbackCapture,
	type RollbackScope,
	SKILL_TAG_CHARACTERS,
	type SkillTagCharacter,
} from "../../../core/settings-manager.ts";
import {
	getSubagentSpinnerDefinition,
	SUBAGENT_SPINNER_LABELS,
	SUBAGENT_SPINNER_NAMES,
	type SubagentSpinnerName,
} from "../../../core/subagent-spinner.ts";
import {
	getSelectListTheme,
	getSettingsListTheme,
	parseAutoThemeSetting,
	type TerminalTheme,
	theme,
} from "../../../core/theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

const SETTINGS_SUBMENU_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

const THINKING_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Extra-high reasoning",
	max: "Maximum reasoning",
};

const DEFAULT_PROJECT_TRUST_LABELS: Record<DefaultProjectTrust, string> = {
	ask: "Ask",
	always: "Always trust",
	never: "Never trust",
};

/** Above the floor lunR raises a ceiling to (about 105k with its own tools), so each choice takes effect. */
const COMPACTION_CEILING_CHOICES = [150_000, 200_000, 300_000, 500_000];

/** Whole thousands read as "300k"; a hand-edited value shows exactly, so it saves back unchanged. */
function formatCompactionCeiling(tokens: number | undefined): string {
	if (!tokens) return "off";
	return tokens % 1000 === 0 ? `${tokens / 1000}k` : String(tokens);
}

function parseCompactionCeiling(value: string): number | undefined {
	if (value === "off") return undefined;
	return Math.round(Number.parseFloat(value) * (value.endsWith("k") ? 1000 : 1));
}

function compactionCeilingDescription(
	ceiling: number | undefined,
	floor: number | undefined,
	keptTokens: number | undefined,
): string {
	if (!ceiling || !floor || floor <= ceiling) return "Compact at this many tokens even when the model allows more";
	const raised = `Raised to ${Math.round(floor / 1000)}k`;
	return keptTokens
		? `${raised} for now: the last compaction kept ${Math.round(keptTokens / 1000)}k. Back to ${formatCompactionCeiling(ceiling)} after one that keeps less`
		: `${raised} here, twice the size of a compacted context`;
}

/** Keeps a hand-edited ceiling in the cycle so the row can show it. */
function compactionCeilingValues(current: number | undefined): string[] {
	const choices = new Set([...COMPACTION_CEILING_CHOICES, ...(current ? [current] : [])]);
	return ["off", ...[...choices].sort((a, b) => a - b).map(formatCompactionCeiling)];
}

const DEFAULT_PROJECT_TRUST_BY_LABEL = new Map(
	Object.entries(DEFAULT_PROJECT_TRUST_LABELS).map(([value, label]) => [label, value as DefaultProjectTrust]),
);

export interface SettingsConfig {
	autoCompact: boolean;
	/** Unset means no ceiling. */
	compactionCeilingTokens?: number;
	/** The lowest ceiling this session uses (`compactionCeilingFloor`); a lower setting is raised to it. */
	compactionCeilingFloorTokens?: number;
	/** Set when what the last compaction kept, not the estimate, sets the floor. */
	compactionCeilingKeptTokens?: number;
	showImages: boolean;
	imageWidthCells: number;
	autoResizeImages: boolean;
	blockImages: boolean;
	enableSkillCommands: boolean;
	skillTagCharacter: SkillTagCharacter;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	transport: Transport;
	httpIdleTimeoutMs: number;
	thinkingLevel: ThinkingLevel;
	availableThinkingLevels: ThinkingLevel[];
	currentTheme: string;
	terminalTheme: TerminalTheme;
	availableThemes: string[];
	hideThinkingBlock: boolean;
	thinkingCollapse: boolean;
	reasoningDisplay: ReasoningDisplay;
	prWatchDurationMs?: number;
	showCacheMissNotices: boolean;
	/** Display value; unset settings render as "short". */
	cacheRetention: "none" | "short" | "long";
	doubleEscapeAction: "fork" | "tree" | "none";
	treeFilterMode: "default" | "no-tools" | "user-only" | "labeled-only" | "all";
	showHardwareCursor: boolean;
	editorPaddingX: number;
	outputPad: 0 | 1;
	autocompleteMaxVisible: number;
	quietStartup: boolean;
	smoothStreaming: boolean;
	subagentSpinner: SubagentSpinnerName;
	sessionRetentionDays: number;
	defaultProjectTrust: DefaultProjectTrust;
	clearOnShrink: boolean;
	showTerminalProgress: boolean;
	attentionNotification: AttentionNotification;
	modelTiers: ModelTiersSettings;
	modelInstructions: Required<ModelInstructionsSettings>;
	globalInstructionsPath: string;
	modelInstructionsPath: string;
	confirmLargeSubagentLaunches: boolean;
	clientScopedModelsOnly: boolean;
	computerUse?: boolean;
	computerForeground?: boolean;
	subagentCommunicationEnabled: boolean;
	automaticSubagentDelegation: boolean;
	browserEnabled: boolean;
	memoryEnabled: boolean;
	memoryCharCap: number;
	todosEnabled: boolean;
	deferredToolsEnabled: boolean;
	/** undefined when pi-web-access is not loaded (curator bridge absent). */
	searchCurator: SearchCuratorSetting | undefined;
	// lunr: TUI customize settings
	footerMcp: boolean;
	footerLsp: boolean;
	footerContext: boolean;
	footerTokens: boolean;
	footerCacheHitRate: boolean;
	footerTps: boolean;
	footerStatuses: boolean;
	footerGit: boolean;
	footerPlan: boolean;
	footerPlanBar: boolean;
	planUsageWindow: "5h" | "weekly";
	// lunr: permission mode default
	defaultPermissionMode: DefaultPermissionMode;
	/** "provider/model", or undefined for the provider's own reviewer. */
	autoReviewModel: string | undefined;
	// lunr: rollback settings
	rollbackEnabled: boolean;
	rollbackTurns: number;
	rollbackCapture: RollbackCapture;
	rollbackScope: RollbackScope;
	// lunr: multi-subscription pools
	autoManageSubscriptions: boolean;
	subscriptionCount: number;
}

export interface SettingsCallbacks {
	onAutoCompactChange: (enabled: boolean) => void;
	onCompactionCeilingChange: (ceilingTokens: number | undefined) => void;
	onShowImagesChange: (enabled: boolean) => void;
	onImageWidthCellsChange: (width: number) => void;
	onAutoResizeImagesChange: (enabled: boolean) => void;
	onBlockImagesChange: (blocked: boolean) => void;
	onEnableSkillCommandsChange: (enabled: boolean) => void;
	onSkillTagCharacterChange: (character: SkillTagCharacter) => void;
	onSteeringModeChange: (mode: "all" | "one-at-a-time") => void;
	onFollowUpModeChange: (mode: "all" | "one-at-a-time") => void;
	onTransportChange: (transport: Transport) => void;
	onHttpIdleTimeoutMsChange: (timeoutMs: number) => void;
	onThinkingLevelChange: (level: ThinkingLevel) => void;
	onThemeChange: (theme: string) => void;
	onThemePreview?: (theme: string) => void;
	onHideThinkingBlockChange: (hidden: boolean) => void;
	onThinkingCollapseChange: (collapse: boolean) => void;
	onReasoningDisplayChange: (display: ReasoningDisplay) => void;
	onShowCacheMissNoticesChange: (shown: boolean) => void;
	onCacheRetentionChange: (retention: "none" | "short" | "long") => void;
	onDoubleEscapeActionChange: (action: "fork" | "tree" | "none") => void;
	onTreeFilterModeChange: (mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all") => void;
	onShowHardwareCursorChange: (enabled: boolean) => void;
	onEditorPaddingXChange: (padding: number) => void;
	onOutputPadChange: (padding: 0 | 1) => void;
	onAutocompleteMaxVisibleChange: (maxVisible: number) => void;
	onQuietStartupChange: (enabled: boolean) => void;
	onSmoothStreamingChange: (enabled: boolean) => void;
	onSubagentSpinnerChange: (spinner: SubagentSpinnerName) => void;
	onSessionRetentionDaysChange: (days: number) => void;
	onDefaultProjectTrustChange: (defaultProjectTrust: DefaultProjectTrust) => void;
	onClearOnShrinkChange: (enabled: boolean) => void;
	onShowTerminalProgressChange: (enabled: boolean) => void;
	onAttentionNotificationChange: (mode: AttentionNotification) => void;
	onModelTiersEnabledChange: (enabled: boolean) => void;
	onModelTierModelChange: (tier: ModelTierName, model: string) => void;
	onModelTierThinkingChange: (tier: ModelTierName, level: ThinkingLevel | undefined) => void;
	onModelInstructionsEnabledChange: (enabled: boolean) => void;
	onModelInstructionsModeChange: (mode: "both" | "model-only") => void;
	onConfirmLargeSubagentLaunchesChange: (enabled: boolean) => void;
	onClientScopedModelsOnlyChange: (enabled: boolean) => void;
	onSubagentCommunicationChange: (enabled: boolean) => void;
	onAutomaticSubagentDelegationChange: (enabled: boolean) => void;
	getTierThinkingLevels: (tier: ModelTierName) => ThinkingLevel[];
	onComputerUseChange?: (enabled: boolean) => void;
	onComputerForegroundChange?: (enabled: boolean) => void;
	onBrowserEnabledChange: (enabled: boolean) => void;
	onPrWatchDurationChange?: (durationMs: number) => void;
	onMemoryEnabledChange: (enabled: boolean) => void;
	onMemoryCharCapChange: (cap: number) => void;
	onTodosEnabledChange: (enabled: boolean) => void;
	onDeferredToolsEnabledChange: (enabled: boolean) => void;
	onSearchCuratorChange: (setting: SearchCuratorSetting) => void;
	// lunr: TUI customize callbacks
	onFooterMcpChange: (enabled: boolean) => void;
	onFooterLspChange: (enabled: boolean) => void;
	onFooterContextChange: (enabled: boolean) => void;
	onFooterTokensChange: (enabled: boolean) => void;
	onFooterCacheHitRateChange: (enabled: boolean) => void;
	onFooterTpsChange: (enabled: boolean) => void;
	onFooterStatusesChange: (enabled: boolean) => void;
	onFooterGitChange: (enabled: boolean) => void;
	onFooterPlanChange: (enabled: boolean) => void;
	onFooterPlanBarChange: (enabled: boolean) => void;
	onPlanUsageWindowChange: (window: "5h" | "weekly") => void;
	// lunr: permission mode default
	onDefaultPermissionModeChange: (mode: DefaultPermissionMode) => void;
	onAutoReviewModelChange: (ref: string | undefined) => void;
	/** Closes /settings and opens the model list for the auto review model. */
	onChooseAutoReviewModel: () => void;
	onGatewayAction?: (action: string) => void;
	// lunr: rollback callbacks
	onRollbackEnabledChange: (enabled: boolean) => void;
	onRollbackTurnsChange: (turns: number) => void;
	onRollbackCaptureChange: (mode: RollbackCapture) => void;
	onRollbackScopeChange: (scope: RollbackScope) => void;
	isRollbackSessionForceEnabled: () => boolean;
	// lunr: multi-subscription pool callbacks
	onAutoManageSubscriptionsChange: (enabled: boolean) => void;
	/** lunr: live pool accessors; when absent the Subscriptions row is hidden. */
	subscriptions?: SubscriptionCallbacks;
	requestRender: () => void;
	/** Open the model picker for a tier; done() receives the selected "provider/model" string, or no value on cancel. */
	createModelTierPicker: (
		tier: ModelTierName,
		currentModel: string | undefined,
		done: (selectedValue?: string) => void,
	) => Component;
	onCancel: () => void;
}

const MODEL_TIER_ROWS: { tier: ModelTierName; label: string; description: string }[] = [
	{
		tier: "light",
		label: "Light tier model",
		description: "Fast, low-cost model for simple subagent tasks",
	},
	{
		tier: "standard",
		label: "Standard tier model",
		description: "Balanced model for everyday coding tasks",
	},
	{
		tier: "heavy",
		label: "Heavy tier model",
		description: "Strong model for complex reasoning and debugging",
	},
];

/**
 * Submenu for the 3-tier subagent model routing (light/standard/heavy).
 * Row 1 toggles tier mode; rows 2-4 open a model picker per tier.
 */
class ModelTiersSubmenu extends Container {
	private settingsList: SettingsList;
	private state: {
		enabled: boolean;
		light?: string;
		standard?: string;
		heavy?: string;
		lightThinking?: ThinkingLevel;
		standardThinking?: ThinkingLevel;
		heavyThinking?: ThinkingLevel;
	};

	constructor(
		currentValue: string | undefined,
		modelTiers: ModelTiersSettings,
		callbacks: SettingsCallbacks,
		done: (selectedValue?: string) => void,
	) {
		super();

		this.state = {
			enabled: currentValue === "on" || (currentValue === undefined && (modelTiers.enabled ?? false)),
			light: modelTiers.light,
			standard: modelTiers.standard,
			heavy: modelTiers.heavy,
			lightThinking: modelTiers.lightThinking,
			standardThinking: modelTiers.standardThinking,
			heavyThinking: modelTiers.heavyThinking,
		};

		const thinkingKey = (tier: ModelTierName): "lightThinking" | "standardThinking" | "heavyThinking" =>
			tier === "light" ? "lightThinking" : tier === "standard" ? "standardThinking" : "heavyThinking";

		const items: SettingItem[] = [
			{
				id: "enabled",
				label: "Enable model tiers",
				description: "Route subagent work by model tier",
				currentValue: this.state.enabled ? "on" : "off",
				values: ["on", "off"],
			},
			...MODEL_TIER_ROWS.flatMap((row): SettingItem[] => {
				const tier = row.tier;
				const tKey = thinkingKey(tier);
				return [
					{
						id: tier,
						label: row.label,
						description: row.description,
						currentValue: this.state[tier] ?? "not set",
						disabled: () => !this.state.enabled,
						submenu: (_currentValue, done) => callbacks.createModelTierPicker(tier, this.state[tier], done),
					},
					{
						id: `${tier}-thinking`,
						label: `${row.label.replace(" model", "")} thinking`,
						description: "Reasoning level for this tier",
						currentValue: this.state[tKey] ?? "inherit",
						disabled: () => !this.state.enabled,
						submenu: (_currentValue, done) =>
							new SelectSubmenu(
								`${row.label} thinking`,
								"Inherit uses the parent session's reasoning level",
								[
									{
										value: "inherit",
										label: "inherit",
										description: "Use the parent session's reasoning level",
									},
									...callbacks.getTierThinkingLevels(tier).map((level) => ({
										value: level,
										label: level,
										description: THINKING_DESCRIPTIONS[level],
									})),
								],
								this.state[tKey] ?? "inherit",
								(value) => {
									callbacks.onModelTierThinkingChange(
										tier,
										value === "inherit" ? undefined : (value as ThinkingLevel),
									);
									done(value);
								},
								() => done(),
							),
					},
				];
			}),
		];

		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id, newValue) => {
				if (id === "enabled") {
					this.state.enabled = newValue === "on";
					callbacks.onModelTiersEnabledChange(this.state.enabled);
					return;
				}
				if (id.endsWith("-thinking")) {
					const tier = id.slice(0, -"-thinking".length) as ModelTierName;
					const tKey = thinkingKey(tier);
					this.state[tKey] = newValue === "inherit" ? undefined : (newValue as ThinkingLevel);
					return;
				}
				const tier = id as ModelTierName;
				this.state[tier] = newValue;
				callbacks.onModelTierModelChange(tier, newValue);
			},
			() => done(this.state.enabled ? "on" : "off"),
		);

		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

class ModelInstructionsSubmenu extends Container {
	private settingsList: SettingsList;

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks, done: (selectedValue?: string) => void) {
		super();
		const state = { ...config.modelInstructions };
		const items: SettingItem[] = [
			{
				id: "enabled",
				label: "Model instructions",
				description: "Load instructions for the selected model",
				currentValue: state.enabled ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "mode",
				label: "Instruction mode",
				description: "Load global and model instructions, or model only",
				currentValue: state.mode,
				values: ["both", "model-only"],
				disabled: () => !state.enabled,
			},
		];
		this.addChild(new Text(theme.bold(theme.fg("accent", "Model Instructions")), 0, 0));
		this.addChild(new Spacer(1));
		this.settingsList = new SettingsList(
			items,
			items.length,
			getSettingsListTheme(),
			(id, value) => {
				if (id === "enabled") {
					state.enabled = value === "on";
					callbacks.onModelInstructionsEnabledChange(state.enabled);
				} else if (id === "mode") {
					state.mode = value === "model-only" ? "model-only" : "both";
					callbacks.onModelInstructionsModeChange(state.mode);
				}
			},
			() => done(state.enabled ? "on" : "off"),
		);
		this.addChild(this.settingsList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("muted", `Global: ${config.globalInstructionsPath}`), 0, 0));
		this.addChild(new Text(theme.fg("muted", `Current model: ${config.modelInstructionsPath}`), 0, 0));
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

/** Finite presets or custom minutes for new PR watches. */
export class PrWatchDurationSubmenu extends Container {
	private control: SelectList | Input;
	constructor(current: number, done: (selectedValue?: string) => void) {
		super();
		const title = new Text(theme.bold(theme.fg("accent", "PR watch duration")), 0, 0);
		this.addChild(title);
		this.addChild(
			new Text("New watches use this finite window. A new head commit resets the watch's original window.", 0, 1),
		);
		const items = [5, 10, 20, 30, 60].map((minutes) => ({
			value: String(minutes * 60_000),
			label: minutes === 60 ? "1 hour" : `${minutes} minutes`,
		}));
		const select = new SelectList([...items, { value: "custom", label: "Custom minutes" }], 6, getSelectListTheme());
		const selectedIndex = items.findIndex((item) => Number(item.value) === current);
		select.setSelectedIndex(selectedIndex < 0 ? items.length : selectedIndex);
		select.onCancel = () => done();
		select.onSelect = (item) => {
			if (item.value !== "custom") {
				done(item.value);
				return;
			}
			this.removeChild(select);
			const input = new Input();
			input.setValue(String(current / 60_000));
			const error = new Text("Enter a positive, finite number of minutes.", 0, 0);
			input.onSubmit = (value) => {
				const duration = Number(value.trim()) * 60_000;
				if (!value.trim() || !validPrWatchDuration(duration)) {
					error.setText(theme.fg("error", "Enter positive, finite minutes within the supported date range."));
					return;
				}
				done(String(duration));
			};
			input.onEscape = () => done();
			this.control = input;
			this.addChild(input);
			this.addChild(error);
		};
		this.control = select;
		this.addChild(select);
	}
	handleInput(data: string): void {
		this.control.handleInput(data);
	}
}

/** Numeric memory cap. Enter validates and saves; Escape cancels. */
class MemoryCharCapSubmenu extends Container {
	private input: Input;
	private errorText: Text;

	constructor(currentValue: string, done: (selectedValue?: string) => void) {
		super();

		this.addChild(new Text(theme.bold(theme.fg("accent", "Memory Character Cap")), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				theme.fg(
					"muted",
					`Maximum agent memory size (${MEMORY_CHAR_CAP_MIN} to ${MEMORY_CHAR_CAP_MAX} characters, default ${MEMORY_CHAR_CAP_DEFAULT})`,
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));

		this.input = new Input();
		this.input.setValue(currentValue);
		this.input.onSubmit = (value) => {
			const n = Number(value.trim());
			if (!Number.isInteger(n) || n < MEMORY_CHAR_CAP_MIN || n > MEMORY_CHAR_CAP_MAX) {
				this.errorText.setText(
					theme.fg("error", `  Enter an integer between ${MEMORY_CHAR_CAP_MIN} and ${MEMORY_CHAR_CAP_MAX}.`),
				);
				return;
			}
			done(String(n));
		};
		this.input.onEscape = () => done();
		this.addChild(this.input);

		this.errorText = new Text("", 0, 0);
		this.addChild(this.errorText);
		this.addChild(new Text(theme.fg("dim", "  Enter to save · Esc to cancel"), 0, 0));
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}
}

const SEARCH_CURATOR_VALUES: SearchCuratorSetting[] = ["off", "on", "auto-summary"];

function subagentSpinnerItems(): SelectItem[] {
	return SUBAGENT_SPINNER_NAMES.map((name) => ({
		value: name,
		label: SUBAGENT_SPINNER_LABELS[name],
		description: getSubagentSpinnerDefinition(name).frames.slice(0, 4).join(" "),
	}));
}

class SubagentSpinnerSubmenu extends Container {
	private readonly preview: Text;
	private readonly selectList: SelectList;
	private selected: SubagentSpinnerName;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(current: SubagentSpinnerName, callbacks: SettingsCallbacks, done: (selectedValue?: string) => void) {
		super();
		this.selected = current;
		this.addChild(new Text(theme.bold(theme.fg("accent", "Subagent spinner")), 0, 0));
		this.addChild(new Spacer(1));
		this.preview = new Text("", 0, 0);
		this.addChild(this.preview);
		this.addChild(new Spacer(1));
		const options = subagentSpinnerItems();
		this.selectList = new SelectList(
			options,
			options.length,
			getSelectListTheme(),
			SETTINGS_SUBMENU_SELECT_LIST_LAYOUT,
		);
		this.selectList.setSelectedIndex(Math.max(0, SUBAGENT_SPINNER_NAMES.indexOf(current)));
		this.selectList.onSelectionChange = (item) => {
			this.selected = item.value as SubagentSpinnerName;
			this.updatePreview();
			callbacks.requestRender();
		};
		this.selectList.onSelect = (item) => {
			this.dispose();
			const selected = item.value as SubagentSpinnerName;
			callbacks.onSubagentSpinnerChange(selected);
			done(SUBAGENT_SPINNER_LABELS[selected]);
		};
		this.selectList.onCancel = () => {
			this.dispose();
			done();
		};
		this.addChild(this.selectList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  Enter to select · Esc to go back"), 0, 0));
		this.updatePreview();
		this.timer = setInterval(() => {
			this.updatePreview();
			callbacks.requestRender();
		}, 80);
		this.timer.unref?.();
	}

	private updatePreview(): void {
		const definition = getSubagentSpinnerDefinition(this.selected);
		const frame = definition.frames[Math.floor(Date.now() / definition.interval) % definition.frames.length]!;
		this.preview.setText(`${theme.fg("muted", "Preview")}  ${theme.fg("accent", frame)}`);
	}

	dispose(): void {
		if (!this.timer) return;
		clearInterval(this.timer);
		this.timer = undefined;
	}

	handleInput(data: string): void {
		this.selectList.handleInput(data);
	}
}

// lunr: Customize submenu — toggles for the lunR TUI customize settings.
class CustomizeSubmenu extends Container {
	private settingsList: SettingsList;

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks, done: (selectedValue?: string) => void) {
		super();

		// Read live values from the customize bridge so re-entering the submenu within
		// one /settings session reflects toggles made earlier in that session.
		const bridge = getCustomizeBridge();
		const currentSpinner = bridge?.getSubagentSpinner() ?? config.subagentSpinner;
		const items: SettingItem[] = [
			{
				id: "subagent-spinner",
				label: "Subagent spinner",
				description: "Running child indicator",
				currentValue: SUBAGENT_SPINNER_LABELS[currentSpinner],
				submenu: (_currentValue, submenuDone) =>
					new SubagentSpinnerSubmenu(bridge?.getSubagentSpinner() ?? currentSpinner, callbacks, submenuDone),
			},
			{
				id: "footer-mcp",
				label: "MCP status",
				description: "MCP server status",
				currentValue: (bridge?.getFooterMcp() ?? true) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-lsp",
				label: "LSP status",
				description: "Language server status",
				currentValue: (bridge?.getFooterLsp() ?? false) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-context",
				label: "Context meter",
				description: "Context usage",
				currentValue: (bridge?.getFooterContext() ?? true) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-tokens",
				label: "Token counter",
				description: "Input and output token counts",
				currentValue: (bridge?.getFooterTokens() ?? false) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-cache-hit-rate",
				label: "Cache hit rate",
				description: "Latest prompt cache hit rate",
				currentValue: (bridge?.getFooterCacheHitRate() ?? true) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-tps",
				label: "TPS counter",
				description: "Token generation speed",
				currentValue: (bridge?.getFooterTps() ?? false) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-statuses",
				label: "Feature statuses",
				description: "Shows /plan and /goal while they are active",
				currentValue: (bridge?.getFooterStatuses() ?? true) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-git",
				label: "Git branch",
				description: "Git branch and line changes",
				currentValue: (bridge?.getFooterGit() ?? false) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-plan",
				label: "Plan usage",
				description: "Subscription usage percentage",
				currentValue: (bridge?.getFooterPlan() ?? true) ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "footer-plan-bar",
				label: "Plan bar",
				description: "Bar beside the subscription usage percentage",
				currentValue: (bridge?.getFooterPlanBar() ?? false) ? "on" : "off",
				values: ["on", "off"],
			},
		];

		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id, newValue) => {
				switch (id) {
					case "footer-mcp":
						callbacks.onFooterMcpChange(newValue === "on");
						break;
					case "footer-lsp":
						callbacks.onFooterLspChange(newValue === "on");
						break;
					case "footer-context":
						callbacks.onFooterContextChange(newValue === "on");
						break;
					case "footer-tokens":
						callbacks.onFooterTokensChange(newValue === "on");
						break;
					case "footer-cache-hit-rate":
						callbacks.onFooterCacheHitRateChange(newValue === "on");
						break;
					case "footer-tps":
						callbacks.onFooterTpsChange(newValue === "on");
						break;
					case "footer-statuses":
						callbacks.onFooterStatusesChange(newValue === "on");
						break;
					case "footer-git":
						callbacks.onFooterGitChange(newValue === "on");
						break;
					case "footer-plan":
						callbacks.onFooterPlanChange(newValue === "on");
						break;
					case "footer-plan-bar":
						callbacks.onFooterPlanBarChange(newValue === "on");
						break;
				}
			},
			() => done(),
		);

		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

// lunr: Advanced submenu — rarely changed connection, prompt cache and terminal layout rows.
// The settings selector owns the rows and their change handler.
class AdvancedSubmenu extends Container {
	private settingsList: SettingsList;

	constructor(items: SettingItem[], onChange: (id: string, newValue: string) => void, done: () => void) {
		super();
		this.settingsList = new SettingsList(items, Math.min(items.length, 10), getSettingsListTheme(), onChange, done);
		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

// lunr: Rollback submenu — enable, turns, capture mode, scope.
class RollbackSubmenu extends Container {
	private settingsList: SettingsList;
	private enabled: boolean;

	constructor(
		currentValue: string | undefined,
		config: SettingsConfig,
		callbacks: SettingsCallbacks,
		sessionForceEnabled: boolean,
		done: (selectedValue?: string) => void,
	) {
		super();

		this.enabled = currentValue === "on" || (currentValue === undefined && config.rollbackEnabled);

		const items: SettingItem[] = [
			{
				id: "rollback-enabled",
				label: "Rollback enabled",
				description: `Save file snapshots for /rollback${sessionForceEnabled ? ". Always on in Auto mode" : ""}`,
				currentValue: this.enabled ? "on" : "off",
				values: ["on", "off"],
				disabled: () => sessionForceEnabled,
			},
			{
				id: "rollback-turns",
				label: "Rollback turns",
				description: "Number of turns kept for rollback",
				currentValue: String(config.rollbackTurns),
				disabled: () => !this.enabled,
				submenu: (currentValue, submenuDone) => new RollbackTurnsSubmenu(currentValue, submenuDone),
			},
			{
				id: "rollback-capture",
				label: "Capture mode",
				description: "How rollback snapshots are stored",
				currentValue: config.rollbackCapture,
				disabled: () => !this.enabled,
				submenu: (currentValue, submenuDone) =>
					new SelectSubmenu(
						"Rollback Capture Mode",
						"Snapshot storage method",
						[
							{
								value: "copies",
								label: "copies",
								description: "File copies for tool edits and created files",
							},
							{
								value: "hybrid",
								label: "hybrid",
								description: "Track files created outside tools with tree scope",
							},
						],
						currentValue,
						(value) => {
							callbacks.onRollbackCaptureChange(value as RollbackCapture);
							submenuDone(value);
						},
						() => submenuDone(),
					),
			},
			{
				id: "rollback-scope",
				label: "Rollback scope",
				description: "Which file changes rollback tracks",
				currentValue: config.rollbackScope,
				disabled: () => !this.enabled,
				submenu: (currentValue, submenuDone) =>
					new SelectSubmenu(
						"Rollback Scope",
						"File changes included in snapshots",
						[
							{ value: "tools", label: "tools", description: "Changes made by edit and write tools" },
							{
								value: "tree",
								label: "tree",
								description: "Tool and shell changes across the repository",
							},
						],
						currentValue,
						(value) => {
							callbacks.onRollbackScopeChange(value as RollbackScope);
							submenuDone(value);
						},
						() => submenuDone(),
					),
			},
		];

		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id, newValue) => {
				switch (id) {
					case "rollback-enabled":
						this.enabled = newValue === "on";
						callbacks.onRollbackEnabledChange(this.enabled);
						break;
				}
			},
			() => done(this.enabled ? "on" : "off"),
		);
		this.addChild(new Text(theme.bold(theme.fg("accent", "Rollback")), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.settingsList);
		this.addChild(new Text(theme.fg("dim", "  Esc to go back"), 0, 0));
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

class RollbackTurnsSubmenu extends Container {
	private input: Input;
	private errorText: Text;

	constructor(currentValue: string, done: (selectedValue?: string) => void) {
		super();
		this.addChild(new Text(theme.bold(theme.fg("accent", "Rollback Turns")), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("muted", "Number of turns kept for rollback (1 to 20, default 2)"), 0, 0));
		this.addChild(new Spacer(1));
		this.input = new Input();
		this.input.setValue(currentValue);
		this.input.onSubmit = (value) => {
			const n = Number(value.trim());
			if (!Number.isInteger(n) || n < 1 || n > 20) {
				this.errorText.setText(theme.fg("error", "  Enter an integer between 1 and 20."));
				return;
			}
			done(String(n));
		};
		this.input.onEscape = () => done();
		this.addChild(this.input);
		this.errorText = new Text("", 0, 0);
		this.addChild(this.errorText);
		this.addChild(new Text(theme.fg("dim", "  Enter to save · Esc to cancel"), 0, 0));
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}
}

// lunr: one subscription pool entry, passed as plain data so render paths stay synchronous.
export interface SubscriptionRowInfo {
	providerId: string;
	providerName: string;
	id: string;
	name: string;
	active: boolean;
	exhaustedUntil?: number;
}

// lunr: live accessors for the subscription pool, wired by interactive-mode.
export interface SubscriptionCallbacks {
	list: () => Promise<SubscriptionRowInfo[]>;
	setActive: (providerId: string, id: string) => Promise<void>;
	rename: (providerId: string, id: string, name: string) => Promise<void>;
	clearExhaustion: (providerId: string, id: string) => Promise<void>;
	remove: (providerId: string, id: string) => Promise<void>;
	autoManage: () => boolean;
	requestRender: () => void;
}

// lunr: format an exhaustion timestamp — local HH:mm when it ends today, else a short date.
export function formatSubscriptionExhaustedUntil(exhaustedUntil: number, now: number = Date.now()): string {
	const date = new Date(exhaustedUntil);
	if (date.toDateString() === new Date(now).toDateString()) {
		return date.toTimeString().slice(0, 5);
	}
	return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// lunr: free-text rename prompt for a subscription key (same Input pattern as MemoryCharCapSubmenu).
class SubscriptionRenameSubmenu extends Container {
	private input: Input;
	private errorText: Text;

	constructor(currentName: string, done: (selectedValue?: string) => void) {
		super();
		this.addChild(new Text(theme.bold(theme.fg("accent", "Rename API key")), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("muted", "Display name for this API key."), 0, 0));
		this.addChild(new Spacer(1));
		this.input = new Input();
		this.input.setValue(currentName);
		this.input.onSubmit = (value) => {
			const name = value.trim();
			if (!name) {
				this.errorText.setText(theme.fg("error", "  Enter a non-empty name."));
				return;
			}
			done(name);
		};
		this.input.onEscape = () => done();
		this.addChild(this.input);
		this.errorText = new Text("", 0, 0);
		this.addChild(this.errorText);
		this.addChild(new Text(theme.fg("dim", "  Enter to save · Esc to cancel"), 0, 0));
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}
}

// lunr: per-subscription actions — set active, rename, clear exhaustion, remove.
// onChanged asks the parent SubscriptionsSubmenu to reload its rows from the live manager.
class SubscriptionActionSubmenu extends Container {
	private settingsList: SettingsList;

	constructor(
		row: SubscriptionRowInfo,
		subs: SubscriptionCallbacks,
		done: (selectedValue?: string) => void,
		onChanged: () => void,
	) {
		super();

		const items: SettingItem[] = [
			{
				id: "set-active",
				label: "Set active",
				description: subs.autoManage()
					? "Turn off automatic key rotation to switch keys"
					: "Use this key for new requests",
				currentValue: row.active ? "already active" : "activate",
				values: ["activate"],
				disabled: () => subs.autoManage() || row.active,
			},
			{
				id: "rename",
				label: "Rename",
				description: "Change the key's display name",
				currentValue: row.name,
				submenu: (currentValue, renameDone) =>
					new SubscriptionRenameSubmenu(currentValue, (name) => {
						if (name === undefined) {
							renameDone();
							return;
						}
						void subs.rename(row.providerId, row.id, name).then(() => {
							renameDone(name);
							done();
							onChanged();
						});
					}),
			},
			{
				id: "clear-exhaustion",
				label: "Clear exhausted flag",
				description:
					row.exhaustedUntil !== undefined
						? `Marked exhausted until ${formatSubscriptionExhaustedUntil(row.exhaustedUntil)}.`
						: "Unavailable until the key is marked exhausted",
				currentValue: "clear",
				values: ["clear"],
				disabled: () => row.exhaustedUntil === undefined,
			},
			{
				id: "remove",
				label: "Remove",
				description: "Delete this stored key",
				currentValue: "remove…",
				submenu: (_currentValue, confirmDone) =>
					new SelectSubmenu(
						"Remove API key",
						`Delete "${row.name}" from ${row.providerName}? The last key also logs out the provider.`,
						[
							{ value: "cancel", label: "Cancel" },
							{ value: "remove", label: "Remove key" },
						],
						"cancel",
						(value) => {
							if (value !== "remove") {
								confirmDone();
								return;
							}
							void subs.remove(row.providerId, row.id).then(() => {
								confirmDone();
								done();
								onChanged();
							});
						},
						() => confirmDone(),
					),
			},
		];

		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id) => {
				if (id === "set-active") {
					void subs.setActive(row.providerId, row.id).then(() => {
						done();
						onChanged();
					});
				} else if (id === "clear-exhaustion") {
					void subs.clearExhaustion(row.providerId, row.id).then(() => {
						done();
						onChanged();
					});
				}
			},
			() => done(),
		);

		this.addChild(new Text(theme.bold(theme.fg("accent", `${row.providerName} — ${row.name}`)), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

// lunr: Subscriptions submenu — one row per pooled API key across all providers.
// Rows reload from the live manager on open and after every mutation.
class SubscriptionsSubmenu extends Container {
	private readonly subs: SubscriptionCallbacks;
	private readonly done: (selectedValue?: string) => void;
	private contentContainer: Container;
	private settingsList: SettingsList | undefined;
	private closed = false;

	constructor(subs: SubscriptionCallbacks, done: (selectedValue?: string) => void) {
		super();
		this.subs = subs;
		this.done = done;
		this.addChild(new Text(theme.bold(theme.fg("accent", "API keys")), 0, 0));
		this.addChild(new Spacer(1));
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);
		this.contentContainer.addChild(new Text(theme.fg("muted", "  Loading…"), 0, 0));
		void this.reload();
	}

	private async reload(): Promise<void> {
		let rows: SubscriptionRowInfo[] = [];
		try {
			rows = await this.subs.list();
		} catch {
			rows = [];
		}
		if (this.closed) return;

		this.contentContainer.clear();
		this.settingsList = undefined;

		if (rows.length === 0) {
			this.contentContainer.addChild(new Text(theme.fg("muted", "  No saved API keys."), 0, 0));
			this.contentContainer.addChild(new Text(theme.fg("dim", "  Esc to go back"), 0, 0));
			this.subs.requestRender();
			return;
		}

		const items: SettingItem[] = rows.map((row) => ({
			id: `${row.providerId}/${row.id}`,
			label: `${row.providerName} — ${row.name}`,
			description:
				`${row.providerId} API key` +
				(row.exhaustedUntil !== undefined
					? ` · exhausted until ${formatSubscriptionExhaustedUntil(row.exhaustedUntil)}`
					: ""),
			currentValue: row.active ? "active" : row.exhaustedUntil !== undefined ? "exhausted" : "",
			submenu: (_currentValue, subDone) =>
				new SubscriptionActionSubmenu(row, this.subs, subDone, () => void this.reload()),
		}));

		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			() => {},
			// Closing reports the current count so the parent row label stays fresh.
			() => this.done(`${rows.length} key${rows.length === 1 ? "" : "s"}`),
		);
		this.contentContainer.addChild(this.settingsList);
		this.subs.requestRender();
	}

	handleInput(data: string): void {
		if (this.settingsList) {
			this.settingsList.handleInput(data);
			return;
		}
		// Loading/empty state: only Esc goes back.
		if (getKeybindings().matches(data, "tui.select.cancel")) {
			this.closed = true;
			this.done();
		}
	}
}

class SelectSubmenu extends Container {
	private selectList: SelectList;

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		onSelect: (value: string) => void,
		onCancel: () => void,
		onSelectionChange?: (value: string) => void,
	) {
		super();

		// Title
		this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));

		// Description
		if (description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("muted", description), 0, 0));
		}

		// Spacer
		this.addChild(new Spacer(1));

		// Select list
		this.selectList = new SelectList(
			options,
			Math.min(options.length, 10),
			getSelectListTheme(),
			SETTINGS_SUBMENU_SELECT_LIST_LAYOUT,
		);

		// Pre-select current value
		const currentIndex = options.findIndex((o) => o.value === currentValue);
		if (currentIndex !== -1) {
			this.selectList.setSelectedIndex(currentIndex);
		}

		this.selectList.onSelect = (item) => {
			onSelect(item.value);
		};

		this.selectList.onCancel = onCancel;

		if (onSelectionChange) {
			this.selectList.onSelectionChange = (item) => {
				onSelectionChange(item.value);
			};
		}

		this.addChild(this.selectList);

		// Hint
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  Enter to select · Esc to go back"), 0, 0));
	}

	handleInput(data: string): void {
		this.selectList.handleInput(data);
	}
}

function themeItems(availableThemes: string[]): SelectItem[] {
	return availableThemes.map((name) => ({ value: name, label: name }));
}

const AUTOMATIC_THEME_VALUE = "/";

function singleModeThemeItems(availableThemes: string[]): SelectItem[] {
	return [
		{
			value: AUTOMATIC_THEME_VALUE,
			label: "Automatic",
			description: "Follow the terminal's light or dark appearance",
		},
		...themeItems(availableThemes),
	];
}

function preferredTheme(availableThemes: string[], preferred: string | undefined, fallback: string): string {
	if (preferred && availableThemes.includes(preferred)) return preferred;
	if (availableThemes.includes(fallback)) return fallback;
	return availableThemes[0] ?? fallback;
}

function defaultAutomaticThemes(
	currentThemeSetting: string,
	availableThemes: string[],
): { lightTheme: string; darkTheme: string } {
	const autoTheme = parseAutoThemeSetting(currentThemeSetting);
	if (autoTheme) return autoTheme;

	const currentFixedTheme = currentThemeSetting.includes("/") ? undefined : currentThemeSetting;
	const themeName = preferredTheme(availableThemes, currentFixedTheme, "moon");
	return { lightTheme: themeName, darkTheme: themeName };
}

class ThemeSubmenu extends Container {
	private inputComponent: Component | undefined;
	private readonly callbacks: SettingsCallbacks;
	private readonly availableThemes: string[];
	private readonly terminalTheme: TerminalTheme;
	private readonly onDone: (selectedValue?: string) => void;
	private readonly originalThemeSetting: string;
	private mode: "single" | "automatic";
	private singleTheme: string;
	private lightTheme: string;
	private darkTheme: string;

	constructor(
		currentThemeSetting: string,
		terminalTheme: TerminalTheme,
		availableThemes: string[],
		callbacks: SettingsCallbacks,
		onDone: (selectedValue?: string) => void,
	) {
		super();
		this.callbacks = callbacks;
		this.availableThemes = availableThemes;
		this.terminalTheme = terminalTheme;
		this.onDone = onDone;
		this.originalThemeSetting = currentThemeSetting;
		const autoTheme = parseAutoThemeSetting(currentThemeSetting);
		const automaticThemes = defaultAutomaticThemes(currentThemeSetting, availableThemes);
		const fixedTheme = autoTheme || currentThemeSetting.includes("/") ? undefined : currentThemeSetting;
		this.mode = autoTheme ? "automatic" : "single";
		this.lightTheme = automaticThemes.lightTheme;
		this.darkTheme = automaticThemes.darkTheme;
		this.singleTheme = preferredTheme(
			availableThemes,
			fixedTheme ?? (autoTheme ? this.getActiveAutomaticTheme() : undefined),
			"moon",
		);

		if (this.mode === "automatic") {
			this.showAutomaticMenu();
		} else {
			this.showSingleMenu();
		}
	}

	handleInput(data: string): void {
		this.inputComponent?.handleInput?.(data);
	}

	private setContent(renderComponent: Component, inputComponent: Component = renderComponent): void {
		this.clear();
		this.addChild(renderComponent);
		this.inputComponent = inputComponent;
	}

	private showSingleMenu(): void {
		this.mode = "single";
		const menu = new SelectSubmenu(
			"Theme",
			"Choose a theme or follow terminal appearance",
			singleModeThemeItems(this.availableThemes),
			this.singleTheme,
			(value) => {
				if (value === AUTOMATIC_THEME_VALUE) {
					this.mode = "automatic";
					this.callbacks.onThemePreview?.(this.getThemeSetting());
					this.showAutomaticMenu();
					return;
				}

				this.singleTheme = value;
				this.apply(value);
			},
			() => this.cancel(),
			(value) => {
				this.callbacks.onThemePreview?.(value === AUTOMATIC_THEME_VALUE ? this.getAutomaticThemeSetting() : value);
			},
		);
		this.setContent(menu);
	}

	private showAutomaticMenu(): void {
		this.mode = "automatic";
		const content = new Container();
		content.addChild(new Text(theme.bold(theme.fg("accent", "Automatic Theme")), 0, 0));
		content.addChild(new Spacer(1));
		content.addChild(new Text(theme.fg("muted", "Use different themes for light and dark terminals."), 0, 0));
		content.addChild(new Text(theme.fg("muted", "Light/dark detection requires terminal support."), 0, 0));
		content.addChild(new Spacer(1));

		const items: SettingItem[] = [
			{
				id: "light-theme",
				label: "Light theme",
				description: "Theme for light terminals",
				currentValue: this.lightTheme,
				submenu: (currentValue, done) =>
					this.createThemeSelect("Light Theme", "Theme for light terminals", currentValue, done, (value) => {
						this.lightTheme = value;
						this.callbacks.onThemePreview?.(this.getThemeSetting());
						done(value);
					}),
			},
			{
				id: "dark-theme",
				label: "Dark theme",
				description: "Theme for dark terminals",
				currentValue: this.darkTheme,
				submenu: (currentValue, done) =>
					this.createThemeSelect("Dark Theme", "Theme for dark terminals", currentValue, done, (value) => {
						this.darkTheme = value;
						this.callbacks.onThemePreview?.(this.getThemeSetting());
						done(value);
					}),
			},
			{
				id: "apply",
				label: "Apply",
				description: "Save theme settings",
				currentValue: "save and go back",
				values: ["save and go back"],
			},
			{
				id: "single-mode",
				label: "Change mode",
				description: "Use one theme for all terminal appearances",
				currentValue: "switch to single theme",
				values: ["switch to single theme"],
			},
		];

		const settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id) => {
				switch (id) {
					case "single-mode":
						this.mode = "single";
						this.singleTheme = this.getActiveAutomaticTheme();
						this.callbacks.onThemePreview?.(this.singleTheme);
						this.showSingleMenu();
						break;
					case "apply":
						this.apply(this.getAutomaticThemeSetting());
						break;
				}
			},
			() => this.cancel(),
		);
		content.addChild(settingsList);
		this.setContent(content, settingsList);
	}

	private createThemeSelect(
		title: string,
		description: string,
		currentValue: string,
		done: (selectedValue?: string) => void,
		onSelect: (value: string) => void,
	): SelectSubmenu {
		return new SelectSubmenu(
			title,
			description,
			themeItems(this.availableThemes),
			currentValue,
			onSelect,
			() => {
				this.callbacks.onThemePreview?.(this.getThemeSetting());
				done();
			},
			(value) => this.callbacks.onThemePreview?.(value),
		);
	}

	private getThemeSetting(): string {
		return this.mode === "automatic" ? this.getAutomaticThemeSetting() : this.singleTheme;
	}

	private getActiveAutomaticTheme(): string {
		return this.terminalTheme === "light" ? this.lightTheme : this.darkTheme;
	}

	private getAutomaticThemeSetting(): string {
		return `${this.lightTheme}/${this.darkTheme}`;
	}

	private apply(themeSetting: string): void {
		this.onDone(themeSetting);
	}

	private cancel(): void {
		this.callbacks.onThemePreview?.(this.originalThemeSetting);
		this.onDone();
	}
}

/**
 * Main settings selector component.
 */
export class SettingsSelectorComponent extends Container {
	private settingsList: SettingsList;

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks) {
		super();

		const supportsImages = getCapabilities().images;
		const followUpKey = keyDisplayText("app.message.followUp");
		const curatorAvailable = config.searchCurator !== undefined;

		// Rarely changed rows live in the Advanced submenu. It reuses these item objects, so
		// values changed there still show when it is reopened.
		const advancedItems: SettingItem[] = [
			{
				id: "transport",
				label: "Transport",
				description: "Connection method for supported providers",
				currentValue: config.transport,
				values: ["sse", "websocket", "websocket-cached", "auto"],
			},
			{
				id: "http-idle-timeout",
				label: "HTTP idle timeout",
				description: "Time before an inactive HTTP request times out",
				currentValue: formatHttpIdleTimeoutMs(config.httpIdleTimeoutMs),
				values: HTTP_IDLE_TIMEOUT_CHOICES.map((choice) => choice.label),
			},
			{
				// lunr: unset settings stay undefined so PI_CACHE_RETENTION still
				// applies; the row displays "short" as the implicit default.
				id: "cache-retention",
				label: "Cache retention",
				description: "Prompt cache lifetime",
				currentValue: config.cacheRetention,
				values: ["short", "long", "none"],
			},
			{
				id: "cache-miss-notices",
				label: "Cache miss notices",
				description: "Prompt cache miss notices in the transcript",
				currentValue: config.showCacheMissNotices ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "deferred-tools",
				label: "Load tools on demand",
				description:
					"Start sessions with rarely used tools unloaded. The model loads them when a task needs them. Applies to new sessions.",
				currentValue: config.deferredToolsEnabled ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "show-hardware-cursor",
				label: "Show hardware cursor",
				description: "Terminal cursor for input method editors",
				currentValue: config.showHardwareCursor ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "editor-padding",
				label: "Editor padding",
				description: "Horizontal editor padding",
				currentValue: String(config.editorPaddingX),
				values: ["0", "1", "2", "3"],
			},
			{
				id: "output-padding",
				label: "Output padding",
				description: "Horizontal message padding",
				currentValue: String(config.outputPad),
				values: ["0", "1"],
			},
			{
				id: "autocomplete-max-visible",
				label: "Autocomplete max items",
				description: "Visible autocomplete items",
				currentValue: String(config.autocompleteMaxVisible),
				values: ["3", "5", "7", "10", "15", "20"],
			},
			{
				id: "clear-on-shrink",
				label: "Clear on shrink",
				description: "Clear leftover terminal rows when content shrinks",
				currentValue: config.clearOnShrink ? "on" : "off",
				values: ["on", "off"],
			},
		];

		// The description follows the chosen value, so the change handler rewrites it.
		const compactionCeilingRow: SettingItem = {
			id: "compaction-ceiling",
			label: "Compaction ceiling",
			description: compactionCeilingDescription(
				config.compactionCeilingTokens,
				config.compactionCeilingFloorTokens,
				config.compactionCeilingKeptTokens,
			),
			currentValue: formatCompactionCeiling(config.compactionCeilingTokens),
			values: compactionCeilingValues(config.compactionCeilingTokens),
		};
		const subscriptionCallbacks = callbacks.subscriptions;
		const items: (SettingItem | SettingSection)[] = [
			{ kind: "section", label: "Model" },
			{
				id: "default-permission-mode",
				label: "Default permission mode",
				description: "Starting permission mode for new sessions",
				currentValue: config.defaultPermissionMode === "read-only" ? "read" : config.defaultPermissionMode,
				values: PERMISSION_MODES.map(permissionModeLabel),
			},
			{
				id: "thinking",
				label: "Thinking level",
				description: "Reasoning level for supported models",
				currentValue: config.thinkingLevel,
				submenu: (currentValue, done) =>
					new SelectSubmenu(
						"Thinking Level",
						"Reasoning level for supported models",
						config.availableThinkingLevels.map((level) => ({
							value: level,
							label: level,
							description: THINKING_DESCRIPTIONS[level],
						})),
						currentValue,
						(value) => {
							callbacks.onThinkingLevelChange(value as ThinkingLevel);
							done(value);
						},
						() => done(),
					),
			},
			{
				id: "model-tiers",
				label: "Model tiers",
				description: "Subagent model routing",
				currentValue: config.modelTiers.enabled ? "on" : "off",
				submenu: (currentValue, done) => new ModelTiersSubmenu(currentValue, config.modelTiers, callbacks, done),
			},
			{
				id: "model-instructions",
				label: "Model instructions",
				description: "Global and selected-model AGENTS.md loading",
				currentValue: config.modelInstructions.enabled ? "on" : "off",
				submenu: (_currentValue, done) => new ModelInstructionsSubmenu(config, callbacks, done),
			},
			{
				id: "auto-review-model",
				label: "Auto review model",
				description: "Model that checks risky actions in auto mode",
				currentValue: config.autoReviewModel ?? "provider default",
				submenu: (_currentValue, done) =>
					new SelectSubmenu(
						"Auto review model",
						"Checks shell commands, outside writes and other risky actions before they run in auto mode",
						[
							{
								value: "default",
								label: "Provider default",
								description:
									"The newest Claude Sonnet the login offers for Anthropic, else the session model; the session model for OpenAI, xAI and Qwen. Other providers need a chosen model.",
							},
							{ value: "choose", label: "Choose a model", description: "Opens the model list" },
						],
						config.autoReviewModel ? "choose" : "default",
						(value) => {
							if (value === "default") {
								callbacks.onAutoReviewModelChange(undefined);
								done("provider default");
							} else {
								done();
								callbacks.onChooseAutoReviewModel();
							}
						},
						() => done(),
					),
			},
			// lunr: Subscriptions submenu — one row per pooled API key (live manager accessors).
			...(subscriptionCallbacks
				? [
						{
							id: "subscriptions",
							label: "API keys",
							description: "Saved API keys you can switch between",
							currentValue:
								config.subscriptionCount === 0
									? "none"
									: `${config.subscriptionCount} key${config.subscriptionCount === 1 ? "" : "s"}`,
							submenu: (_currentValue, done) => new SubscriptionsSubmenu(subscriptionCallbacks, done),
						} satisfies SettingItem,
					]
				: []),
			// lunr: multi-subscription pools
			{
				id: "auto-manage-subscriptions",
				label: "Auto-rotate API keys",
				description: "Automatic API key rotation after usage limits",
				currentValue: config.autoManageSubscriptions ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "client-scoped-models",
				label: "Scoped models in apps",
				description: "T3 and other connected apps list only /scoped-models",
				currentValue: config.clientScopedModelsOnly ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "plan-usage-window",
				label: "Plan usage window",
				description: "Subscription usage period shown in the footer",
				currentValue: config.planUsageWindow,
				values: ["5h", "weekly"],
			},
			{ kind: "section", label: "Agent" },
			{
				id: "autocompact",
				label: "Auto-compact",
				description: "Compact context before it reaches the model limit",
				currentValue: config.autoCompact ? "on" : "off",
				values: ["on", "off"],
			},
			compactionCeilingRow,
			{
				id: "steering-mode",
				label: "Steering mode",
				description: "How new messages interrupt a streaming response",
				currentValue: config.steeringMode,
				values: ["one-at-a-time", "all"],
			},
			{
				id: "follow-up-mode",
				label: "Follow-up mode",
				description: `How ${followUpKey} messages run after the current response`,
				currentValue: config.followUpMode,
				values: ["one-at-a-time", "all"],
			},
			{
				id: "agent-memory",
				label: "Agent memory",
				description: "Durable facts the agent can manage",
				currentValue: config.memoryEnabled ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "todos",
				label: "Todos",
				description: "Agent task list and todo tool",
				currentValue: config.todosEnabled ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "subagent-communication",
				label: "Subagent communication",
				description: "Allow parent and child to exchange messages during a task",
				currentValue: config.subagentCommunicationEnabled ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "automatic-subagent-delegation",
				label: "Automatic subagent delegation",
				description: "Let the agent decide when to delegate work",
				currentValue: config.automaticSubagentDelegation ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "confirm-large-subagent-launches",
				label: "Confirm big subagent launches",
				description: "Confirm 3+ children; Auto bypasses confirmation",
				currentValue: config.confirmLargeSubagentLaunches ? "on" : "off",
				values: ["on", "off"],
			},
			// lunr: Rollback submenu
			{
				id: "rollback",
				label: "Rollback",
				description: "Rollback behavior options",
				currentValue: config.rollbackEnabled ? "on" : "off",
				submenu: (currentValue, done) =>
					new RollbackSubmenu(currentValue, config, callbacks, callbacks.isRollbackSessionForceEnabled(), done),
			},
			{
				id: "pr-watch-duration",
				label: "PR watch duration",
				description: "Finite GitHub monitoring window for new watches",
				currentValue: `${(config.prWatchDurationMs ?? PR_WATCH_DEFAULT_DURATION_MS) / 60_000} minutes`,
				submenu: (value, done) =>
					new PrWatchDurationSubmenu(Number.parseFloat(value) * 60_000, (selected) =>
						done(selected ? `${Number(selected) / 60_000} minutes` : undefined),
					),
			},
			{
				id: "memory-char-cap",
				label: "Memory character cap",
				description: "Maximum agent memory size",
				currentValue: String(config.memoryCharCap),
				submenu: (currentValue, submenuDone) => new MemoryCharCapSubmenu(currentValue, submenuDone),
			},
			{
				id: "default-project-trust",
				label: "Default project trust",
				description: "Trust choice when a project has no saved decision",
				currentValue: DEFAULT_PROJECT_TRUST_LABELS[config.defaultProjectTrust],
				values: Object.values(DEFAULT_PROJECT_TRUST_LABELS),
			},
			{
				id: "session-retention-days",
				label: "Session retention",
				description: "How long session files are kept",
				currentValue: String(config.sessionRetentionDays),
				values: ["0", "7", "14", "30", "60", "90", "365"],
			},
			{ kind: "section", label: "Display" },
			{
				id: "theme",
				label: "Theme",
				description: "Interface color theme",
				currentValue: config.currentTheme,
				submenu: (currentValue, done) =>
					new ThemeSubmenu(currentValue, config.terminalTheme, config.availableThemes, callbacks, done),
			},
			// lunr: Customize submenu — lunR TUI toggles (rail, prompt symbol, footer segments)
			{
				id: "customize",
				label: "Customize",
				description: "Interface and footer options",
				currentValue: "configure",
				submenu: (_currentValue, done) => new CustomizeSubmenu(config, callbacks, done),
			},
			{
				id: "hide-thinking",
				label: "Hide thinking",
				description: "Thinking block visibility",
				currentValue: config.hideThinkingBlock ? "on" : "off",
				values: ["on", "off"],
			},
			{
				// lunr: collapsible reasoning — completed thinking runs render as
				// "✻ Thought for Xs" + first sentence. Disabled when thinking is hidden.
				id: "thinking-collapse",
				label: "Collapse thinking",
				description: "Short summaries for completed thinking",
				currentValue: config.thinkingCollapse ? "on" : "off",
				values: ["on", "off"],
				disabled: () => config.hideThinkingBlock,
			},
			{
				id: "reasoning-display",
				label: "Reasoning display",
				description:
					"Auto uses one line for OpenAI Codex, four lines for other models. One line has a soft moving highlight.",
				currentValue: config.reasoningDisplay ?? "auto",
				values: ["auto", "one-line", "four-lines"],
				disabled: () => config.hideThinkingBlock,
			},
			{
				id: "smooth-streaming",
				label: "Smooth streaming",
				description: "Typewriter-style response streaming",
				currentValue: config.smoothStreaming ? "on" : "off",
				values: ["on", "off"],
			},
			// Only show inline image rows if the terminal supports them
			...(supportsImages
				? [
						{
							id: "show-images",
							label: "Show images",
							description: "Inline terminal image rendering",
							currentValue: config.showImages ? "on" : "off",
							values: ["on", "off"],
						},
						{
							id: "image-width-cells",
							label: "Image width",
							description: "Inline image width in terminal cells",
							currentValue: String(config.imageWidthCells),
							values: ["60", "80", "120"],
						},
					]
				: []),
			{
				id: "auto-resize-images",
				label: "Auto-resize images",
				description: "Limit images to 2000 x 2000 pixels",
				currentValue: config.autoResizeImages ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "block-images",
				label: "Block images",
				description: "Prevent images from reaching model providers",
				currentValue: config.blockImages ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "tree-filter-mode",
				label: "Tree filter mode",
				description: "Default /tree filter",
				currentValue: config.treeFilterMode,
				values: ["default", "no-tools", "user-only", "labeled-only", "all"],
			},
			{
				id: "quiet-startup",
				label: "Quiet startup",
				description: "Startup log visibility",
				currentValue: config.quietStartup ? "on" : "off",
				values: ["on", "off"],
			},
			{ kind: "section", label: "Features" },
			{
				id: "browser-enabled",
				label: "Browser",
				description:
					"Browse JavaScript pages and interact with websites. Off closes the browser and hides its tool.",
				currentValue: config.browserEnabled ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "computer-use",
				label: "Computer use",
				description: "Control this computer with native desktop tools",
				currentValue: config.computerUse !== false ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "computer-foreground",
				label: "Allow foreground control",
				description: "Allow desktop tools to change focus when background control fails",
				currentValue: config.computerForeground !== false ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "search-curator",
				label: "Search curator",
				description: curatorAvailable
					? "Web search review and summary mode"
					: "Unavailable because web access is not loaded",
				currentValue: config.searchCurator ?? "unavailable",
				values: curatorAvailable ? SEARCH_CURATOR_VALUES : undefined,
			},
			{
				id: "gateway",
				label: "Gateway",
				description: "Phone access and automatic startup",
				currentValue: "manage",
				submenu: (_value, done) =>
					new SelectSubmenu(
						"Gateway",
						"Boot startup may require administrator permission. Setup manages bot accounts and approved folders.",
						[
							{ value: "setup", label: "Set up Telegram or Discord" },
							{ value: "status", label: "Show gateway status" },
							{ value: "start", label: "Start gateway" },
							{ value: "stop", label: "Stop gateway" },
							{ value: "autostart login", label: "Start automatically at login" },
							{ value: "autostart boot", label: "Start automatically at boot" },
							{ value: "autostart off", label: "Disable automatic startup" },
						],
						"",
						(action) => {
							done();
							callbacks.onGatewayAction?.(action);
						},
						() => done(),
					),
			},
			{
				id: "skill-commands",
				label: "Skill commands",
				description: "Skills as /skill:name commands",
				currentValue: config.enableSkillCommands ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "skill-tag-character",
				label: "Skill tag",
				description: "After a space, this character lists skills to tag in the message",
				currentValue: config.skillTagCharacter,
				values: [...SKILL_TAG_CHARACTERS],
			},
			{ kind: "section", label: "Terminal" },
			{
				id: "attention-notification",
				label: "Notifications",
				description: "Bell or desktop notice when a run ends or needs you while the terminal is unfocused",
				currentValue: config.attentionNotification,
				values: ["off", "bell", "desktop"],
			},
			{
				id: "terminal-progress",
				label: "Terminal progress",
				description: "Progress in supported terminal tabs",
				currentValue: config.showTerminalProgress ? "on" : "off",
				values: ["on", "off"],
			},
			{
				id: "double-escape-action",
				label: "Double-escape action",
				description: "Action for double Escape in an empty editor",
				currentValue: config.doubleEscapeAction,
				values: ["tree", "fork", "none"],
			},
			{ kind: "section" },
			{
				id: "advanced",
				label: "Advanced",
				description: "Connection, prompt cache and terminal layout options",
				currentValue: "configure",
				// Top-level search finds Advanced rows by name and lands on this row.
				searchTerms: advancedItems.map((item) => item.label),
				submenu: (_currentValue, done) => new AdvancedSubmenu(advancedItems, onSettingChange, done),
			},
		];

		// Applies a change from the main list or the Advanced submenu.
		const onSettingChange = (id: string, newValue: string) => {
			switch (id) {
				case "autocompact":
					callbacks.onAutoCompactChange(newValue === "on");
					break;
				case "compaction-ceiling": {
					const ceiling = parseCompactionCeiling(newValue);
					compactionCeilingRow.description = compactionCeilingDescription(
						ceiling,
						config.compactionCeilingFloorTokens,
						config.compactionCeilingKeptTokens,
					);
					callbacks.onCompactionCeilingChange(ceiling);
					break;
				}
				case "show-images":
					callbacks.onShowImagesChange(newValue === "on");
					break;
				case "image-width-cells":
					callbacks.onImageWidthCellsChange(parseInt(newValue, 10));
					break;
				case "auto-resize-images":
					callbacks.onAutoResizeImagesChange(newValue === "on");
					break;
				case "block-images":
					callbacks.onBlockImagesChange(newValue === "on");
					break;
				case "skill-commands":
					callbacks.onEnableSkillCommandsChange(newValue === "on");
					break;
				case "skill-tag-character":
					callbacks.onSkillTagCharacterChange(newValue as SkillTagCharacter);
					break;
				case "steering-mode":
					callbacks.onSteeringModeChange(newValue as "all" | "one-at-a-time");
					break;
				case "follow-up-mode":
					callbacks.onFollowUpModeChange(newValue as "all" | "one-at-a-time");
					break;
				case "transport":
					callbacks.onTransportChange(newValue as Transport);
					break;
				case "http-idle-timeout": {
					const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.label === newValue);
					if (choice) {
						callbacks.onHttpIdleTimeoutMsChange(choice.timeoutMs);
					}
					break;
				}
				case "hide-thinking":
					callbacks.onHideThinkingBlockChange(newValue === "on");
					break;
				case "thinking-collapse":
					callbacks.onThinkingCollapseChange(newValue === "on");
					break;
				case "reasoning-display":
					if (newValue === "auto" || newValue === "one-line" || newValue === "four-lines") {
						callbacks.onReasoningDisplayChange(newValue);
					}
					break;
				case "cache-miss-notices":
					callbacks.onShowCacheMissNoticesChange(newValue === "on");
					break;
				case "cache-retention":
					callbacks.onCacheRetentionChange(newValue as "none" | "short" | "long");
					break;
				case "quiet-startup":
					callbacks.onQuietStartupChange(newValue === "on");
					break;
				case "smooth-streaming":
					callbacks.onSmoothStreamingChange(newValue === "on");
					break;
				case "subagent-communication":
					callbacks.onSubagentCommunicationChange(newValue === "on");
					break;
				case "automatic-subagent-delegation":
					callbacks.onAutomaticSubagentDelegationChange(newValue === "on");
					break;
				case "plan-usage-window":
					callbacks.onPlanUsageWindowChange(newValue === "5h" ? "5h" : "weekly");
					break;
				case "memory-char-cap":
					callbacks.onMemoryCharCapChange(parseInt(newValue, 10));
					break;
				case "computer-use":
					callbacks.onComputerUseChange?.(newValue === "on");
					break;
				case "computer-foreground":
					callbacks.onComputerForegroundChange?.(newValue === "on");
					break;
				case "browser-enabled":
					callbacks.onBrowserEnabledChange(newValue === "on");
					break;
				case "pr-watch-duration":
					callbacks.onPrWatchDurationChange?.(Number.parseFloat(newValue) * 60_000);
					break;
				case "agent-memory":
					callbacks.onMemoryEnabledChange(newValue === "on");
					break;
				case "todos":
					callbacks.onTodosEnabledChange(newValue === "on");
					break;
				case "deferred-tools":
					callbacks.onDeferredToolsEnabledChange(newValue === "on");
					break;
				case "search-curator":
					callbacks.onSearchCuratorChange(newValue as SearchCuratorSetting);
					break;
				case "session-retention-days":
					callbacks.onSessionRetentionDaysChange(parseInt(newValue, 10));
					break;
				case "default-project-trust": {
					const defaultProjectTrust = DEFAULT_PROJECT_TRUST_BY_LABEL.get(newValue);
					if (defaultProjectTrust) {
						callbacks.onDefaultProjectTrustChange(defaultProjectTrust);
					}
					break;
				}
				case "default-permission-mode":
					callbacks.onDefaultPermissionModeChange(
						newValue === "read" ? "read-only" : (newValue as DefaultPermissionMode),
					);
					break;
				case "double-escape-action":
					callbacks.onDoubleEscapeActionChange(newValue as "fork" | "tree");
					break;
				case "tree-filter-mode":
					callbacks.onTreeFilterModeChange(
						newValue as "default" | "no-tools" | "user-only" | "labeled-only" | "all",
					);
					break;
				case "show-hardware-cursor":
					callbacks.onShowHardwareCursorChange(newValue === "on");
					break;
				case "editor-padding":
					callbacks.onEditorPaddingXChange(parseInt(newValue, 10));
					break;
				case "output-padding":
					callbacks.onOutputPadChange(newValue === "0" ? 0 : 1);
					break;
				case "autocomplete-max-visible":
					callbacks.onAutocompleteMaxVisibleChange(parseInt(newValue, 10));
					break;
				case "clear-on-shrink":
					callbacks.onClearOnShrinkChange(newValue === "on");
					break;
				case "terminal-progress":
					callbacks.onShowTerminalProgressChange(newValue === "on");
					break;
				case "attention-notification":
					callbacks.onAttentionNotificationChange(newValue as AttentionNotification);
					break;
				case "auto-manage-subscriptions":
					callbacks.onAutoManageSubscriptionsChange(newValue === "on");
					break;
				case "confirm-large-subagent-launches":
					callbacks.onConfirmLargeSubagentLaunchesChange(newValue === "on");
					break;
				case "client-scoped-models":
					callbacks.onClientScopedModelsOnlyChange(newValue === "on");
					break;
				case "theme":
					callbacks.onThemeChange(newValue);
					break;
			}
		};

		// Add borders
		this.addChild(new DynamicBorder());

		this.settingsList = new SettingsList(items, 10, getSettingsListTheme(), onSettingChange, callbacks.onCancel, {
			enableSearch: true,
		});

		this.addChild(this.settingsList);
		this.addChild(new DynamicBorder());
	}

	getSettingsList(): SettingsList {
		return this.settingsList;
	}
}
