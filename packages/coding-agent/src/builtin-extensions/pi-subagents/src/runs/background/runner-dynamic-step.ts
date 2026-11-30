// Runs a dynamic fanout step of a background run: materializes one task per collected item, runs them in parallel and collects their results.
import * as path from "node:path";
import { steerAcksDir, steerCapabilityPath, stepSteerInboxDir } from "./control-channel.ts";
import { injectOutputPathSystemPrompt, injectSingleOutputInstruction } from "../shared/single-output.ts";
import {
	type BuiltRunnerSubagentStep as SubagentStep,
	type BuiltRunnerStep as RunnerStep,
	mapConcurrent,
	aggregateParallelOutputs,
	MAX_PARALLEL_CONCURRENCY,
} from "../shared/parallel-utils.ts";
import { applyThinkingSuffix } from "../shared/pi-args.ts";
import {
	collectDynamicResults,
	DynamicFanoutError,
	materializeDynamicParallelStep,
	validateDynamicCollection,
} from "../shared/dynamic-fanout.ts";
import { resolveEffectiveThinking } from "../../shared/model-info.ts";
import { resolveSubagentIntercomTarget } from "../../intercom/intercom-bridge.ts";
import {
	acceptanceFailureMessage,
	aggregateAcceptanceReport,
	evaluateAcceptance,
	resolveEffectiveAcceptance,
} from "../shared/acceptance.ts";
import { createMutatingFailureState } from "../shared/long-running-guard.ts";
import { runSingleStep, combinedAbortSignal } from "./runner-single-step.ts";
import { type RunnerStatusStep, resolveAsyncStepTranscriptPath, resetStepLiveDetail } from "./runner-status.ts";
import { appendJsonl } from "./runner-event-log.ts";
import { updateStepFromChildEvent, updateStepModel } from "./runner-child-events.ts";
import {
	registerStepInterrupt,
	registerStepStop,
	registerStepTimeout,
	registerStepTurnBudgetAbort,
} from "./runner-control.ts";
import { flushPendingStepSteers } from "./runner-steering.ts";
import {
	type ParallelTaskResult,
	type RunState,
	markDynamicGraphGroup,
	pausedStepResult,
	stoppedStepResult,
	timedOutStepResult,
	writeStatusPayload,
} from "./runner-state.ts";

type DynamicGroupStep = Extract<RunnerStep, { collect: unknown }>;
type MaterializedDynamicGroup = ReturnType<typeof materializeDynamicParallelStep>;

