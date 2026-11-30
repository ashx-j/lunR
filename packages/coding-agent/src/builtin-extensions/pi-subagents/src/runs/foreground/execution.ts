import { parseSessionRequests, parseSessionUsage, sessionUsageDelta } from "../../shared/session-tokens.ts";
/**
 * Core execution logic for running subagents
 */

import { existsSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import type { ChildSpec } from "../../shared/types.ts";
import { childRowLabel } from "../../shared/types.ts";
import { ensureArtifactsDir, getArtifactPaths, writeArtifact, writeMetadata } from "../../shared/artifacts.ts";
import { createChildTranscriptWriter, type ChildTranscriptWriter } from "../../shared/child-transcript.ts";
import {
	type ArtifactPaths,
	type ModelAttempt,
	type RunSyncOptions,
	type SingleResult,
	type Usage,
	DEFAULT_MAX_OUTPUT,
	type AcceptanceLedger,
	type ResolvedAcceptanceConfig,
	truncateOutput,
} from "../../shared/types.ts";
import { buildSkillInjection, resolveSkillsWithFallback } from "../../agents/skills.ts";
import { normalizeSkillInput } from "../../agents/skills.ts";
import { cleanupTempDir } from "../shared/pi-args.ts";
import {
	READ_ONLY_WRITE_SPAWN_ERROR,
	resolveChildPermissions,
	snapshotParentPermissionMode,
} from "../../../../../core/subagent-permission-inherit.ts";
import {
	captureSingleOutputSnapshot,
	extractChildWrittenOutput,
	injectOutputPathSystemPrompt,
	outputTargetError,
	validateFileOnlyOutputMode,
} from "../shared/single-output.ts";
import { buildModelCandidates, formatModelAttemptNote, isRetryableModelFailure } from "../shared/model-fallback.ts";
import {
	acceptanceFailureMessage,
	buildSkippedAcceptanceLedger,
	evaluateAcceptance,
	formatAcceptancePrompt,
	resolveEffectiveAcceptance,
	stripAcceptanceReport,
} from "../shared/acceptance.ts";
import {
	type AttemptShared,
	acceptanceOutputByResult,
	artifactOutputByResult,
	createAttemptState,
	emptyUsage,
} from "./attempt-state.ts";
import { runChildProcess } from "./attempt-process.ts";
import { finalizeAttempt } from "./attempt-finalize.ts";

function sumUsage(target: Required<Usage>, source: Usage): void {
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.cost += source.cost;
	target.turns += source.turns;
	target.unknownRequests += source.unknownRequests ?? 0;
	target.partialRequests += source.partialRequests ?? 0;
	target.unknownCosts += source.unknownCosts ?? 0;
}

function buildPendingAcceptanceLedger(acceptance: ResolvedAcceptanceConfig): AcceptanceLedger {
	return {
		status: "pending",
		explicit: acceptance.explicit,
		effectiveAcceptance: acceptance,
		inferredReason: acceptance.inferredReason,
		criteria: acceptance.criteria,
		runtimeChecks: [],
		verifyRuns: [],
	};
}

function stripAcceptanceReportsFromMessages(messages: Message[] | undefined): void {
	for (const message of messages ?? []) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type === "text" && "text" in part && typeof part.text === "string") {
				part.text = stripAcceptanceReport(part.text);
			}
		}
	}
}

/**
 * Runs one model attempt of a foreground child: builds its state, runs the child process to exit and
 * finalizes the result. The phases live in the sibling attempt-*.ts files.
 */
