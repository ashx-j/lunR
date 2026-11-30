// Runs one async step: an attached async root, or a child with model fallback, acceptance, structured output
// and the step's output files.
import * as fs from "node:fs";
import * as path from "node:path";
import { type ChildTranscriptWriter, createChildTranscriptWriter } from "../../shared/child-transcript.ts";
import { steerCapabilityPath, deliverTimeoutRequest, deliverStopRequest } from "./control-channel.ts";
import { getArtifactPaths, ensureArtifactsDir, writeArtifact } from "../../shared/artifacts.ts";
import {
	type SingleOutputSnapshot,
	captureSingleOutputSnapshot,
	resolveSingleOutput,
	formatSavedOutputReference,
	extractChildWrittenOutput,
	finalizeSingleOutput,
} from "../shared/single-output.ts";
import type {
	ChainOutputMap,
	ArtifactConfig,
	TurnBudgetState,
	ResolvedTurnBudget,
	NestedRouteInfo,
	ModelAttempt,
	ArtifactPaths,
	ToolBudgetState,
	Usage,
	CostSummary,
} from "../../shared/types.ts";
import type { BuiltRunnerSubagentStep as SubagentStep } from "../shared/parallel-utils.ts";
import { buildPiArgs, cleanupTempDir } from "../shared/pi-args.ts";
import { snapshotParentPermissionMode } from "../../../../../core/subagent-permission-inherit.ts";
import { resolveChildExcludeTools } from "../shared/child-tools.ts";
import { resolveOutputReferences, withChainHandoff } from "../shared/chain-outputs.ts";
import { createStructuredOutputRuntime, readStructuredOutput } from "../shared/structured-output.ts";
import { readChildToolDiagnosticError } from "../shared/tool-availability.ts";
import { isRetryableModelFailure, formatModelAttemptNote } from "../shared/model-fallback.ts";
import { readStatus, detectSubagentError, extractTextFromContent } from "../../shared/utils.ts";
import { evaluateCompletionMutationGuard } from "../shared/completion-guard.ts";
import { parseSessionRequests, parseSessionUsage, sessionUsageDelta } from "../../shared/session-tokens.ts";
import { resolveEffectiveThinking } from "../../shared/model-info.ts";
import {
	formatAcceptancePrompt,
	stripAcceptanceReport,
	evaluateAcceptance,
	buildSkippedAcceptanceLedger,
	acceptanceFailureMessage,
} from "../shared/acceptance.ts";
import { waitForImportedAsyncRoot } from "./chain-root-attachment.ts";
import {
	initialTurnBudgetState,
	appendTurnBudgetSystemPrompt,
	turnBudgetState,
	shouldAbortForTurnBudget,
	formatTurnBudgetOutput,
	turnBudgetExceededMessage,
	turnBudgetSoftNote,
} from "../shared/turn-budget.ts";
import { initialToolBudgetState, toolBudgetState } from "../shared/tool-budget.ts";
import { resolveWatchdogConfig } from "../../watchdog/settings.ts";
import type { ProtocolOutputLimit } from "../shared/child-protocol.ts";
import { type ChildWatchdogStateSnapshot, resolveChildWatchdogConfig } from "../../watchdog/child-status.ts";
import { costSummaryFromAttempts } from "./attempt-usage.ts";
import { type ChildEvent, type RunPiStreamingResult, runPiStreaming, isTerminalAssistantStop } from "./child-stream.ts";

function findLatestSessionFile(sessionDir: string): string | null {
	try {
		const files = fs
			.readdirSync(sessionDir)
			.filter((f) => f.endsWith(".jsonl"))
			.map((f) => path.join(sessionDir, f));
		if (files.length === 0) return null;
		files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs || b.localeCompare(a));
		return files[0] ?? null;
	} catch {
		// Session lookup is optional metadata.
		return null;
	}
}