/** Runs the dynamic group whose placeholder step is at `run.flatIndex`. Returns false when the run must not continue to the next step. */
export async function runDynamicGroupStep(run: RunState, step: DynamicGroupStep, stepIndex: number): Promise<boolean> {
	const {
		statusPayload,
		results,
		outputs,
		cwd,
		eventsPath,
		asyncDir,
		id,
		config,
		globalSemaphore,
		launchCancellation,
		placeholder,
		sessionEnabled,
		steps,
		artifactsDir,
		artifactConfig,
		timeoutAbortController,
		stopAbortController,
		timeoutMessage,
		stopMessage,
		onWriterProcess,
	} = run;
	const groupStartFlatIndex = run.flatIndex;
	let materialized: MaterializedDynamicGroup;
	try {
		materialized = materializeDynamicParallelStep(
			step as Parameters<typeof materializeDynamicParallelStep>[0],
			outputs,
			stepIndex,
			{ maxItems: config.dynamicFanoutMaxItems, allowRunnerFields: true },
		);
		if (materialized.parallel.length > 1 && step.parallel.outputPath && !step.parallel.namespaceOutputPath) {
			throw new DynamicFanoutError(
				`Dynamic chain step ${stepIndex + 1} materialized ${materialized.parallel.length} items that resolve output to the same path: ${step.parallel.outputPath}. Remove the explicit output path or use an inherited relative agent output so each item can be isolated.`,
			);
		}
		if (materialized.collectedOnEmpty)
			validateDynamicCollection(step.collect.outputSchema, materialized.collectedOnEmpty);
	} catch (error) {
		const now = Date.now();
		const message =
			error instanceof DynamicFanoutError ? error.message : error instanceof Error ? error.message : String(error);
		statusPayload.state = "failed";
		statusPayload.error = message;
		statusPayload.currentStep = run.flatIndex;
		const placeholder = statusPayload.steps[groupStartFlatIndex];
		if (placeholder) {
			placeholder.status = "failed";
			placeholder.error = message;
			placeholder.startedAt = now;
			placeholder.endedAt = now;
			placeholder.durationMs = 0;
			placeholder.exitCode = 1;
		}
		statusPayload.lastUpdate = now;
		markDynamicGraphGroup(run, stepIndex, "failed", message);
		writeStatusPayload(run);
		results.push({ agent: step.parallel.agent, output: message, error: message, success: false, exitCode: 1 });
		return false;
	}

	const effectiveDynamicGroupAcceptance = resolveEffectiveAcceptance({
		explicit: step.acceptanceInput,
		agentName: step.parallel.agent,
		acceptanceRole: step.acceptanceRole,
		task: materialized.parallel.map((task) => task.task ?? step.parallel.task).join("\n") || step.parallel.task,
		mode: config.resultMode,
		async: true,
		dynamicGroup: true,
	});

	if (materialized.parallel.length === 0)
		return finishEmptyDynamicGroup(
			run,
			step,
			stepIndex,
			groupStartFlatIndex,
			materialized,
			effectiveDynamicGroupAcceptance,
		);

	const dynamicSteps = materialized.parallel.map((task, itemIndex) => {
		const thinkingOverride = step.thinkingOverrides?.[itemIndex];
		const model = thinkingOverride
			? applyThinkingSuffix(step.parallel.model, thinkingOverride, true)
			: step.parallel.model;
		const thinking = thinkingOverride ? resolveEffectiveThinking(model, thinkingOverride) : undefined;
		const outputPath =
			step.parallel.namespaceOutputPath && step.parallel.outputPath
				? path.join(
						path.dirname(step.parallel.outputPath),
						`dynamic-${stepIndex}`,
						`${itemIndex}-${step.parallel.agent}`,
						path.basename(step.parallel.outputPath),
					)
				: step.parallel.outputPath;
		const taskText = task.task ?? step.parallel.task;
		const materializedTask = step.parallel.namespaceOutputPath
			? injectSingleOutputInstruction(taskText, outputPath, step.parallel)
			: taskText;
		return {
			...step.parallel,
			task: materializedTask,
			effectiveAcceptance: resolveEffectiveAcceptance({
				explicit: step.parallel.acceptanceInput,
				agentName: step.parallel.agent,
				acceptanceRole: step.parallel.acceptanceRole,
				task: materializedTask,
				mode: config.resultMode,
				async: true,
				dynamic: step.parallel.acceptanceInput === undefined,
			}),
			systemPrompt: step.parallel.namespaceOutputPath
				? injectOutputPathSystemPrompt(step.parallel.systemPrompt ?? "", outputPath, step.parallel)
				: step.parallel.systemPrompt,
			outputPath,
			label: task.label ?? step.parallel.label,
			...(step.sessionFiles?.[itemIndex] ? { sessionFile: step.sessionFiles[itemIndex] } : {}),
			...(thinkingOverride
				? {
						...(model ? { model } : {}),
						...(thinking ? { thinking } : {}),
						...(step.parallel.modelCandidates
							? {
									modelCandidates: step.parallel.modelCandidates.map((candidate) =>
										applyThinkingSuffix(candidate, thinkingOverride, true),
									),
								}
							: {}),
					}
				: {}),
			structuredOutput: undefined,
			structuredOutputSchema: step.parallel.structuredOutputSchema ?? step.parallel.structuredOutput?.schema,
		};
	});
	expandDynamicGroupStatus(run, step, stepIndex, groupStartFlatIndex, materialized, dynamicSteps);

	const concurrency = step.concurrency ?? MAX_PARALLEL_CONCURRENCY;
	const failFast = step.failFast ?? false;
	let aborted = false;
	const parallelResults = await mapConcurrent<SubagentStep, ParallelTaskResult>(
		dynamicSteps,
		concurrency,
		async (task, taskIdx) => {
			const fi = groupStartFlatIndex + taskIdx;
			if (run.timedOut) return timedOutStepResult(run, task.agent);
			if (run.stopped) return stoppedStepResult(run, task.agent);
			if (run.interrupted) return pausedStepResult(task.agent);
			if (aborted && failFast) {
				const skippedAt = Date.now();
				statusPayload.steps[fi].status = "failed";
				statusPayload.steps[fi].error = "Skipped due to fail-fast";
				statusPayload.steps[fi].startedAt = skippedAt;
				statusPayload.steps[fi].endedAt = skippedAt;
				statusPayload.steps[fi].durationMs = 0;
				statusPayload.steps[fi].exitCode = -1;
				statusPayload.lastUpdate = skippedAt;
				writeStatusPayload(run);
				return { agent: task.agent, output: "(skipped — fail-fast)", exitCode: -1 as number | null, skipped: true };
			}
			const taskStartTime = Date.now();
			statusPayload.currentStep = fi;
			statusPayload.steps[fi].status = "running";
			statusPayload.steps[fi].error = undefined;
			statusPayload.steps[fi].activityState = undefined;
			resetStepLiveDetail(statusPayload.steps[fi]);
			statusPayload.steps[fi].startedAt = taskStartTime;
			statusPayload.steps[fi].lastActivityAt = taskStartTime;
			statusPayload.outputFile = path.join(asyncDir, `output-${fi}.log`);
			statusPayload.lastActivityAt = taskStartTime;
			statusPayload.lastUpdate = taskStartTime;
			writeStatusPayload(run);
			appendJsonl(
				eventsPath,
				JSON.stringify({
					type: "subagent.step.started",
					ts: taskStartTime,
					runId: id,
					stepIndex: fi,
					agent: task.agent,
				}),
			);
			flushPendingStepSteers(run, fi);
			const singleResult = await runSingleStep(task, {
				supervisorSessionId: config.sessionId ?? undefined,
				previousOutput: run.previousOutput,
				placeholder,
				cwd,
				sessionCwd: config.sessionCwd,
				sessionEnabled,
				handoffToNext: config.resultMode === "chain" && stepIndex < steps.length - 1,
				outputs,
				sessionDir: config.sessionDir ? path.join(config.sessionDir, `dynamic-${stepIndex}-${taskIdx}`) : undefined,
				artifactsDir,
				artifactConfig,
				id,
				flatIndex: fi,
				flatStepCount: Math.max(statusPayload.steps.length, 1),
				outputFile: path.join(asyncDir, `output-${fi}.log`),
				steerInboxDir: stepSteerInboxDir(asyncDir, fi),
				steerCapabilityPath: steerCapabilityPath(asyncDir, fi),
				steerAckDir: steerAcksDir(asyncDir, fi),
				piPackageRoot: config.piPackageRoot,
				piArgv1: config.piArgv1,
				childIntercomTarget: config.childIntercomTargets?.[fi],
				orchestratorIntercomTarget: config.controlIntercomTarget,
				nestedRoute: config.nestedRoute,
				registerInterrupt: (interrupt) => registerStepInterrupt(run, fi, interrupt),
				registerTimeout: (interrupt) => registerStepTimeout(run, fi, interrupt),
				registerStop: (stop) => registerStepStop(run, fi, stop),
				registerTurnBudgetAbort: (abort) => registerStepTurnBudgetAbort(run, fi, abort),
				timeoutSignal: timeoutAbortController.signal,
				stopSignal: stopAbortController.signal,
				timeoutMessage,
				stopMessage,
				turnBudget: config.turnBudget,
				onAttemptStart: (attempt) => updateStepModel(run, fi, attempt.model, attempt.thinking),
				onChildEvent: (event) => updateStepFromChildEvent(run, fi, event),
				onWriterProcess,
				skipAcceptance: () => run.timedOut || run.stopped,
			});
			const taskEndTime = Date.now();
			const childInterrupted = singleResult.interrupted === true;
			const childStopped = singleResult.stopped === true;
			statusPayload.steps[fi].status =
				run.stopped || childStopped
					? "stopped"
					: run.timedOut
						? "failed"
						: childInterrupted
							? "paused"
							: singleResult.exitCode === 0
								? "complete"
								: "failed";
			statusPayload.steps[fi].endedAt = taskEndTime;
			statusPayload.steps[fi].durationMs = taskEndTime - taskStartTime;
			statusPayload.steps[fi].exitCode =
				run.stopped || childStopped ? 1 : run.timedOut ? 1 : childInterrupted ? 0 : singleResult.exitCode;
			statusPayload.steps[fi].timedOut = run.timedOut || singleResult.timedOut ? true : undefined;
			statusPayload.steps[fi].stopped = run.stopped || childStopped ? true : undefined;
			statusPayload.steps[fi].turnBudget = singleResult.turnBudget;
			statusPayload.steps[fi].turnBudgetExceeded = singleResult.turnBudgetExceeded;
			statusPayload.steps[fi].wrapUpRequested = singleResult.wrapUpRequested;
			statusPayload.steps[fi].toolBudget = singleResult.toolBudget;
			statusPayload.steps[fi].toolBudgetBlocked = singleResult.toolBudgetBlocked;
			if (singleResult.toolBudget) statusPayload.toolBudget = singleResult.toolBudget;
			if (singleResult.toolBudgetBlocked) statusPayload.toolBudgetBlocked = true;
			if (singleResult.turnBudget) statusPayload.turnBudget = singleResult.turnBudget;
			if (singleResult.turnBudgetExceeded) statusPayload.turnBudgetExceeded = true;
			if (singleResult.wrapUpRequested) statusPayload.wrapUpRequested = true;
			statusPayload.steps[fi].model = singleResult.model;
			statusPayload.steps[fi].thinking = resolveEffectiveThinking(
				singleResult.model,
				statusPayload.steps[fi].thinking,
			);
			statusPayload.steps[fi].attemptedModels = singleResult.attemptedModels;
			statusPayload.steps[fi].modelAttempts = singleResult.modelAttempts;
			statusPayload.steps[fi].totalCost = singleResult.totalCost;
			statusPayload.steps[fi].error =
				run.stopped || childStopped
					? stopMessage
					: run.timedOut
						? (timeoutMessage ?? "Subagent timed out.")
						: singleResult.error;
			statusPayload.steps[fi].transcriptPath = singleResult.transcriptPath ?? statusPayload.steps[fi].transcriptPath;
			statusPayload.steps[fi].transcriptError = singleResult.transcriptError;
			statusPayload.steps[fi].structuredOutput = singleResult.structuredOutput;
			statusPayload.steps[fi].structuredOutputPath = singleResult.structuredOutputPath;
			statusPayload.steps[fi].structuredOutputSchemaPath = singleResult.structuredOutputSchemaPath;
			statusPayload.steps[fi].acceptance = singleResult.acceptance;
			statusPayload.steps[fi].watchdog = singleResult.watchdog;
			statusPayload.lastUpdate = taskEndTime;
			writeStatusPayload(run);
			appendJsonl(
				eventsPath,
				JSON.stringify({
					type:
						run.stopped || childStopped
							? "subagent.step.stopped"
							: run.timedOut
								? "subagent.step.failed"
								: childInterrupted
									? "subagent.step.paused"
									: singleResult.exitCode === 0
										? "subagent.step.completed"
										: "subagent.step.failed",
					ts: taskEndTime,
					runId: id,
					stepIndex: fi,
					agent: task.agent,
					exitCode:
						run.stopped || childStopped ? 1 : run.timedOut ? 1 : childInterrupted ? 0 : singleResult.exitCode,
					durationMs: taskEndTime - taskStartTime,
				}),
			);
			if (singleResult.exitCode !== 0 && failFast) aborted = true;
			return run.stopped || childStopped
				? {
						...singleResult,
						output: stopMessage,
						error: stopMessage,
						exitCode: 1,
						interrupted: false,
						timedOut: false,
						stopped: true,
						skipped: false,
					}
				: run.timedOut
					? {
							...singleResult,
							output: timeoutMessage ?? "Subagent timed out.",
							error: timeoutMessage ?? "Subagent timed out.",
							exitCode: 1,
							interrupted: false,
							timedOut: true,
							skipped: false,
						}
					: { ...singleResult, skipped: false };
		},
		globalSemaphore,
		launchCancellation,
	);

	run.flatIndex += dynamicSteps.length;
	for (const pr of parallelResults) {
		results.push({
			agent: pr.agent,
			childId: pr.childId,
			description: pr.description,
			receiptUsage: pr.receiptUsage,
			usageRequests: pr.usageRequests,
			output: pr.output,
			error: pr.error,
			protocolError: pr.protocolError,
			success: pr.stopped !== true && pr.interrupted !== true && pr.exitCode === 0,
			exitCode: pr.interrupted === true ? 0 : pr.exitCode,
			skipped: pr.skipped,
			interrupted: pr.interrupted,
			timedOut: pr.timedOut,
			stopped: pr.stopped,
			turnBudget: pr.turnBudget,
			turnBudgetExceeded: pr.turnBudgetExceeded,
			wrapUpRequested: pr.wrapUpRequested,
			toolBudget: pr.toolBudget,
			toolBudgetBlocked: pr.toolBudgetBlocked,
			sessionFile: pr.sessionFile,
			intercomTarget: pr.intercomTarget,
			model: pr.model,
			attemptedModels: pr.attemptedModels,
			modelAttempts: pr.modelAttempts,
			totalCost: pr.totalCost,
			artifactPaths: pr.artifactPaths,
			transcriptPath: pr.transcriptPath,
			transcriptError: pr.transcriptError,
			structuredOutput: pr.structuredOutput,
			structuredOutputPath: pr.structuredOutputPath,
			structuredOutputSchemaPath: pr.structuredOutputSchemaPath,
			acceptance: pr.acceptance,
			watchdog: pr.watchdog,
		});
	}
	const collection = collectDynamicResults(
		step as Parameters<typeof collectDynamicResults>[0],
		materialized.items,
		parallelResults,
	);
	const failures = parallelResults.filter((result) => result.exitCode !== 0 && result.exitCode !== -1);
	if (failures.length === 0) {
		try {
			validateDynamicCollection(step.collect.outputSchema, collection);
			outputs[step.collect.as] = {
				text: JSON.stringify(collection),
				structured: collection,
				agent: step.parallel.agent,
				stepIndex,
			};
			statusPayload.outputs = outputs;
			const groupAcceptance =
				!run.timedOut && !run.stopped
					? await evaluateAcceptance({
							acceptance: effectiveDynamicGroupAcceptance,
							output: "",
							report: aggregateAcceptanceReport({
								results: parallelResults,
								notes: `Dynamic fanout collected ${collection.length} result(s) into ${step.collect.as}.`,
							}),
							cwd,
							signal: combinedAbortSignal([timeoutAbortController.signal, stopAbortController.signal]),
							abortMessage: stopAbortController.signal.aborted
								? stopMessage
								: (timeoutMessage ?? "Subagent timed out."),
						})
					: undefined;
			const groupStopped = run.stopped || stopAbortController.signal.aborted;
			const groupTimedOut = !groupStopped && (run.timedOut || timeoutAbortController.signal.aborted);
			const effectiveGroupAcceptance = groupTimedOut || groupStopped ? undefined : groupAcceptance;
			const groupAcceptanceFailure =
				effectiveDynamicGroupAcceptance.explicit && effectiveGroupAcceptance
					? acceptanceFailureMessage(effectiveGroupAcceptance)
					: undefined;
			const groupError = groupStopped
				? stopMessage
				: groupTimedOut
					? (timeoutMessage ?? "Subagent timed out.")
					: groupAcceptanceFailure;
			markDynamicGraphGroup(
				run,
				stepIndex,
				groupError ? (groupStopped ? "stopped" : "failed") : "completed",
				groupError,
				effectiveGroupAcceptance,
			);
			if (groupError) {
				results.push({
					agent: step.parallel.agent,
					output: groupError,
					error: groupError,
					success: false,
					exitCode: 1,
					timedOut: groupTimedOut ? true : undefined,
					stopped: groupStopped ? true : undefined,
					structuredOutput: collection,
					acceptance: effectiveGroupAcceptance,
				});
				statusPayload.error = groupError;
				statusPayload.stopped = groupStopped ? true : statusPayload.stopped;
			}
		} catch (error) {
			const message =
				error instanceof DynamicFanoutError
					? error.message
					: error instanceof Error
						? error.message
						: String(error);
			results.push({
				agent: step.parallel.agent,
				output: message,
				error: message,
				success: false,
				exitCode: 1,
				structuredOutput: collection,
			});
			statusPayload.error = message;
			markDynamicGraphGroup(run, stepIndex, "failed", message);
		}
	}
	run.previousOutput = aggregateParallelOutputs(
		parallelResults.map((r, i) => ({
			agent: r.agent,
			taskIndex: i,
			output: r.output,
			exitCode: r.exitCode,
			error: r.error,
		})),
		(i, agent) => `=== Dynamic Item ${i + 1} (${agent}, key ${materialized.items[i]?.key ?? i}) ===`,
	);
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.dynamic.completed",
			ts: Date.now(),
			runId: id,
			stepIndex,
			success: failures.length === 0,
		}),
	);
	if (failures.length > 0)
		markDynamicGraphGroup(run, stepIndex, "failed", failures[0]?.error ?? "Dynamic fanout child failed.");
	statusPayload.lastUpdate = Date.now();
	writeStatusPayload(run);
	if (failures.length > 0 || statusPayload.error) return false;
	return true;
}

