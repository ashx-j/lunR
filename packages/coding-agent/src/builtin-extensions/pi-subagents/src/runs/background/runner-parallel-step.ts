// Runs a parallel group step of a background run, optionally in git worktrees, and records each task's status, events and result.
import * as path from "node:path";
import { steerAcksDir, steerCapabilityPath, stepSteerInboxDir } from "./control-channel.ts";
import { buildControlEvent } from "../shared/subagent-control.ts";
import {
	type BuiltRunnerSubagentStep as SubagentStep,
	type BuiltRunnerStep as RunnerStep,
	mapConcurrent,
	aggregateParallelOutputs,
	MAX_PARALLEL_CONCURRENCY,
} from "../shared/parallel-utils.ts";
import { outputEntryFromAsyncResult } from "../shared/chain-outputs.ts";
import {
	cleanupWorktrees,
	createWorktrees,
	findWorktreeTaskCwdConflict,
	formatWorktreeTaskCwdConflict,
	type WorktreeSetup,
} from "../shared/worktree.ts";
import { resolveEffectiveThinking } from "../../shared/model-info.ts";
import { tokenUsageFromAttempts } from "./attempt-usage.ts";
import {
	markParallelGroupSetupFailure,
	ensureParallelProgressFile,
	markParallelGroupRunning,
	prepareParallelTaskRun,
	appendParallelWorktreeSummary,
} from "./parallel-group-status.ts";
import { runSingleStep } from "./runner-single-step.ts";
import { resetStepLiveDetail } from "./runner-status.ts";
import { appendJsonl } from "./runner-event-log.ts";
import { appendControlEvent, updateStepFromChildEvent, updateStepModel } from "./runner-child-events.ts";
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
	pausedStepResult,
	stoppedStepResult,
	timedOutStepResult,
	writeStatusPayload,
} from "./runner-state.ts";

type ParallelGroupStep = Extract<RunnerStep, { parallel: SubagentStep[] }>;

