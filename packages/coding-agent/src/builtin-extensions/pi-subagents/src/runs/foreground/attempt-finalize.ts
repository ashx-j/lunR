// Turns a foreground model attempt's exit into its result: the interrupt and detach outcomes, error and
// empty-output checks, structured output, the completion guard, the output file and the final update.
// Also builds the late result of a child that exited after it detached for intercom.
import { existsSync } from "node:fs";
import { writeArtifact } from "../../shared/artifacts.ts";
import type { SingleResult } from "../../shared/types.ts";
import { detectSubagentError, getFinalOutput } from "../../shared/utils.ts";
import { stripAcceptanceReport } from "../shared/acceptance.ts";
import { evaluateCompletionMutationGuard } from "../shared/completion-guard.ts";
import { formatSavedOutputReference, resolveSingleOutput } from "../shared/single-output.ts";
import { readStructuredOutput } from "../shared/structured-output.ts";
import { buildControlEvent } from "../shared/subagent-control.ts";
import { formatTurnBudgetOutput, turnBudgetExceededMessage, turnBudgetSoftNote } from "../shared/turn-budget.ts";
import {
	type AttemptState,
	acceptanceOutputByResult,
	artifactOutputByResult,
	emitControlEvent,
	formatTimeoutMessage,
	snapshotProgress,
	snapshotResult,
} from "./attempt-state.ts";

/** Reports the result of a child that detached for intercom and has now exited, through `options.onDetachedExit`. */
export function recoverDetachedResult(attempt: AttemptState, finalCode: number, closeError: string | undefined): void {
	const { options, shared, runtimeCwd, result, progress, startTime } = attempt;
	const recoveredProgress = snapshotProgress(progress);
	const recoveredResult = snapshotResult(result, recoveredProgress);
	if (!recoveredResult.error && closeError) recoveredResult.error = closeError;
	recoveredResult.exitCode = recoveredResult.error && finalCode === 0 ? 1 : finalCode;
	recoveredProgress.status = recoveredResult.exitCode === 0 ? "completed" : "failed";
	recoveredProgress.durationMs = Date.now() - startTime;
	if (recoveredResult.error) recoveredProgress.error = recoveredResult.error;
	recoveredResult.progressSummary = {
		toolCount: recoveredProgress.toolCount,
		tokens: recoveredProgress.tokens,
		durationMs: recoveredProgress.durationMs,
	};
	const acceptanceOutput =
		getFinalOutput(recoveredResult.messages ?? []).trim() ||
		recoveredResult.error ||
		recoveredResult.finalOutput ||
		"Detached child exited without final output.";
	acceptanceOutputByResult.set(recoveredResult, acceptanceOutput);
	let fullOutput = stripAcceptanceReport(acceptanceOutput);
	fullOutput =
		fullOutput.trim() ||
		recoveredResult.error ||
		recoveredResult.finalOutput ||
		"Detached child exited without final output.";
	recoveredResult.outputMode = options.outputMode ?? "inline";
	if (options.outputPath && recoveredResult.exitCode === 0) {
		const resolvedOutput = resolveSingleOutput(options.outputPath, fullOutput, shared.outputSnapshot, runtimeCwd);
		fullOutput = stripAcceptanceReport(resolvedOutput.fullOutput);
		recoveredResult.savedOutputPath = resolvedOutput.savedPath;
		recoveredResult.outputSaveError = resolvedOutput.saveError;
		if (resolvedOutput.savedPath) {
			recoveredResult.outputReference = formatSavedOutputReference(resolvedOutput.savedPath, fullOutput);
		} else {
			recoveredResult.exitCode = 1;
			recoveredResult.error = `Output file was not finalized after detached child exit: ${resolvedOutput.saveError ?? options.outputPath}`;
			recoveredProgress.status = "failed";
			recoveredProgress.error = recoveredResult.error;
		}
	}
	recoveredResult.finalOutput =
		options.outputMode === "file-only" && recoveredResult.savedOutputPath && recoveredResult.outputReference
			? recoveredResult.outputReference.message
			: fullOutput;
	if (
		recoveredResult.artifactPaths &&
		options.artifactConfig?.enabled !== false &&
		options.artifactConfig?.includeOutput !== false
	) {
		try {
			writeArtifact(recoveredResult.artifactPaths.outputPath, fullOutput);
		} catch {
			// Detached children may outlive test/temp cleanup; recovered status is best-effort.
		}
	}
	options.onDetachedExit?.(recoveredResult);
}