/** Context for running a single step */
interface SingleStepContext {
	supervisorSessionId?: string;
	previousOutput: string;
	handoffToNext?: boolean;
	outputs?: ChainOutputMap;
	placeholder: string;
	cwd: string;
	sessionCwd?: string;
	sessionEnabled: boolean;
	sessionDir?: string;
	artifactsDir?: string;
	artifactConfig?: Partial<ArtifactConfig>;
	id: string;
	flatIndex: number;
	flatStepCount: number;
	outputFile: string;
	steerInboxDir?: string;
	steerCapabilityPath?: string;
	steerAckDir?: string;
	transcriptPath?: string;
	piPackageRoot?: string;
	piArgv1?: string;
	registerInterrupt?: (interrupt: (() => void) | undefined) => void;
	registerTimeout?: (interrupt: (() => void) | undefined) => void;
	registerStop?: (stop: (() => void) | undefined) => void;
	registerTurnBudgetAbort?: (abort: ((message: string, state?: TurnBudgetState) => void) | undefined) => void;
	timeoutSignal?: AbortSignal;
	stopSignal?: AbortSignal;
	timeoutMessage?: string;
	stopMessage?: string;
	turnBudget?: ResolvedTurnBudget;
	childIntercomTarget?: string;
	orchestratorIntercomTarget?: string;
	nestedRoute?: NestedRouteInfo;
	onAttemptStart?: (attempt: { model?: string; thinking?: string }) => void;
	onChildEvent?: (event: ChildEvent) => void;
	onWriterProcess?: (writer: { state: "none" | "spawning" } | { state: "running"; pid: number }) => void;
	skipAcceptance?: () => boolean;
}

