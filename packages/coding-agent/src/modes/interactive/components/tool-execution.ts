import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Box, type Component, Container, getCapabilities, Image, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import type { ToolDefinition, ToolRenderContext } from "../../../core/extensions/types.ts";
import { theme } from "../../../core/theme/theme.ts";
import { convertToPng } from "../../../utils/image-convert.ts";
import { getBuiltinToolRenderer } from "../tool-renderers/index.ts";
import {
	appendToFirstLine,
	formatGroupedCall,
	GroupedCallText,
	getTextOutput as getRenderedTextOutput,
	toolGroupRole,
	toolGroupTree,
	toolStatusDot,
} from "../tool-renderers/render-utils.ts";

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
}

/**
 * Narrows a result block for a tool renderer, which takes text and image blocks. updateResult keeps
 * accepting plain `{ type: string }` blocks, as its published signature does. Tool results hold only
 * text and image blocks, so for them the renderer gets the same blocks as before, in a new array.
 */
function isRenderableResultBlock(block: {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
}): block is TextContent | ImageContent {
	return block.type === "text" || block.type === "image";
}

export class ToolExecutionComponent extends Container {
	private contentBox: Box;
	private contentText: Text;
	private selfRenderContainer: Container;
	// lunr: top spacer kept as a field so consecutive same-tool calls can be
	// grouped into one continuous background by zeroing it (setGroupContinuation).
	private topSpacer: Spacer;
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private rendererState: Record<string, unknown> = {};
	private imageComponents: Image[] = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private args: unknown;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private isPartial = true;
	private toolDefinition?: ToolDefinition<any, any>;
	private builtInRenderer?: ReturnType<typeof getBuiltinToolRenderer>;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	// Set when the user rejected this call in ask mode's approval dialog.
	private rejected = false;
	private argsComplete = false;
	private result?: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		isError: boolean;
		details?: unknown;
	};
	private convertedImages: Map<number, { data: string; mimeType: string }> = new Map();
	private hideComponent = false;
	private groupContinuation = false;
	private groupFollowed = false;
	private groupNext?: ToolExecutionComponent;
	// Same-tool run across adjacent turns (applyToolRunSpacing): padding only, no tree.
	private runContinuation = false;
	private runFollowed = false;

	constructor(
		toolName: string,
		toolCallId: string,
		args: unknown,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolDefinition<any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.builtInRenderer = getBuiltinToolRenderer(toolName);
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.ui = ui;
		this.cwd = cwd;

		this.topSpacer = new Spacer(1);
		this.addChild(this.topSpacer);

		// Always create all shell variants. contentBox is used for default renderer-based composition.
		// selfRenderContainer is used when the tool renders its own framing.
		// contentText is reserved for generic fallback rendering when no tool definition exists.
		// lunr: default Box(1, 1). Same-name neighbors collapse facing pad only
		// (setGroupContinuation / setGroupFollowed); mixed and lone cards keep air.
		this.contentBox = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentText = new Text("", 1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.selfRenderContainer = new Container();

		if (this.hasRendererDefinition()) {
			this.addChild(this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox);
		} else {
			this.addChild(this.contentText);
		}

		this.updateDisplay();
	}

	private getCallRenderer(): ToolDefinition<any, any>["renderCall"] | undefined {
		if (!this.builtInRenderer) {
			return this.toolDefinition?.renderCall;
		}
		if (!this.toolDefinition) {
			return this.builtInRenderer.renderCall;
		}
		return this.toolDefinition.renderCall ?? this.builtInRenderer.renderCall;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		if (!this.builtInRenderer) {
			return this.toolDefinition?.renderResult;
		}
		if (!this.toolDefinition) {
			return this.builtInRenderer.renderResult;
		}
		return this.toolDefinition.renderResult ?? this.builtInRenderer.renderResult;
	}

	private hasRendererDefinition(): boolean {
		return this.builtInRenderer !== undefined || this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" {
		if (!this.builtInRenderer) {
			return this.toolDefinition?.renderShell ?? "default";
		}
		if (!this.toolDefinition) {
			return this.builtInRenderer.renderShell ?? "default";
		}
		return this.toolDefinition.renderShell ?? this.builtInRenderer.renderShell ?? "default";
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			requestRender: () => {
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			result: this.result,
			groupRole: toolGroupRole(this.groupContinuation, this.groupFollowed),
		};
	}

	private getStatusDot(): string {
		const state = this.isPartial ? "pending" : this.result?.isError ? "error" : "success";
		return toolStatusDot(state, theme);
	}

	private getWaitDuration(): string | undefined {
		if (this.toolName !== "subagent_wait" || this.isPartial || this.expanded) return undefined;
		const match = /^(?:Waited |Wait (?:timed out|aborted) after )(\d+(?:ms|[smhd])(?:\d+[smhd])*)\b/.exec(
			this.getTextOutput(),
		);
		return match?.[1];
	}

	private createCallFallback(): Component {
		const waitDuration = this.getWaitDuration();
		return new Text(
			formatGroupedCall({
				role: toolGroupRole(this.groupContinuation, this.groupFollowed),
				compact: !this.isPartial && !this.expanded && !this.result?.isError,
				tree: toolGroupTree({ expanded: this.expanded, isError: this.result?.isError }),
				dot: this.getStatusDot(),
				title: theme.fg("toolTitle", theme.bold(this.toolName)),
				detail: this.rejectedNote() ?? (waitDuration && theme.fg("toolOutput", waitDuration)),
			}),
			0,
			0,
		);
	}

	private rejectedNote(): string | undefined {
		return this.rejected ? theme.fg("error", "— rejected") : undefined;
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}
		return new Text(theme.fg("toolOutput", output), 0, 0);
	}

	updateArgs(args: unknown): void {
		this.args = args;
		this.updateDisplay();
	}

	/**
	 * Ask mode's approval dialog for this call opened. Until it closes the call is not running, so the
	 * renderer state from tool_execution_start (bash's start time) is dropped and restamped on approval.
	 */
	beginApproval(): void {
		this.executionStarted = false;
		this.rendererState = {};
		this.updateDisplay();
	}

	/** The approval dialog closed: an approved call starts its clock now, a rejected one says so. */
	endApproval(approved: boolean): void {
		if (approved) {
			this.markExecutionStarted();
			return;
		}
		this.rejected = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: unknown;
			isError: boolean;
		},
		isPartial = false,
	): void {
		this.result = result;
		this.isPartial = isPartial;
		this.updateDisplay();
		this.refreshGroupTail();
		this.maybeConvertImagesForKitty();
	}

	private maybeConvertImagesForKitty(): void {
		const caps = getCapabilities();
		if (caps.images !== "kitty") return;
		if (!this.result) return;

		const imageBlocks = this.result.content.filter((c) => c.type === "image");
		for (let i = 0; i < imageBlocks.length; i++) {
			const img = imageBlocks[i];
			if (!img.data || !img.mimeType) continue;
			if (img.mimeType === "image/png") continue;
			if (this.convertedImages.has(i)) continue;

			const index = i;
			convertToPng(img.data, img.mimeType).then((converted) => {
				if (converted) {
					this.convertedImages.set(index, converted);
					this.updateDisplay();
					this.ui.requestRender();
				}
			});
		}
	}

	setExpanded(expanded: boolean): void {
		if (this.toolName === "browser") return;
		this.expanded = expanded;
		this.updateDisplay();
		this.refreshGroupTail();
	}

	handleClick(_localY: number, _width: number): boolean {
		if (this.isPartial) return false;
		if (this.toolName === "browser" || this.toolName === "subagent") return false;
		this.setExpanded(!this.expanded);
		this.ui.requestRender();
		return true;
	}

	beginNextExecution(toolCallId: string, args: unknown): void {
		this.toolCallId = toolCallId;
		this.args = args;
		this.result = undefined;
		this.isPartial = true;
		this.executionStarted = false;
		this.rejected = false;
		this.argsComplete = false;
		this.expanded = false;
		this.disposeComponent(this.resultRendererComponent);
		this.resultRendererComponent = undefined;
		this.updateDisplay();
	}

	dispose(): void {
		const components = new Set([this.callRendererComponent, this.resultRendererComponent]);
		for (const component of components) this.disposeComponent(component);
	}

	private disposeComponent(component: Component | undefined): void {
		(component as (Component & { dispose?: () => void }) | undefined)?.dispose?.();
	}

	// lunr: consecutive same-tool grouping — exposes the tool name so the caller
	// can detect adjacency.
	getToolName(): string {
		return this.toolName;
	}

	matchesToolCall(toolCallId: string): boolean {
		return this.toolCallId === toolCallId;
	}

	// lunr: consecutive same-tool grouping — continuation calls hide the top
	// spacer and top box pad so adjacent same-bg boxes read as one continuous
	// background; the last card in a run keeps its bottom pad.
	setGroupContinuation(on: boolean): void {
		this.groupContinuation = on;
		this.topSpacer.setLines(on ? 0 : 1);
		this.applyGroupPadding();
		this.invalidate();
	}

	// lunr: previous card in a same-name run drops its bottom pad so the next
	// header sits flush. Singletons and mixed neighbors keep paddingBottom = 1.
	setGroupFollowed(on: boolean): void {
		this.groupFollowed = on;
		this.applyGroupPadding();
		this.invalidate();
	}

	/** True for a finished, collapsed default-shell card, which renders as its header alone. */
	isHeaderOnly(): boolean {
		return this.getRenderShell() === "default" && this.shouldSkipCompactResult();
	}

	isDefaultShell(): boolean {
		return this.getRenderShell() === "default";
	}

	setRunContinuation(): void {
		this.runContinuation = true;
		this.topSpacer.setLines(0);
		this.applyGroupPadding();
		this.invalidate();
	}

	setRunFollowed(): void {
		this.runFollowed = true;
		this.applyGroupPadding();
		this.invalidate();
	}

	// lunr: same-name run link keeps the final card refreshed as earlier calls settle.
	linkGroupNext(next: ToolExecutionComponent): void {
		this.groupNext = next;
	}

	private applyGroupPadding(): void {
		const top = this.groupContinuation || this.runContinuation ? 0 : 1;
		// An expanded card in a run keeps its bottom pad so its body does not touch the next header.
		const bottom = this.groupFollowed || (this.runFollowed && !this.expanded) ? 0 : 1;
		this.contentBox.setPaddingTop(top);
		this.contentBox.setPaddingBottom(bottom);
		this.contentText.setPaddingTop(top);
		this.contentText.setPaddingBottom(bottom);
		if (this.getRenderShell() === "self" && this.callRendererComponent instanceof Box) {
			this.callRendererComponent.setPaddingTop(top);
			this.callRendererComponent.setPaddingBottom(bottom);
		}
	}

	private shouldSkipCompactResult(): boolean {
		if (this.result === undefined || this.isPartial || this.expanded) {
			return false;
		}
		// lunr: collapsed finished subagent cards still show the compact row when a child
		// result exists. Async launch receipts (empty results) stay header-only.
		if (this.toolName === "subagent") {
			const details = this.result.details as { mode?: string; results?: unknown[] } | undefined;
			const action =
				typeof this.args === "object" && this.args !== null && "action" in this.args ? this.args.action : undefined;
			if (!this.result.isError && action === "steer") return true;
			if (this.result.isError) return false;
			if (Array.isArray(details?.results) && details.results.length > 0) return false;
			if (details?.mode === "management") return false;
			return true;
		}
		if (this.toolName === "subagent_wait") return true;
		if (this.result.isError) return true;
		return this.getRenderShell() === "default";
	}

	private refreshGroupTail(): void {
		let next = this.groupNext;
		while (next) {
			const card = next;
			next = next.groupNext;
			if (!next) card.updateDisplay();
		}
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	override render(width: number): string[] {
		if (this.hideComponent) {
			return [];
		}

		if (this.hasRendererDefinition() && this.getRenderShell() === "self") {
			const contentLines = this.selfRenderContainer.render(width);
			if (contentLines.length === 0 && this.imageComponents.length === 0) {
				return [];
			}

			const lines: string[] = [];
			if (contentLines.length > 0) {
				if (!this.groupContinuation) {
					lines.push("");
				}
				lines.push(...contentLines);
			}
			for (let i = 0; i < this.imageComponents.length; i++) {
				const spacer = this.imageSpacers[i];
				if (spacer) {
					lines.push(...spacer.render(width));
				}
				const imageComponent = this.imageComponents[i];
				if (imageComponent) {
					lines.push(...imageComponent.render(width));
				}
			}
			return lines;
		}

		return super.render(width);
	}

	private updateDisplay(): void {
		const bgFn = this.isPartial
			? (text: string) => theme.bg("toolPendingBg", text)
			: this.result?.isError
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		let hasContent = false;
		this.hideComponent = false;
		if (this.hasRendererDefinition()) {
			const renderContainer = this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox;
			if (renderContainer instanceof Box) {
				renderContainer.setBgFn(bgFn);
			}
			renderContainer.clear();

			const callRenderer = this.getCallRenderer();
			if (!callRenderer) {
				renderContainer.addChild(this.createCallFallback());
				hasContent = true;
			} else {
				try {
					const component = callRenderer(this.args, theme, this.getRenderContext(this.callRendererComponent));
					this.callRendererComponent = component;
					renderContainer.addChild(component);
					hasContent = true;
				} catch {
					this.callRendererComponent = undefined;
					renderContainer.addChild(this.createCallFallback());
					hasContent = true;
				}
			}

			if (this.result) {
				const skipCompactBody = this.shouldSkipCompactResult();
				const resultRenderer = this.getResultRenderer();
				if (!resultRenderer) {
					if (!skipCompactBody) {
						const component = this.createResultFallback();
						if (component) {
							renderContainer.addChild(component);
							hasContent = true;
						}
					}
				} else {
					try {
						const component = resultRenderer(
							{ content: this.result.content.filter(isRenderableResultBlock), details: this.result.details },
							{ expanded: this.expanded, isPartial: this.isPartial },
							theme,
							this.getRenderContext(this.resultRendererComponent),
						);
						this.resultRendererComponent = component;
						if (!skipCompactBody) {
							renderContainer.addChild(component);
							hasContent = true;
						}
					} catch {
						this.resultRendererComponent = undefined;
						if (!skipCompactBody) {
							const component = this.createResultFallback();
							if (component) {
								renderContainer.addChild(component);
								hasContent = true;
							}
						}
					}
				}
			}

			// Last, because a renderer may rebuild its header while rendering the result (edit does).
			const note = this.rejectedNote();
			const header = this.callRendererComponent ? findCallHeader(this.callRendererComponent) : undefined;
			header?.setNote(note);
			// A custom renderer without a built-in header gets the note as its own line.
			if (note && this.callRendererComponent && !header) renderContainer.addChild(new Text(note, 0, 0));
		} else {
			this.contentText.setCustomBgFn(bgFn);
			const note = this.rejectedNote();
			this.contentText.setText(
				note ? appendToFirstLine(this.formatToolExecution(), note) : this.formatToolExecution(),
			);
			hasContent = true;
		}

		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (this.result) {
			const imageBlocks = this.result.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (let i = 0; i < imageBlocks.length; i++) {
				const img = imageBlocks[i];
				if (caps.images && this.showImages && img.data && img.mimeType) {
					const converted = this.convertedImages.get(i);
					const imageData = converted?.data ?? img.data;
					const imageMimeType = converted?.mimeType ?? img.mimeType;
					if (caps.images === "kitty" && imageMimeType !== "image/png") continue;

					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const imageComponent = new Image(
						imageData,
						imageMimeType,
						{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
						{ maxWidthCells: this.imageWidthCells },
					);
					this.imageComponents.push(imageComponent);
					this.addChild(imageComponent);
				}
			}
		}

		if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hideComponent = true;
		}

		this.applyGroupPadding();
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}

	private formatToolExecution(): string {
		const compact = !this.isPartial && !this.expanded;
		const waitDuration = this.getWaitDuration();
		let text = formatGroupedCall({
			role: toolGroupRole(this.groupContinuation, this.groupFollowed),
			compact,
			tree: toolGroupTree({ expanded: this.expanded, isError: this.result?.isError }),
			dot: this.getStatusDot(),
			title: theme.fg("toolTitle", theme.bold(this.toolName)),
			detail: waitDuration && theme.fg("toolOutput", waitDuration),
		});
		if (!compact) {
			const content = JSON.stringify(this.args, null, 2);
			if (content) {
				text += `\n\n${content}`;
			}
			const output = this.getTextOutput();
			if (output) {
				text += `\n${output}`;
			}
		}
		return text;
	}
}