/** Completes a dynamic group whose fanout produced no items, after its group acceptance check. Returns false when the run must not continue. */
async function finishEmptyDynamicGroup(
	run: RunState,
	step: DynamicGroupStep,
	stepIndex: number,
	groupStartFlatIndex: number,
	materialized: MaterializedDynamicGroup,
	effectiveDynamicGroupAcceptance: ReturnType<typeof resolveEffectiveAcceptance>,
): Promise<boolean> {
	const {
		statusPayload,
		results,
		outputs,
		cwd,
		timeoutAbortController,
		stopAbortController,
		timeoutMessage,
		stopMessage,
	} = run;
	const now = Date.now();
	const collection = materialized.collectedOnEmpty ?? [];
	outputs[step.collect.as] = {
		text: JSON.stringify(collection),
		structured: collection,
		agent: step.parallel.agent,
		stepIndex,
	};
	statusPayload.outputs = outputs;
	const placeholder = statusPayload.steps[groupStartFlatIndex];
	if (placeholder) {
		placeholder.status = "complete";
		placeholder.startedAt = now;
		placeholder.endedAt = now;
		placeholder.durationMs = 0;
	}
	run.previousOutput = "Dynamic fanout produced 0 results.";
	const groupAcceptance =
		effectiveDynamicGroupAcceptance.explicit && !run.timedOut && !run.stopped
			? await evaluateAcceptance({
					acceptance: effectiveDynamicGroupAcceptance,
					output: "",
					report: aggregateAcceptanceReport({
						results: [],
						notes: "Dynamic fanout produced 0 results.",
					}),
					cwd,
					signal: combinedAbortSignal([timeoutAbortController.signal, stopAbortController.signal]),
					abortMessage: stopAbortController.signal.aborted
						? stopMessage
						: (timeoutMessage ?? "Subagent timed out."),
				})
			: undefined;
	const groupStopped = run.stopped || stopAbortController.signal.aborted;
	const groupTimedOut = !groupStopped && (run.timedOut || timeoutAbortController.signal.aborted);
	const effectiveGroupAcceptance = groupTimedOut || groupStopped ? undefined : groupAcceptance;
	if (placeholder && effectiveGroupAcceptance) placeholder.acceptance = effectiveGroupAcceptance;
	const groupAcceptanceFailure = effectiveGroupAcceptance
		? acceptanceFailureMessage(effectiveGroupAcceptance)
		: undefined;
	if (groupTimedOut || groupStopped || groupAcceptanceFailure) {
		const errorMessage = groupStopped
			? stopMessage
			: groupTimedOut
				? (timeoutMessage ?? "Subagent timed out.")
				: groupAcceptanceFailure!;
		statusPayload.state = groupStopped ? "stopped" : "failed";
		statusPayload.error = errorMessage;
		statusPayload.stopped = groupStopped ? true : statusPayload.stopped;
		if (placeholder) {
			placeholder.status = groupStopped ? "stopped" : "failed";
			placeholder.error = errorMessage;
			placeholder.exitCode = 1;
			placeholder.timedOut = groupTimedOut ? true : undefined;
			placeholder.stopped = groupStopped ? true : undefined;
		}
		markDynamicGraphGroup(
			run,
			stepIndex,
			groupStopped ? "stopped" : "failed",
			errorMessage,
			effectiveGroupAcceptance,
		);
		statusPayload.lastUpdate = Date.now();
		writeStatusPayload(run);
		results.push({
			agent: step.parallel.agent,
			output: errorMessage,
			error: errorMessage,
			success: false,
			exitCode: 1,
			timedOut: groupTimedOut ? true : undefined,
			stopped: groupStopped ? true : undefined,
			acceptance: effectiveGroupAcceptance,
		});
		return false;
	}
	run.flatIndex++;
	statusPayload.lastUpdate = now;
	markDynamicGraphGroup(run, stepIndex, "completed", undefined, effectiveGroupAcceptance);
	writeStatusPayload(run);
	return true;
}