/** Classifies the attempt by `exitCode` and the child's output, then sends the final progress update. */
export function finalizeAttempt(attempt: AttemptState, exitCode: number): SingleResult {
	const { options, spec, task, shared, runtimeCwd, result, progress, startTime, allControlEvents } = attempt;
	result.exitCode = exitCode;
	if (attempt.interruptedByControl) {
		result.exitCode = 0;
		result.interrupted = true;
		result.error = undefined;
		result.finalOutput = result.finalOutput || "Interrupted. Waiting for explicit next action.";
		result.controlEvents = allControlEvents.length ? allControlEvents : undefined;
		progress.activityState = undefined;
		progress.durationMs = Date.now() - startTime;
		result.progressSummary = {
			toolCount: progress.toolCount,
			tokens: progress.tokens,
			durationMs: progress.durationMs,
		};
		return result;
	}
	if (result.detached) {
		result.exitCode = -2;
		result.finalOutput = "Detached for intercom coordination before task completion.";
		result.outputMode = options.outputMode ?? "inline";
		if (options.outputPath) {
			result.outputSaveError =
				"Output file was not finalized because the subagent detached for intercom coordination.";
		}
		return result;
	}

	if (result.error && result.exitCode === 0) {
		result.exitCode = 1;
	}
	if (result.exitCode === 0 && !result.error) {
		const errInfo = detectSubagentError(result.messages);
		if (errInfo.hasError) {
			result.exitCode = errInfo.exitCode ?? 1;
			result.error = errInfo.details
				? `${errInfo.errorType} failed (exit ${errInfo.exitCode}): ${errInfo.details}`
				: `${errInfo.errorType} failed with exit code ${errInfo.exitCode}`;
		}
	}
	if (result.exitCode === 0 && !result.error) {
		const finalText = getFinalOutput(result.messages);
		const missingStructuredOutput = options.structuredOutput
			? !existsSync(options.structuredOutput.outputPath)
			: false;
		if (!finalText?.trim() && (!options.structuredOutput || missingStructuredOutput)) {
			result.exitCode = 1;
			result.error = "Subagent produced no output (possible model cold-start or empty response).";
		}
	}
	if (options.structuredOutput && result.exitCode === 0 && !result.error) {
		const structured = readStructuredOutput({
			schema: options.structuredOutput.schema,
			schemaPath: options.structuredOutput.schemaPath,
			outputPath: options.structuredOutput.outputPath,
		});
		result.structuredOutputSchemaPath = options.structuredOutput.schemaPath;
		result.structuredOutputPath = options.structuredOutput.outputPath;
		if (structured.error) {
			result.exitCode = 1;
			result.error = structured.error;
		} else {
			result.structuredOutput = structured.value;
		}
	}

	progress.status = result.exitCode === 0 ? "completed" : "failed";
	progress.durationMs = Date.now() - startTime;
	if (result.error) {
		progress.error = result.error;
		if (progress.currentTool) {
			progress.failedTool = progress.currentTool;
		}
	}

	result.progressSummary = {
		toolCount: progress.toolCount,
		tokens: progress.tokens,
		durationMs: progress.durationMs,
	};

	const acceptanceOutput = getFinalOutput(result.messages);
	let fullOutput = stripAcceptanceReport(acceptanceOutput);
	if (result.timedOut) {
		const timeoutMessage = formatTimeoutMessage(options.timeoutMs ?? 0);
		fullOutput = fullOutput.trim()
			? `${timeoutMessage}\n\nPartial output before timeout:\n${fullOutput}`
			: timeoutMessage;
	} else if (result.turnBudgetExceeded && result.turnBudget) {
		fullOutput = formatTurnBudgetOutput(
			turnBudgetExceededMessage(result.turnBudget, result.turnBudget.turnCount),
			fullOutput,
		);
	} else if (result.wrapUpRequested && result.turnBudget?.outcome === "wrap-up-requested") {
		const note = turnBudgetSoftNote(
			result.turnBudget,
			result.turnBudget.wrapUpRequestedAtTurn ?? result.turnBudget.turnCount,
		);
		fullOutput = fullOutput.trim() ? `${note}\n\n${fullOutput}` : note;
	}
	const completionGuard =
		result.exitCode === 0 && !result.error
			? evaluateCompletionMutationGuard({
					permissions: spec.effectivePermissions,
					task: shared.originalTask ?? task,
					messages: result.messages,
					tools: spec.effectivePermissions === "read-only" ? ["read", "grep", "find", "ls", "bash"] : undefined,
				})
			: undefined;
	if (completionGuard?.triggered && !attempt.observedMutationAttempt) {
		result.exitCode = 1;
		result.error =
			"Subagent completed without making edits for an implementation task.\nIt appears to have returned planning or scratchpad output instead of applying changes.";
		progress.status = "failed";
		progress.error = result.error;
		emitControlEvent(
			attempt,
			buildControlEvent({
				from: progress.activityState,
				to: "needs_attention",
				runId: options.runId ?? spec.childId,
				agent: spec.description,
				index: options.index,
				ts: Date.now(),
				message: `${spec.description} completed without making edits for an implementation task`,
				reason: "completion_guard",
			}),
		);
	}
	if (options.outputPath && result.exitCode === 0) {
		const resolvedOutput = resolveSingleOutput(options.outputPath, fullOutput, shared.outputSnapshot, runtimeCwd);
		fullOutput = stripAcceptanceReport(resolvedOutput.fullOutput);
		result.savedOutputPath = resolvedOutput.savedPath;
		result.outputSaveError = resolvedOutput.saveError;
		if (resolvedOutput.savedPath) {
			result.outputReference = formatSavedOutputReference(resolvedOutput.savedPath, fullOutput);
		}
	}
	artifactOutputByResult.set(result, fullOutput);
	acceptanceOutputByResult.set(result, acceptanceOutput);
	result.outputMode = options.outputMode ?? "inline";
	result.finalOutput =
		options.outputMode === "file-only" && result.savedOutputPath && result.outputReference
			? result.outputReference.message
			: fullOutput;
	result.controlEvents = allControlEvents.length ? allControlEvents : undefined;
	if (options.onUpdate) {
		const finalText = result.finalOutput || result.error || "(no output)";
		const progressSnapshot = snapshotProgress(progress);
		const resultSnapshot = snapshotResult(result, progressSnapshot);
		options.onUpdate({
			content: [{ type: "text", text: finalText }],
			details: {
				mode: "single",
				results: [resultSnapshot],
				progress: [progressSnapshot],
				controlEvents: allControlEvents.length ? allControlEvents : undefined,
			},
		});
	}
	return result;
}