/**
 * Collapses the spacer and facing pads when `next` follows a header-only card for the same tool from
 * an earlier turn, so a run of one-line calls reads as a list. Unlike applySameToolGrouping it changes
 * spacing only: each card keeps its own dot and header.
 */
export function applyToolRunSpacing(previous: ToolExecutionComponent, next: ToolExecutionComponent): void {
	if (previous.getToolName() !== next.getToolName() || !previous.isHeaderOnly() || !next.isDefaultShell()) return;
	previous.setRunFollowed();
	next.setRunContinuation();
}

/** The first GroupedCallText in a call renderer's component tree; every built-in header is one. */
function findCallHeader(component: Component): GroupedCallText | undefined {
	if (component instanceof GroupedCallText) return component;
	if (component instanceof Container || component instanceof Box) {
		for (const child of component.children) {
			const header = findCallHeader(child);
			if (header) return header;
		}
	}
	return undefined;
}

/** Collapse facing pad when `next` is appended after a same-name tool card. */
export function applySameToolGrouping(
	previous: ToolExecutionComponent | undefined,
	next: ToolExecutionComponent,
): void {
	if (previous && previous.getToolName() === next.getToolName()) {
		previous.linkGroupNext(next);
		previous.setGroupFollowed(true);
		next.setGroupContinuation(true);
	}
}