/** Run a single pi agent step, returning output and metadata */
export async function runSingleStep(
	step: SubagentStep,
	ctx: SingleStepContext,
): Promise<{
	childId?: string;
	description?: string;
	permissions?: "full" | "read-only";
	agent: string;
	output: string;
	exitCode: number | null;
	error?: string;
	protocolError?: ProtocolOutputLimit;
	model?: string;
	attemptedModels?: string[];
	modelAttempts?: ModelAttempt[];
	artifactPaths?: ArtifactPaths;
	transcriptPath?: string;
	transcriptError?: string;
	interrupted?: boolean;
	timedOut?: boolean;
	stopped?: boolean;
	turnBudget?: TurnBudgetState;
	turnBudgetExceeded?: boolean;
	wrapUpRequested?: boolean;
	toolBudget?: ToolBudgetState;
	toolBudgetBlocked?: boolean;
	sessionFile?: string;
	receiptUsage?: Usage;
	usageRequests?: import("../../../../../core/usage-accounting.ts").AccountedRequest[];
	intercomTarget?: string;
	totalCost?: CostSummary;
	completionGuardTriggered?: boolean;
	structuredOutput?: unknown;
	structuredOutputPath?: string;
	structuredOutputSchemaPath?: string;
	acceptance?: import("../../shared/types.ts").AcceptanceLedger;
	watchdog?: ChildWatchdogStateSnapshot;
}> {
	if (step.importAsyncRoot) {
		let importTimedOut = false;
		let importStopped = false;
		ctx.registerTimeout?.(() => {
			importTimedOut = true;
			let pid: number | undefined;
			try {
				pid = readStatus(step.importAsyncRoot!.asyncDir)?.pid;
			} catch {
				pid = undefined;
			}
			try {
				deliverTimeoutRequest({ asyncDir: step.importAsyncRoot!.asyncDir, pid, source: "ancestor-timeout" });
			} catch {
				// The parent runner's own timeout result is authoritative for the attached step.
			}
		});
		ctx.registerStop?.(() => {
			importStopped = true;
			let pid: number | undefined;
			try {
				pid = readStatus(step.importAsyncRoot!.asyncDir)?.pid;
			} catch {
				pid = undefined;
			}
			try {
				deliverStopRequest({ asyncDir: step.importAsyncRoot!.asyncDir, pid, source: "ancestor-stop" });
			} catch {
				// The parent runner's own stopped result is authoritative for the attached step.
			}
		});
		try {
			const imported = await waitForImportedAsyncRoot(step.importAsyncRoot, {
				shouldAbort: () =>
					importTimedOut ||
					importStopped ||
					ctx.timeoutSignal?.aborted === true ||
					ctx.stopSignal?.aborted === true ||
					ctx.skipAcceptance?.() === true,
				timeoutMessage: importStopped || ctx.stopSignal?.aborted === true ? ctx.stopMessage : ctx.timeoutMessage,
			});
			try {
				fs.writeFileSync(ctx.outputFile, imported.output, "utf-8");
			} catch {
				// Output files are observability only for imported roots.
			}
			const stopped = importStopped || imported.stopped === true || ctx.stopSignal?.aborted === true;
			const timedOut =
				!stopped &&
				(importTimedOut ||
					imported.timedOut === true ||
					ctx.timeoutSignal?.aborted === true ||
					ctx.skipAcceptance?.() === true);
			const message = stopped
				? (ctx.stopMessage ?? "Subagent stopped by user.")
				: (ctx.timeoutMessage ?? "Subagent timed out.");
			return {
				agent: imported.agent,
				output: timedOut || stopped ? message : imported.output,
				exitCode: timedOut || stopped ? 1 : imported.exitCode,
				error: timedOut || stopped ? message : imported.error,
				timedOut: timedOut ? true : undefined,
				stopped: stopped ? true : undefined,
				sessionFile: imported.sessionFile,
				intercomTarget: imported.intercomTarget,
				model: imported.model,
				attemptedModels: imported.attemptedModels,
				modelAttempts: imported.modelAttempts,
				receiptUsage: imported.usage,
				usageRequests: imported.usageRequests,
				totalCost: imported.totalCost,
				structuredOutput: timedOut || stopped ? undefined : imported.structuredOutput,
				structuredOutputPath: timedOut || stopped ? undefined : imported.structuredOutputPath,
				structuredOutputSchemaPath: timedOut || stopped ? undefined : imported.structuredOutputSchemaPath,
				acceptance: timedOut || stopped ? undefined : imported.acceptance,
			};
		} finally {
			ctx.registerTimeout?.(undefined);
			ctx.registerStop?.(undefined);
		}
	}

	const effectiveStructuredOutput =
		step.structuredOutput ??
		(step.structuredOutputSchema
			? createStructuredOutputRuntime(
					step.structuredOutputSchema,
					path.join(path.dirname(ctx.outputFile), "structured-output"),
				)
			: undefined);
	const placeholderRegex = new RegExp(ctx.placeholder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
	let task = step.task.replace(placeholderRegex, () => ctx.previousOutput);
	if (ctx.outputs) task = resolveOutputReferences(task, ctx.outputs);
	const taskForCompletionGuard = step.completionTask ?? task;
	if (step.effectiveAcceptance) {
		const acceptancePrompt = formatAcceptancePrompt(step.effectiveAcceptance);
		if (acceptancePrompt) task = `${task}\n${acceptancePrompt}`;
	}
	task = withChainHandoff(task, ctx.handoffToNext === true);
	const sessionEnabled = Boolean(step.sessionFile) || ctx.sessionEnabled;
	const sessionDir = step.sessionFile ? undefined : ctx.sessionDir;

	let artifactPaths: ArtifactPaths | undefined;
	let transcriptWriter: ChildTranscriptWriter | undefined;
	if (ctx.artifactsDir && ctx.artifactConfig?.enabled !== false) {
		const index = ctx.flatStepCount > 1 ? ctx.flatIndex : undefined;
		artifactPaths = getArtifactPaths(ctx.artifactsDir, ctx.id, step.agent, index);
		ensureArtifactsDir(ctx.artifactsDir);
		if (ctx.artifactConfig?.includeInput !== false) {
			writeArtifact(artifactPaths.inputPath, `# Task for ${step.agent}\n\n${task}`);
		}
		if (ctx.artifactConfig?.includeTranscript !== false) {
			transcriptWriter = createChildTranscriptWriter({
				transcriptPath: artifactPaths.transcriptPath,
				source: "async",
				runId: ctx.id,
				agent: step.agent,
				childIndex: ctx.flatIndex,
				cwd: step.cwd ?? ctx.cwd,
			});
		}
	}
	transcriptWriter?.writeInitialUserMessage(task);

	const candidates =
		step.modelCandidates && step.modelCandidates.length > 0
			? step.modelCandidates
			: step.model
				? [step.model]
				: [undefined];
	const attemptedModels: string[] = [];
	const modelAttempts: ModelAttempt[] = [];
	const priorRequestIds = new Set(parseSessionRequests(step.sessionFile ?? sessionDir).map((request) => request.id));
	const attemptNotes: string[] = [];
	const eventsPath = path.join(path.dirname(ctx.outputFile), "events.jsonl");
	let finalResult: RunPiStreamingResult | undefined;
	let finalOutputSnapshot: SingleOutputSnapshot | undefined;
	let completionGuardTriggeredFinal = false;
	let turnBudget = ctx.turnBudget ? initialTurnBudgetState(ctx.turnBudget) : undefined;
	let toolBudget = step.toolBudget ? initialToolBudgetState(step.toolBudget) : undefined;
	let toolBudgetBlocked = false;

	for (let index = 0; index < candidates.length; index++) {
		if (ctx.timeoutSignal?.aborted || ctx.skipAcceptance?.()) break;
		const candidate = candidates[index];
		ctx.onAttemptStart?.({ model: candidate, thinking: resolveEffectiveThinking(candidate, step.thinking) });
		const outputSnapshot = captureSingleOutputSnapshot(step.outputPath);
		if (effectiveStructuredOutput) {
			try {
				if (fs.existsSync(effectiveStructuredOutput.outputPath))
					fs.unlinkSync(effectiveStructuredOutput.outputPath);
			} catch {
				// Missing/stale structured-output files are handled after the child exits.
			}
		}
		const watchdogConfig = resolveWatchdogConfig(step.cwd ?? ctx.cwd);
		const childWatchdog = watchdogConfig.ok
			? resolveChildWatchdogConfig({
					config: watchdogConfig.config,
					agent: step.agent,
					runId: ctx.id,
					childIndex: ctx.flatIndex,
				})
			: undefined;
		const parentPermissionMode = step.parentPermissionMode ?? snapshotParentPermissionMode(step.parentSessionId);
		const childPermission =
			step.permissions === "read-only" || parentPermissionMode === "read-only" ? "read-only" : "full";
		const excludeTools = resolveChildExcludeTools({
			permissions: childPermission,
			fanoutAuthorized: Array.isArray(step.tools) && step.tools.includes("subagent"),
		});
		const { args, env, tempDir, toolDiagnosticPath } = buildPiArgs({
			parentSessionId: step.parentSessionId,
			supervisorSessionId: ctx.supervisorSessionId,
			baseArgs: ["--mode", "json", "-p"],
			task,
			sessionEnabled,
			sessionDir,
			sessionFile: step.sessionFile,
			model: candidate,
			inheritProjectContext: true,
			inheritSkills: false,
			requireReadTool: Boolean(step.skills?.length),
			excludeTools,
			childPermission,
			childId: step.childId ?? step.agent,
			childDescription: step.description ?? step.agent,
			systemPrompt:
				appendTurnBudgetSystemPrompt(
					step.systemPrompt && !step.systemPrompt.includes("You are `") ? step.systemPrompt : "",
					ctx.turnBudget,
				) || undefined,
			systemPromptMode: "append",
			cwd: step.cwd ?? ctx.cwd,
			promptFileStem: step.childId ?? step.agent,
			intercomSessionName: ctx.childIntercomTarget,
			orchestratorIntercomTarget: ctx.orchestratorIntercomTarget,
			runId: ctx.id,
			childAgentName: step.childId ?? step.agent,
			childIndex: ctx.flatIndex,
			parentEventSink: ctx.nestedRoute?.eventSink,
			parentControlInbox: ctx.nestedRoute?.controlInbox,
			parentRootRunId: ctx.nestedRoute?.rootRunId,
			parentCapabilityToken: ctx.nestedRoute?.capabilityToken,
			steerInboxDir: ctx.steerInboxDir,
			steerCapabilityPath: ctx.steerCapabilityPath,
			steerAckDir: ctx.steerAckDir,
			structuredOutput: effectiveStructuredOutput,
			toolBudget: step.toolBudget,
			childWatchdog,
			waitToolEnabled: step.waitToolEnabled,
			parentPermissionMode,
			parentAutoReview: step.parentAutoReview,
		});
		const usageBeforeAttempt = parseSessionUsage(step.sessionFile ?? sessionDir);
		const run = await runPiStreaming(
			args,
			step.cwd ?? ctx.cwd,
			ctx.outputFile,
			env,
			ctx.piPackageRoot,
			ctx.piArgv1,
			step.maxSubagentDepth,
			{ eventsPath, runId: ctx.id, stepIndex: ctx.flatIndex, agent: step.agent },
			ctx.registerInterrupt,
			ctx.onChildEvent,
			transcriptWriter,
			ctx.registerTimeout,
			ctx.timeoutMessage,
			ctx.registerStop,
			ctx.stopMessage,
			ctx.registerTurnBudgetAbort,
			ctx.onWriterProcess,
		);
		const persistedUsage = parseSessionUsage(step.sessionFile ?? sessionDir);
		if (persistedUsage) run.usage = sessionUsageDelta(persistedUsage, usageBeforeAttempt);

		if (run.turnBudget) turnBudget = run.turnBudget;
		else if (ctx.turnBudget) {
			const assistantMessages = run.messages.filter((message) => message.role === "assistant");
			const turnCount = assistantMessages.length;
			const lastAssistantMessage = assistantMessages.at(-1);
			if (turnCount > 0 && turnCount < ctx.turnBudget.maxTurns) {
				turnBudget = { ...ctx.turnBudget, outcome: "within-budget", turnCount };
			} else if (turnCount >= ctx.turnBudget.maxTurns) {
				turnBudget = turnBudgetState(
					ctx.turnBudget,
					turnCount,
					shouldAbortForTurnBudget(
						ctx.turnBudget,
						turnCount,
						lastAssistantMessage ? isTerminalAssistantStop(lastAssistantMessage) : false,
					),
				);
			}
		}
		const toolAvailabilityError =
			run.exitCode === 0 && !run.error ? readChildToolDiagnosticError(toolDiagnosticPath) : undefined;
		cleanupTempDir(tempDir);

		const hiddenError =
			run.exitCode === 0 && !run.error && !toolAvailabilityError ? detectSubagentError(run.messages) : null;
		const missingStructuredOutput = effectiveStructuredOutput
			? !fs.existsSync(effectiveStructuredOutput.outputPath)
			: false;
		const emptyOutputError =
			run.exitCode === 0 &&
			!run.error &&
			!toolAvailabilityError &&
			!hiddenError?.hasError &&
			!run.finalOutput.trim() &&
			(!effectiveStructuredOutput || missingStructuredOutput)
				? "Subagent produced no output (possible model cold-start or empty response)."
				: undefined;
		let structuredOutput: unknown;
		let structuredError: string | undefined;
		if (
			effectiveStructuredOutput &&
			run.exitCode === 0 &&
			!run.error &&
			!toolAvailabilityError &&
			!hiddenError?.hasError &&
			!emptyOutputError
		) {
			const structured = readStructuredOutput({
				schema: effectiveStructuredOutput.schema,
				schemaPath: effectiveStructuredOutput.schemaPath,
				outputPath: effectiveStructuredOutput.outputPath,
			});
			if (structured.error) structuredError = structured.error;
			else structuredOutput = structured.value;
		}
		const completionGuard =
			run.exitCode === 0 &&
			!run.error &&
			!toolAvailabilityError &&
			!hiddenError?.hasError &&
			!emptyOutputError &&
			step.completionGuard !== false
				? evaluateCompletionMutationGuard({
						permissions: childPermission,
						task: taskForCompletionGuard,
						messages: run.messages,
						tools: step.tools,
						mcpDirectTools: step.mcpDirectTools,
					})
				: undefined;
		const completionGuardTriggered = completionGuard?.triggered === true && !run.observedMutationAttempt;
		const completionGuardError = completionGuardTriggered
			? "Subagent completed without making edits for an implementation task.\nIt appears to have returned planning or scratchpad output instead of applying changes."
			: undefined;
		const effectiveExitCode =
			toolAvailabilityError || completionGuardTriggered || structuredError
				? 1
				: hiddenError?.hasError
					? (hiddenError.exitCode ?? 1)
					: emptyOutputError
						? 1
						: run.error && run.exitCode === 0
							? 1
							: run.exitCode;
		const error =
			toolAvailabilityError ??
			completionGuardError ??
			structuredError ??
			(hiddenError?.hasError
				? hiddenError.details
					? `${hiddenError.errorType} failed (exit ${effectiveExitCode}): ${hiddenError.details}`
					: `${hiddenError.errorType} failed with exit code ${effectiveExitCode}`
				: (emptyOutputError ??
					(run.error || (run.exitCode !== 0 && run.stderr.trim() ? run.stderr.trim() : undefined))));
		const attempt: ModelAttempt = {
			model: candidate ?? run.model ?? step.model ?? "default",
			success: effectiveExitCode === 0 && !error,
			exitCode: effectiveExitCode,
			error,
			usage: run.usage,
		};
		modelAttempts.push(attempt);
		if (candidate) attemptedModels.push(candidate);
		completionGuardTriggeredFinal = completionGuardTriggered;
		finalOutputSnapshot = outputSnapshot;
		if (step.toolBudget) {
			const toolMessages = run.messages.filter((message) => message.role === "toolResult");
			const blockedMessage = toolMessages.find((message) =>
				extractTextFromContent(message.content).includes("Tool budget hard limit reached"),
			);
			toolBudgetBlocked = Boolean(blockedMessage);
			toolBudget = toolBudgetState(
				step.toolBudget,
				toolMessages.length,
				blockedMessage ? (blockedMessage as { toolName?: string }).toolName : undefined,
			);
		}
		finalResult = {
			...run,
			exitCode: effectiveExitCode,
			model: candidate ?? run.model,
			error,
			structuredOutput,
		} as RunPiStreamingResult & { structuredOutput?: unknown };
		if (run.turnBudgetExceeded) break;
		if (
			run.stopped ||
			run.timedOut ||
			ctx.timeoutSignal?.aborted ||
			ctx.stopSignal?.aborted ||
			ctx.skipAcceptance?.()
		)
			break;
		if (attempt.success || completionGuardTriggered) break;
		if (!isRetryableModelFailure(error) || index === candidates.length - 1) break;
		attemptNotes.push(formatModelAttemptNote(attempt, candidates[index + 1]));
	}

	const rawOutput = finalResult?.finalOutput ?? "";
	const outputForPersistence = stripAcceptanceReport(rawOutput);
	const resolvedOutput =
		step.outputPath && finalResult?.exitCode === 0
			? resolveSingleOutput(step.outputPath, outputForPersistence, finalOutputSnapshot, ctx.sessionCwd ?? ctx.cwd)
			: { fullOutput: outputForPersistence };
	const output = stripAcceptanceReport(resolvedOutput.fullOutput);
	const outputReference = resolvedOutput.savedPath
		? formatSavedOutputReference(resolvedOutput.savedPath, output)
		: undefined;
	let outputForSummary = output;
	if (attemptNotes.length > 0) {
		outputForSummary = `${attemptNotes.join("\n")}\n\n${outputForSummary}`.trim();
	}
	if (finalResult?.stopped && !outputForSummary.trim()) {
		outputForSummary = ctx.stopMessage ?? "Subagent stopped by user.";
	} else if (!finalResult?.timedOut && !finalResult?.stopped && finalResult?.turnBudgetExceeded && turnBudget) {
		outputForSummary = formatTurnBudgetOutput(
			turnBudgetExceededMessage(turnBudget, turnBudget.turnCount),
			outputForSummary,
		);
	} else if (!finalResult?.timedOut && !finalResult?.stopped && turnBudget?.outcome === "wrap-up-requested") {
		const note = turnBudgetSoftNote(turnBudget, turnBudget.wrapUpRequestedAtTurn ?? turnBudget.turnCount);
		outputForSummary = outputForSummary.trim() ? `${note}\n\n${outputForSummary}` : note;
	}
	const outputForAcceptance = rawOutput;
	const childWrittenOutput = step.outputPath
		? extractChildWrittenOutput(finalResult?.messages, step.outputPath, step.cwd ?? ctx.cwd)
		: undefined;
	const finalizedOutput = finalizeSingleOutput({
		fullOutput: outputForSummary,
		outputPath: step.outputPath,
		outputMode: step.outputMode,
		exitCode: finalResult?.exitCode ?? 1,
		savedPath: resolvedOutput.savedPath,
		outputReference,
		saveError: resolvedOutput.saveError,
	});
	outputForSummary = finalizedOutput.displayOutput;
	const acceptance =
		step.effectiveAcceptance &&
		!finalResult?.stopped &&
		!finalResult?.turnBudgetExceeded &&
		!ctx.timeoutSignal?.aborted &&
		!ctx.stopSignal?.aborted &&
		!ctx.skipAcceptance?.()
			? await evaluateAcceptance({
					acceptance: step.effectiveAcceptance,
					output: outputForAcceptance,
					fileOutput:
						childWrittenOutput !== undefined && step.outputPath
							? {
									content: childWrittenOutput,
									path: step.outputPath,
									authoritative: step.outputMode === "file-only",
								}
							: undefined,
					cwd: step.cwd ?? ctx.cwd,
					signal: combinedAbortSignal([ctx.timeoutSignal, ctx.stopSignal]),
					abortMessage: ctx.stopSignal?.aborted
						? (ctx.stopMessage ?? "Subagent stopped by user.")
						: (ctx.timeoutMessage ?? "Subagent timed out."),
				})
			: undefined;
	const stoppedAfterAcceptance = finalResult?.stopped === true || ctx.stopSignal?.aborted === true;
	const timedOutAfterAcceptance =
		!stoppedAfterAcceptance && (finalResult?.timedOut === true || ctx.timeoutSignal?.aborted === true);
	const turnBudgetExceeded = finalResult?.turnBudgetExceeded === true;
	const effectiveAcceptance = step.effectiveAcceptance
		? stoppedAfterAcceptance
			? buildSkippedAcceptanceLedger(step.effectiveAcceptance, {
					id: "stopped",
					message: "Acceptance was not evaluated because the subagent was stopped.",
				})
			: timedOutAfterAcceptance
				? buildSkippedAcceptanceLedger(step.effectiveAcceptance, {
						id: "timeout",
						message: "Acceptance was not evaluated because the subagent timed out.",
					})
				: turnBudgetExceeded
					? buildSkippedAcceptanceLedger(step.effectiveAcceptance, {
							id: "turn-budget",
							message: "Acceptance was not evaluated because the subagent exceeded its turn budget.",
						})
					: acceptance
		: undefined;
	const acceptanceFailure = effectiveAcceptance ? acceptanceFailureMessage(effectiveAcceptance) : undefined;
	const acceptanceCanFailRun =
		acceptanceFailure &&
		effectiveAcceptance?.explicit &&
		(finalResult?.exitCode ?? 1) === 0 &&
		!finalResult?.interrupted &&
		!timedOutAfterAcceptance &&
		!stoppedAfterAcceptance &&
		!turnBudgetExceeded;
	const effectiveFinalExitCode =
		timedOutAfterAcceptance || stoppedAfterAcceptance || turnBudgetExceeded
			? 1
			: acceptanceCanFailRun
				? 1
				: (finalResult?.exitCode ?? 1);
	const effectiveFinalError = stoppedAfterAcceptance
		? (ctx.stopMessage ?? "Subagent stopped by user.")
		: timedOutAfterAcceptance
			? (ctx.timeoutMessage ?? "Subagent timed out.")
			: turnBudgetExceeded
				? (finalResult?.error ??
					(turnBudget
						? turnBudgetExceededMessage(turnBudget, turnBudget.turnCount)
						: "Subagent exceeded turn budget."))
				: acceptanceCanFailRun
					? finalResult?.error
						? `${finalResult.error}\n${acceptanceFailure}`
						: acceptanceFailure
					: finalResult?.error;

	if (artifactPaths && ctx.artifactConfig?.enabled !== false) {
		if (ctx.artifactConfig?.includeOutput !== false) {
			writeArtifact(artifactPaths.outputPath, output);
		}
		if (ctx.artifactConfig?.includeMetadata !== false) {
			fs.writeFileSync(
				artifactPaths.metadataPath,
				JSON.stringify(
					{
						runId: ctx.id,
						agent: step.agent,
						task,
						exitCode: effectiveFinalExitCode,
						model: finalResult?.model,
						attemptedModels: attemptedModels.length > 0 ? attemptedModels : undefined,
						modelAttempts,
						error: effectiveFinalError,
						acceptance: effectiveAcceptance,
						...(transcriptWriter ? { transcriptPath: artifactPaths.transcriptPath } : {}),
						transcriptError: transcriptWriter?.getError(),
						skills: step.skills,
						timestamp: Date.now(),
					},
					null,
					2,
				),
				{ encoding: "utf-8", mode: 0o600 },
			);
		}
	}

	const usageRequests = parseSessionRequests(step.sessionFile ?? sessionDir).filter(
		(request) => Boolean(step.sessionFile) || !priorRequestIds.has(request.id),
	);
	return {
		childId: step.childId,
		description: step.description,
		permissions: step.permissions,
		agent: step.agent,
		output: outputForSummary,
		exitCode: effectiveFinalExitCode,
		error: effectiveFinalError,
		protocolError: finalResult?.protocolError,
		sessionFile: step.sessionFile ?? (sessionDir ? (findLatestSessionFile(sessionDir) ?? undefined) : undefined),
		receiptUsage: step.sessionFile ? (parseSessionUsage(step.sessionFile) ?? undefined) : undefined,
		usageRequests: usageRequests.length > 0 ? usageRequests : undefined,
		intercomTarget: ctx.childIntercomTarget,
		model: finalResult?.model,
		attemptedModels: attemptedModels.length > 0 ? attemptedModels : undefined,
		modelAttempts,
		totalCost: costSummaryFromAttempts(modelAttempts),
		artifactPaths,
		transcriptPath: transcriptWriter ? artifactPaths?.transcriptPath : undefined,
		transcriptError: transcriptWriter?.getError(),
		interrupted:
			timedOutAfterAcceptance || stoppedAfterAcceptance || turnBudgetExceeded ? false : finalResult?.interrupted,
		timedOut: timedOutAfterAcceptance ? true : finalResult?.timedOut,
		stopped: stoppedAfterAcceptance ? true : finalResult?.stopped,
		turnBudget,
		turnBudgetExceeded: turnBudgetExceeded || undefined,
		wrapUpRequested:
			finalResult?.wrapUpRequested || turnBudget?.outcome === "wrap-up-requested" || turnBudgetExceeded || undefined,
		toolBudget,
		toolBudgetBlocked: toolBudgetBlocked || undefined,
		completionGuardTriggered: completionGuardTriggeredFinal,
		structuredOutput:
			timedOutAfterAcceptance || stoppedAfterAcceptance || turnBudgetExceeded
				? undefined
				: (finalResult as (RunPiStreamingResult & { structuredOutput?: unknown }) | undefined)?.structuredOutput,
		structuredOutputPath:
			timedOutAfterAcceptance || stoppedAfterAcceptance || turnBudgetExceeded
				? undefined
				: effectiveStructuredOutput?.outputPath,
		structuredOutputSchemaPath:
			timedOutAfterAcceptance || stoppedAfterAcceptance || turnBudgetExceeded
				? undefined
				: effectiveStructuredOutput?.schemaPath,
		acceptance: effectiveAcceptance,
		watchdog: finalResult?.watchdog,
	};
}

export function combinedAbortSignal(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const activeSignals = signals.filter((signal): signal is AbortSignal => Boolean(signal));
	if (activeSignals.length === 0) return undefined;
	if (activeSignals.length === 1) return activeSignals[0];
	const controller = new AbortController();
	const abort = (): void => controller.abort();
	for (const signal of activeSignals) {
		if (signal.aborted) {
			abort();
			break;
		}
		signal.addEventListener("abort", abort, { once: true });
	}
	return controller.signal;
}