async function runSingleAttempt(
	runtimeCwd: string,
	spec: ChildSpec,
	task: string,
	model: string | undefined,
	options: RunSyncOptions,
	shared: AttemptShared,
): Promise<SingleResult> {
	const attempt = createAttemptState(runtimeCwd, spec, task, model, options, shared);
	const { result, progress, attemptTimeout, tempDir } = attempt;
	if (attemptTimeout?.remainingMs === 0) {
		cleanupTempDir(tempDir);
		result.exitCode = 1;
		result.timedOut = true;
		result.error = attemptTimeout.message;
		result.finalOutput = attemptTimeout.message;
		progress.status = "failed";
		progress.error = attemptTimeout.message;
		result.progressSummary = {
			toolCount: progress.toolCount,
			tokens: progress.tokens,
			durationMs: progress.durationMs,
		};
		return result;
	}
	const exitCode = await runChildProcess(attempt);
	return finalizeAttempt(attempt, exitCode);
}

/**
 * Run a subagent synchronously (blocking until complete)
 */
export async function runSync(runtimeCwd: string, spec: ChildSpec, options: RunSyncOptions): Promise<SingleResult> {
	const task = spec.task;
	const label = childRowLabel(spec);
	const parentMode = snapshotParentPermissionMode(options.parentSessionId);
	const resolvedPermissions = resolveChildPermissions(parentMode, spec.requestedPermissions);
	if (!resolvedPermissions.ok) {
		const error = resolvedPermissions.error || READ_ONLY_WRITE_SPAWN_ERROR;
		return {
			childId: spec.childId,
			description: spec.description,
			permissions: spec.effectivePermissions,
			agent: spec.description,
			task,
			exitCode: 1,
			messages: [],
			usage: emptyUsage(),
			error,
		};
	}
	const outputModeValidationError =
		validateFileOnlyOutputMode(options.outputMode, options.outputPath, `Single run (${label})`) ??
		outputTargetError(options.outputPath, runtimeCwd);
	if (outputModeValidationError) {
		return {
			childId: spec.childId,
			description: spec.description,
			permissions: spec.effectivePermissions,
			agent: spec.description,
			task,
			exitCode: 1,
			messages: [],
			usage: emptyUsage(),
			outputMode: options.outputMode,
			error: outputModeValidationError,
		};
	}

	const effectiveAcceptance = resolveEffectiveAcceptance({
		explicit: options.acceptance ?? spec.acceptance,
		permissions: spec.effectivePermissions,
		task,
		mode: options.acceptanceContext?.mode ?? "single",
		async: options.acceptanceContext?.async,
		dynamic: options.acceptanceContext?.dynamic,
		dynamicGroup: options.acceptanceContext?.dynamicGroup,
	});
	const acceptancePrompt = formatAcceptancePrompt(effectiveAcceptance);
	const taskWithAcceptance = acceptancePrompt ? `${task}\n${acceptancePrompt}` : task;
	const sessionEnabled = Boolean(options.sessionFile || options.sessionDir);
	const skillNames = options.skills ?? (spec.skill === false ? [] : normalizeSkillInput(spec.skill) || []);
	const skillCwd = options.cwd ?? spec.cwd ?? runtimeCwd;
	const { resolved: resolvedSkills, missing: missingSkills } = resolveSkillsWithFallback(
		skillNames,
		skillCwd,
		runtimeCwd,
		undefined,
		skillCwd,
	);
	if (skillNames.some((skill) => skill.trim() === "pi-subagents") && missingSkills.includes("pi-subagents")) {
		return {
			childId: spec.childId,
			description: spec.description,
			permissions: spec.effectivePermissions,
			agent: spec.description,
			task,
			exitCode: 1,
			messages: [],
			usage: emptyUsage(),
			error: "Skills not found: pi-subagents",
		};
	}
	let systemPrompt = "";
	if (resolvedSkills.length > 0) {
		systemPrompt = buildSkillInjection(resolvedSkills);
	}
	systemPrompt = injectOutputPathSystemPrompt(systemPrompt, options.outputPath, {
		tools: spec.effectivePermissions === "read-only" ? ["read", "grep", "find", "ls", "bash"] : undefined,
	});

	const candidates = buildModelCandidates(
		options.modelOverride ?? spec.model,
		undefined,
		options.availableModels,
		options.preferredModelProvider,
		{ scope: options.modelScope },
	);
	const attemptedModels: string[] = [];
	const modelAttempts: ModelAttempt[] = [];
	const aggregateUsage = emptyUsage();
	const attemptNotes: string[] = [];
	let totalToolCount = 0;
	let totalDurationMs = 0;

	let artifactPathsResult: ArtifactPaths | undefined;
	let jsonlPath: string | undefined;
	let transcriptWriter: ChildTranscriptWriter | undefined;
	if (options.artifactsDir && options.artifactConfig?.enabled !== false) {
		artifactPathsResult = getArtifactPaths(options.artifactsDir, options.runId, spec.childId, options.index);
		ensureArtifactsDir(options.artifactsDir);
		if (options.artifactConfig?.includeInput !== false) {
			writeArtifact(artifactPathsResult.inputPath, `# Task for ${label}\n\n${taskWithAcceptance}`);
		}
		if (options.artifactConfig?.includeJsonl !== false) {
			jsonlPath = artifactPathsResult.jsonlPath;
		}
		if (options.artifactConfig?.includeTranscript !== false) {
			transcriptWriter = createChildTranscriptWriter({
				transcriptPath: artifactPathsResult.transcriptPath,
				source: "foreground",
				runId: options.runId,
				agent: spec.childId,
				childIndex: options.index,
				cwd: options.cwd ?? runtimeCwd,
			});
			transcriptWriter.writeInitialUserMessage(taskWithAcceptance);
		}
	}

	const persistResultMetadata = (target: SingleResult): void => {
		if (
			!artifactPathsResult ||
			options.artifactConfig?.enabled === false ||
			options.artifactConfig?.includeMetadata === false
		)
			return;
		writeMetadata(artifactPathsResult.metadataPath, {
			runId: options.runId,
			childId: spec.childId,
			description: spec.description,
			permissions: spec.effectivePermissions,
			task,
			exitCode: target.exitCode,
			usage: target.usage,
			model: target.model,
			attemptedModels: target.attemptedModels,
			modelAttempts: target.modelAttempts,
			durationMs: target.progressSummary?.durationMs,
			toolCount: target.progressSummary?.toolCount,
			error: target.error,
			acceptance: target.acceptance,
			...(transcriptWriter ? { transcriptPath: artifactPathsResult.transcriptPath } : {}),
			transcriptError: target.transcriptError,
			skills: target.skills,
			skillsWarning: target.skillsWarning,
			timestamp: Date.now(),
		});
	};

	const detachedAwareOptions: RunSyncOptions = options.onDetachedExit
		? {
				...options,
				onDetachedExit: (recoveredResult) => {
					void (async () => {
						const childWrittenOutput = options.outputPath
							? extractChildWrittenOutput(
									recoveredResult.messages,
									options.outputPath,
									options.cwd ?? runtimeCwd,
								)
							: undefined;
						recoveredResult.acceptance = await evaluateAcceptance({
							acceptance: effectiveAcceptance,
							output: acceptanceOutputByResult.get(recoveredResult) ?? recoveredResult.finalOutput ?? "",
							fileOutput:
								childWrittenOutput !== undefined && options.outputPath
									? {
											content: childWrittenOutput,
											path: options.outputPath,
											authoritative: options.outputMode === "file-only",
										}
									: undefined,
							cwd: options.cwd ?? runtimeCwd,
						});
						const acceptanceFailure = acceptanceFailureMessage(recoveredResult.acceptance);
						stripAcceptanceReportsFromMessages(recoveredResult.messages);
						if (acceptanceFailure && recoveredResult.acceptance.explicit && recoveredResult.exitCode === 0) {
							recoveredResult.exitCode = 1;
							recoveredResult.error = recoveredResult.error
								? `${recoveredResult.error}\n${acceptanceFailure}`
								: acceptanceFailure;
							if (recoveredResult.progress) {
								recoveredResult.progress.status = "failed";
								recoveredResult.progress.error = recoveredResult.error;
							}
						}
						persistResultMetadata(recoveredResult);
						options.onDetachedExit?.(recoveredResult);
					})().catch((error) => {
						const message = error instanceof Error ? error.message : String(error);
						recoveredResult.exitCode = 1;
						recoveredResult.error = recoveredResult.error
							? `${recoveredResult.error}\nAcceptance evaluation failed: ${message}`
							: `Acceptance evaluation failed: ${message}`;
						options.onDetachedExit?.(recoveredResult);
					});
				},
			}
		: options;

	const priorRequestIds = new Set(
		parseSessionRequests(options.sessionFile ?? options.sessionDir).map((request) => request.id),
	);
	let lastResult: SingleResult | undefined;
	const modelsToTry = candidates.length > 0 ? candidates : [undefined];
	for (let i = 0; i < modelsToTry.length; i++) {
		const candidate = modelsToTry[i];
		const outputSnapshot = captureSingleOutputSnapshot(options.outputPath);
		const usageBeforeAttempt = parseSessionUsage(options.sessionFile ?? options.sessionDir);
		const result = await runSingleAttempt(runtimeCwd, spec, taskWithAcceptance, candidate, detachedAwareOptions, {
			sessionEnabled,
			systemPrompt,
			resolvedSkillNames: resolvedSkills.length > 0 ? resolvedSkills.map((skill) => skill.name) : undefined,
			skillsWarning: missingSkills.length > 0 ? `Skills not found: ${missingSkills.join(", ")}` : undefined,
			jsonlPath,
			artifactPaths: artifactPathsResult,
			transcriptWriter,
			attemptNotes,
			outputSnapshot,
			originalTask: task,
		});
		const persistedUsage = parseSessionUsage(options.sessionFile ?? options.sessionDir ?? result.sessionFile);
		if (persistedUsage) result.usage = sessionUsageDelta(persistedUsage, usageBeforeAttempt);
		lastResult = result;
		if (result.model) attemptedModels.push(result.model);
		else if (candidate) attemptedModels.push(candidate);
		sumUsage(aggregateUsage, result.usage);
		totalToolCount += result.progressSummary?.toolCount ?? 0;
		totalDurationMs += result.progressSummary?.durationMs ?? 0;
		const attemptSucceeded = result.exitCode === 0 && !result.error;
		const attempt: ModelAttempt = {
			model: result.model ?? candidate ?? spec.model ?? "default",
			success: attemptSucceeded,
			exitCode: result.exitCode,
			error: result.error,
			usage: { ...result.usage },
		};
		modelAttempts.push(attempt);
		if (result.detached || result.timedOut || result.turnBudgetExceeded) {
			break;
		}
		if (attemptSucceeded) {
			break;
		}
		if (!isRetryableModelFailure(result.error) || i === modelsToTry.length - 1) {
			break;
		}
		attemptNotes.push(formatModelAttemptNote(attempt, modelsToTry[i + 1]));
	}

	const result =
		lastResult ??
		({
			childId: spec.childId,
			description: spec.description,
			permissions: spec.effectivePermissions,
			agent: spec.description,
			task,
			exitCode: 1,
			messages: [],
			usage: emptyUsage(),
			error: "Subagent did not produce a result.",
		} satisfies SingleResult);

	const cumulativeResumeUsage = options.sessionFile ? parseSessionUsage(options.sessionFile) : null;
	result.usage = cumulativeResumeUsage ?? aggregateUsage;
	result.usageRequests = parseSessionRequests(options.sessionFile ?? options.sessionDir ?? result.sessionFile).filter(
		(request) => Boolean(options.sessionFile) || !priorRequestIds.has(request.id),
	);
	if (result.usageRequests.length === 0) result.usageRequests = undefined;
	result.attemptedModels = attemptedModels.length > 0 ? attemptedModels : undefined;
	result.modelAttempts = modelAttempts.length > 0 ? modelAttempts : undefined;
	result.progressSummary = {
		toolCount: totalToolCount,
		tokens: result.usage.input + result.usage.output + result.usage.cacheRead + result.usage.cacheWrite,
		durationMs: totalDurationMs,
	};
	if (attemptNotes.length > 0 && result.progress) {
		result.progress.recentOutput = [...attemptNotes, ...result.progress.recentOutput];
		if (result.progress.recentOutput.length > 50) {
			result.progress.recentOutput.splice(50);
		}
	}

	if (transcriptWriter) result.transcriptPath = artifactPathsResult?.transcriptPath;
	if (transcriptWriter?.getError()) result.transcriptError = transcriptWriter.getError();

	if (artifactPathsResult && options.artifactConfig?.enabled !== false) {
		result.artifactPaths = artifactPathsResult;
		if (options.artifactConfig?.includeOutput !== false) {
			writeArtifact(artifactPathsResult.outputPath, artifactOutputByResult.get(result) ?? result.finalOutput ?? "");
		}
		if (options.maxOutput) {
			const config = { ...DEFAULT_MAX_OUTPUT, ...options.maxOutput };
			const truncationResult = truncateOutput(result.finalOutput ?? "", config, artifactPathsResult.outputPath);
			if (truncationResult.truncated) result.truncation = truncationResult;
		}
	} else if (options.maxOutput) {
		const config = { ...DEFAULT_MAX_OUTPUT, ...options.maxOutput };
		const truncationResult = truncateOutput(result.finalOutput ?? "", config);
		if (truncationResult.truncated) result.truncation = truncationResult;
	}

	if (options.sessionFile && (existsSync(options.sessionFile) || result.messages?.length)) {
		result.sessionFile = options.sessionFile;
	}

	const childWrittenOutput = options.outputPath
		? extractChildWrittenOutput(result.messages, options.outputPath, options.cwd ?? runtimeCwd)
		: undefined;
	if (result.detached) {
		result.acceptance = buildPendingAcceptanceLedger(effectiveAcceptance);
	} else if (result.stopped) {
		result.acceptance = buildSkippedAcceptanceLedger(effectiveAcceptance, {
			id: "stopped",
			message: "Acceptance was not evaluated because the subagent was stopped.",
		});
	} else if (result.timedOut) {
		result.acceptance = buildSkippedAcceptanceLedger(effectiveAcceptance, {
			id: "timeout",
			message: "Acceptance was not evaluated because the subagent timed out.",
		});
	} else if (result.turnBudgetExceeded) {
		result.acceptance = buildSkippedAcceptanceLedger(effectiveAcceptance, {
			id: "turn-budget",
			message: "Acceptance was not evaluated because the subagent exceeded its turn budget.",
		});
	} else {
		result.acceptance = await evaluateAcceptance({
			acceptance: effectiveAcceptance,
			output: acceptanceOutputByResult.get(result) ?? result.finalOutput ?? "",
			fileOutput:
				childWrittenOutput !== undefined && options.outputPath
					? {
							content: childWrittenOutput,
							path: options.outputPath,
							authoritative: options.outputMode === "file-only",
						}
					: undefined,
			cwd: options.cwd ?? runtimeCwd,
		});
	}
	const acceptanceFailure = acceptanceFailureMessage(result.acceptance);
	stripAcceptanceReportsFromMessages(result.messages);
	if (
		acceptanceFailure &&
		result.acceptance.explicit &&
		result.exitCode === 0 &&
		!result.detached &&
		!result.interrupted &&
		!result.timedOut
	) {
		result.exitCode = 1;
		result.error = result.error ? `${result.error}\n${acceptanceFailure}` : acceptanceFailure;
		if (result.progress) {
			result.progress.status = "failed";
			result.progress.error = result.error;
		}
	}
	persistResultMetadata(result);

	return result;
}