/** Runs the group whose first task is at `run.flatIndex`. Returns false when the run must not continue to the next step. */
export async function runParallelGroupStep(
	run: RunState,
	group: ParallelGroupStep,
	stepIndex: number,
): Promise<boolean> {
	const {
		statusPayload,
		results,
		outputs,
		cwd,
		statusPath,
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
	const concurrency = group.concurrency ?? MAX_PARALLEL_CONCURRENCY;
	const failFast = group.failFast ?? false;
	const groupStartFlatIndex = run.flatIndex;
	let aborted = false;
	let worktreeSetup: WorktreeSetup | undefined;
	if (group.worktree) {
		const worktreeTaskCwdConflict = findWorktreeTaskCwdConflict(group.parallel, cwd);
		if (worktreeTaskCwdConflict) {
			const failedAt = Date.now();
			markParallelGroupSetupFailure({
				statusPayload,
				results,
				group,
				groupStartFlatIndex,
				setupError: formatWorktreeTaskCwdConflict(worktreeTaskCwdConflict, cwd),
				failedAt,
				statusPath,
				eventsPath,
				asyncDir,
				runId: id,
				stepIndex,
			});
			run.flatIndex += group.parallel.length;
			return false;
		}
		try {
			worktreeSetup = createWorktrees(cwd, `${id}-s${stepIndex}`, group.parallel.length, {
				agents: group.parallel.map((task) => task.agent),
				setupHook: config.worktreeSetupHook
					? { hookPath: config.worktreeSetupHook, timeoutMs: config.worktreeSetupHookTimeoutMs }
					: undefined,
				baseDir: config.worktreeBaseDir,
			});
		} catch (error) {
			const setupError = error instanceof Error ? error.message : String(error);
			const failedAt = Date.now();
			markParallelGroupSetupFailure({
				statusPayload,
				results,
				group,
				groupStartFlatIndex,
				setupError,
				failedAt,
				statusPath,
				eventsPath,
				asyncDir,
				runId: id,
				stepIndex,
			});
			run.flatIndex += group.parallel.length;
			return false;
		}
	}

	try {
		if (group.worktree) ensureParallelProgressFile(cwd, group);
		const groupStartTime = Date.now();
		markParallelGroupRunning({
			statusPayload,
			group,
			groupStartFlatIndex,
			groupStartTime,
			statusPath,
			eventsPath,
			asyncDir,
			runId: id,
			stepIndex,
		});
		const parallelResults = await mapConcurrent<SubagentStep, ParallelTaskResult>(
			group.parallel,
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
					statusPayload.steps[fi].activityState = undefined;
					statusPayload.lastUpdate = skippedAt;
					writeStatusPayload(run);
					appendJsonl(
						eventsPath,
						JSON.stringify({
							type: "subagent.step.failed",
							ts: skippedAt,
							runId: id,
							stepIndex: fi,
							agent: task.agent,
							exitCode: -1,
							durationMs: 0,
						}),
					);
					return {
						agent: task.agent,
						output: "(skipped — fail-fast)",
						exitCode: -1 as number | null,
						skipped: true,
					};
				}

				const taskStartTime = Date.now();
				statusPayload.currentStep = fi;
				statusPayload.steps[fi].status = "running";
				statusPayload.steps[fi].error = undefined;
				statusPayload.steps[fi].activityState = undefined;
				resetStepLiveDetail(statusPayload.steps[fi]);
				statusPayload.steps[fi].startedAt = taskStartTime;
				statusPayload.steps[fi].endedAt = undefined;
				statusPayload.steps[fi].durationMs = undefined;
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

				const taskSessionDir = config.sessionDir
					? path.join(config.sessionDir, `parallel-${stepIndex}-${taskIdx}`)
					: undefined;
				const { taskForRun, taskCwd } = prepareParallelTaskRun(task, cwd, worktreeSetup, taskIdx);
				flushPendingStepSteers(run, fi);

				const singleResult = await runSingleStep(taskForRun, {
					supervisorSessionId: config.sessionId ?? undefined,
					previousOutput: run.previousOutput,
					placeholder,
					cwd: taskCwd,
					sessionCwd: config.sessionCwd,
					sessionEnabled,
					handoffToNext: config.resultMode === "chain" && stepIndex < steps.length - 1,
					outputs,
					sessionDir: taskSessionDir,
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
				if (task.sessionFile) {
					run.latestSessionFile = task.sessionFile;
				}

				const taskEndTime = Date.now();
				const taskDuration = taskEndTime - taskStartTime;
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
				statusPayload.steps[fi].durationMs = taskDuration;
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
				statusPayload.steps[fi].transcriptPath =
					singleResult.transcriptPath ?? statusPayload.steps[fi].transcriptPath;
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
						durationMs: taskDuration,
					}),
				);
				if (singleResult.completionGuardTriggered) {
					const event = buildControlEvent({
						from: statusPayload.steps[fi].activityState,
						to: "needs_attention",
						runId: id,
						agent: task.agent,
						index: fi,
						ts: taskEndTime,
						message: `${task.agent} completed without making edits for an implementation task`,
						reason: "completion_guard",
					});
					appendControlEvent(run, event);
				}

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

		run.flatIndex += group.parallel.length;

		for (let t = 0; t < group.parallel.length; t++) {
			const fi = groupStartFlatIndex + t;
			const taskTokens = tokenUsageFromAttempts(parallelResults[t]?.modelAttempts);
			if (!taskTokens) continue;
			statusPayload.steps[fi].tokens = taskTokens;
			run.previousCumulativeTokens = {
				input: run.previousCumulativeTokens.input + taskTokens.input,
				output: run.previousCumulativeTokens.output + taskTokens.output,
				total: run.previousCumulativeTokens.total + taskTokens.total,
			};
		}
		statusPayload.totalTokens = { ...run.previousCumulativeTokens };
		statusPayload.lastUpdate = Date.now();
		writeStatusPayload(run);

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
		for (let t = 0; t < group.parallel.length; t++) {
			const outputName = group.parallel[t]?.outputName;
			if (outputName)
				outputs[outputName] = outputEntryFromAsyncResult(
					{
						agent: parallelResults[t]!.agent,
						output: parallelResults[t]!.output,
						structuredOutput: parallelResults[t]!.structuredOutput,
					},
					stepIndex,
				);
		}
		statusPayload.outputs = outputs;

		run.previousOutput = aggregateParallelOutputs(
			parallelResults.map((r) => ({
				agent: r.agent,
				output: r.output,
				exitCode: r.exitCode,
				error: r.error,
				model: r.model,
				attemptedModels: r.attemptedModels,
			})),
		);
		run.previousOutput = appendParallelWorktreeSummary(run.previousOutput, worktreeSetup, asyncDir, stepIndex, group);

		appendJsonl(
			eventsPath,
			JSON.stringify({
				type: "subagent.parallel.completed",
				ts: Date.now(),
				runId: id,
				stepIndex,
				success: parallelResults.every((r) => r.exitCode === 0 || r.exitCode === -1),
			}),
		);

		if (parallelResults.some((r) => r.exitCode !== 0 && r.exitCode !== -1)) {
			return false;
		}
	} finally {
		if (worktreeSetup) cleanupWorktrees(worktreeSetup);
	}
	return true;
}