/** Replaces the group's placeholder status step with one pending step per item and shifts the flat indexes after it. */
function expandDynamicGroupStatus(
	run: RunState,
	step: DynamicGroupStep,
	stepIndex: number,
	groupStartFlatIndex: number,
	materialized: MaterializedDynamicGroup,
	dynamicSteps: SubagentStep[],
): void {
	const { statusPayload, config, id, artifactsDir, artifactConfig, mutatingFailureStates, pendingToolResults } = run;
	const dynamicFlatStepCount = Math.max(statusPayload.steps.length - 1 + dynamicSteps.length, 1);
	const dynamicStatusSteps: RunnerStatusStep[] = dynamicSteps.map((task, itemIndex) => {
		const transcriptPath = resolveAsyncStepTranscriptPath({
			artifactsDir,
			artifactConfig,
			runId: id,
			agent: task.agent,
			flatIndex: groupStartFlatIndex + itemIndex,
			flatStepCount: dynamicFlatStepCount,
		});
		return {
			agent: task.agent,
			phase: task.phase ?? step.phase,
			label: task.label,
			outputName: undefined,
			structured: Boolean(task.structuredOutputSchema),
			status: "pending",
			...(task.sessionFile ? { sessionFile: task.sessionFile } : {}),
			...(transcriptPath ? { transcriptPath } : {}),
			skills: task.skills,
			model: task.model,
			thinking: task.thinking,
			...(task.modelSelection ? { modelSelection: task.modelSelection } : {}),
			attemptedModels:
				task.modelCandidates && task.modelCandidates.length > 0
					? task.modelCandidates
					: task.model
						? [task.model]
						: undefined,
			recentTools: [],
			recentOutput: [],
		};
	});
	statusPayload.steps.splice(groupStartFlatIndex, 1, ...dynamicStatusSteps);
	if (config.childIntercomTargets) {
		config.childIntercomTargets = statusPayload.steps.map((statusStep, index) =>
			resolveSubagentIntercomTarget(id, statusStep.childId ?? statusStep.agent, index),
		);
	}
	mutatingFailureStates.splice(groupStartFlatIndex, 1, ...dynamicStatusSteps.map(() => createMutatingFailureState()));
	pendingToolResults.splice(groupStartFlatIndex, 1, ...dynamicStatusSteps.map(() => undefined));
	const materializedDelta = dynamicStatusSteps.length - 1;
	for (const group of statusPayload.parallelGroups) {
		if (group.stepIndex === stepIndex) {
			group.start = groupStartFlatIndex;
			group.count = dynamicStatusSteps.length;
		} else if (group.start > groupStartFlatIndex) {
			group.start += materializedDelta;
		}
	}
	if (statusPayload.workflowGraph) {
		const shiftFlatIndexes = (nodes: NonNullable<typeof statusPayload.workflowGraph>["nodes"]): void => {
			for (const node of nodes) {
				if (
					node.stepIndex !== undefined &&
					node.stepIndex > stepIndex &&
					node.flatIndex !== undefined &&
					node.flatIndex >= groupStartFlatIndex
				) {
					node.flatIndex += dynamicStatusSteps.length;
				}
				if (node.children) shiftFlatIndexes(node.children);
			}
		};
		shiftFlatIndexes(statusPayload.workflowGraph.nodes);
		const groupNode = statusPayload.workflowGraph.nodes.find((node) => node.id === `step-${stepIndex}`);
		if (groupNode) {
			groupNode.children = materialized.items.map((item, itemIndex) => ({
				id: `step-${stepIndex}-item-${item.idKey}`,
				kind: "agent",
				agent: step.parallel.agent,
				phase: dynamicSteps[itemIndex]?.phase ?? step.phase,
				label: dynamicSteps[itemIndex]?.label?.trim() || `${step.parallel.agent} ${item.key}`,
				status: "pending",
				flatIndex: groupStartFlatIndex + itemIndex,
				stepIndex,
				itemKey: item.key,
				structured: Boolean(dynamicSteps[itemIndex]?.structuredOutputSchema),
			}));
		}
	}
	writeStatusPayload(run);
}
