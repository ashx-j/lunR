// Runs one sequential step of a background run (a single run or one link of a chain) and records its status, events and result.
import * as path from "node:path";
import { steerAcksDir, steerCapabilityPath, stepSteerInboxDir } from "./control-channel.ts";
import { buildControlEvent } from "../shared/subagent-control.ts";
import type { BuiltRunnerSubagentStep as SubagentStep } from "../shared/parallel-utils.ts";
import { outputEntryFromAsyncResult } from "../shared/chain-outputs.ts";
import { resolveEffectiveThinking } from "../../shared/model-info.ts";
import { tokenUsageFromAttempts } from "./attempt-usage.ts";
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
import { type RunState, writeStatusPayload } from "./runner-state.ts";

/** Runs the step at `run.flatIndex`. Returns false when the run must not continue to the next step. */
export async function runSequentialStep(run: RunState, seqStep: SubagentStep, stepIndex: number): Promise<boolean> {
	const {
		statusPayload,
		asyncDir,
		eventsPath,
		id,
		config,
		placeholder,
		cwd,
		sessionEnabled,
		steps,
		outputs,
		artifactsDir,
		artifactConfig,
		timeoutAbortController,
		stopAbortController,
		timeoutMessage,
		stopMessage,
		onWriterProcess,
		results,
	} = run;
	const stepStartTime = Date.now();
	statusPayload.currentStep = run.flatIndex;
	statusPayload.steps[run.flatIndex].status = "running";
	statusPayload.steps[run.flatIndex].activityState = undefined;
	statusPayload.activityState = undefined;
	resetStepLiveDetail(statusPayload.steps[run.flatIndex]);
	statusPayload.steps[run.flatIndex].skills = seqStep.skills;
	statusPayload.steps[run.flatIndex].startedAt = stepStartTime;
	statusPayload.steps[run.flatIndex].lastActivityAt = stepStartTime;
	statusPayload.lastActivityAt = stepStartTime;
	statusPayload.lastUpdate = stepStartTime;
	statusPayload.outputFile = path.join(asyncDir, `output-${run.flatIndex}.log`);
	writeStatusPayload(run);

	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.step.started",
			ts: stepStartTime,
			runId: id,
			stepIndex: run.flatIndex,
			agent: seqStep.agent,
		}),
	);

	flushPendingStepSteers(run, run.flatIndex);
	const singleResult = await runSingleStep(seqStep, {
		supervisorSessionId: config.sessionId ?? undefined,
		previousOutput: run.previousOutput,
		placeholder,
		cwd,
		sessionCwd: config.sessionCwd,
		sessionEnabled,
		handoffToNext: config.resultMode === "chain" && stepIndex < steps.length - 1,
		outputs: statusPayload.mode === "single" ? undefined : outputs,
		sessionDir: config.sessionDir,
		artifactsDir,
		artifactConfig,
		id,
		flatIndex: run.flatIndex,
		flatStepCount: Math.max(statusPayload.steps.length, 1),
		outputFile: path.join(asyncDir, `output-${run.flatIndex}.log`),
		steerInboxDir: stepSteerInboxDir(asyncDir, run.flatIndex),
		steerCapabilityPath: steerCapabilityPath(asyncDir, run.flatIndex),
		steerAckDir: steerAcksDir(asyncDir, run.flatIndex),
		piPackageRoot: config.piPackageRoot,
		piArgv1: config.piArgv1,
		childIntercomTarget: config.childIntercomTargets?.[run.flatIndex],
		orchestratorIntercomTarget: config.controlIntercomTarget,
		nestedRoute: config.nestedRoute,
		registerInterrupt: (interrupt) => registerStepInterrupt(run, run.flatIndex, interrupt),
		registerTimeout: (interrupt) => registerStepTimeout(run, run.flatIndex, interrupt),
		registerStop: (stop) => registerStepStop(run, run.flatIndex, stop),
		registerTurnBudgetAbort: (abort) => registerStepTurnBudgetAbort(run, run.flatIndex, abort),
		timeoutSignal: timeoutAbortController.signal,
		stopSignal: stopAbortController.signal,
		timeoutMessage,
		stopMessage,
		turnBudget: config.turnBudget,
		onAttemptStart: (attempt) => updateStepModel(run, run.flatIndex, attempt.model, attempt.thinking),
		onChildEvent: (event) => updateStepFromChildEvent(run, run.flatIndex, event),
		onWriterProcess,
		skipAcceptance: () => run.timedOut || run.stopped,
	});
	if (seqStep.sessionFile) {
		run.latestSessionFile = seqStep.sessionFile;
	}

	run.previousOutput = singleResult.output;
	const childStopped = singleResult.stopped === true;
	results.push({
		agent: singleResult.agent,
		childId: singleResult.childId,
		description: singleResult.description,
		receiptUsage: singleResult.receiptUsage,
		usageRequests: singleResult.usageRequests,
		output:
			run.stopped || childStopped
				? stopMessage
				: run.timedOut
					? (timeoutMessage ?? "Subagent timed out.")
					: singleResult.output,
		error:
			run.stopped || childStopped
				? stopMessage
				: run.timedOut
					? (timeoutMessage ?? "Subagent timed out.")
					: singleResult.error,
		protocolError: singleResult.protocolError,
		success:
			!run.stopped &&
			!childStopped &&
			!run.timedOut &&
			singleResult.interrupted !== true &&
			singleResult.exitCode === 0,
		exitCode:
			run.stopped || childStopped
				? 1
				: run.timedOut
					? 1
					: singleResult.interrupted === true
						? 0
						: singleResult.exitCode,
		sessionFile: singleResult.sessionFile,
		intercomTarget: singleResult.intercomTarget,
		model: singleResult.model,
		attemptedModels: singleResult.attemptedModels,
		modelAttempts: singleResult.modelAttempts,
		totalCost: singleResult.totalCost,
		artifactPaths: singleResult.artifactPaths,
		transcriptPath: singleResult.transcriptPath,
		transcriptError: singleResult.transcriptError,
		structuredOutput: singleResult.structuredOutput,
		structuredOutputPath: singleResult.structuredOutputPath,
		structuredOutputSchemaPath: singleResult.structuredOutputSchemaPath,
		acceptance: singleResult.acceptance,
		watchdog: singleResult.watchdog,
		interrupted: singleResult.interrupted,
		timedOut: run.timedOut || singleResult.timedOut ? true : undefined,
		stopped: run.stopped || childStopped ? true : undefined,
		turnBudget: singleResult.turnBudget,
		turnBudgetExceeded: singleResult.turnBudgetExceeded,
		wrapUpRequested: singleResult.wrapUpRequested,
		toolBudget: singleResult.toolBudget,
		toolBudgetBlocked: singleResult.toolBudgetBlocked,
	});
	if (seqStep.outputName) {
		outputs[seqStep.outputName] = outputEntryFromAsyncResult(
			{
				agent: singleResult.agent,
				output: singleResult.output,
				structuredOutput: singleResult.structuredOutput,
			},
			stepIndex,
		);
	}
	statusPayload.outputs = outputs;

	const stepTokens = tokenUsageFromAttempts(singleResult.modelAttempts);
	if (stepTokens) {
		run.previousCumulativeTokens = {
			input: run.previousCumulativeTokens.input + stepTokens.input,
			output: run.previousCumulativeTokens.output + stepTokens.output,
			total: run.previousCumulativeTokens.total + stepTokens.total,
			cacheRead: (run.previousCumulativeTokens.cacheRead ?? 0) + (stepTokens.cacheRead ?? 0),
			cacheWrite: (run.previousCumulativeTokens.cacheWrite ?? 0) + (stepTokens.cacheWrite ?? 0),
		};
	}
	const stepEndTime = Date.now();
	const childInterrupted = singleResult.interrupted === true;
	statusPayload.steps[run.flatIndex].status =
		run.stopped || childStopped
			? "stopped"
			: run.timedOut
				? "failed"
				: childInterrupted
					? "paused"
					: singleResult.exitCode === 0
						? "complete"
						: "failed";
	statusPayload.steps[run.flatIndex].endedAt = stepEndTime;
	statusPayload.steps[run.flatIndex].durationMs = stepEndTime - stepStartTime;
	statusPayload.steps[run.flatIndex].exitCode =
		run.stopped || childStopped ? 1 : run.timedOut ? 1 : childInterrupted ? 0 : singleResult.exitCode;
	statusPayload.steps[run.flatIndex].timedOut = run.timedOut || singleResult.timedOut ? true : undefined;
	statusPayload.steps[run.flatIndex].stopped = run.stopped || childStopped ? true : undefined;
	statusPayload.steps[run.flatIndex].turnBudget = singleResult.turnBudget;
	statusPayload.steps[run.flatIndex].turnBudgetExceeded = singleResult.turnBudgetExceeded;
	statusPayload.steps[run.flatIndex].wrapUpRequested = singleResult.wrapUpRequested;
	statusPayload.steps[run.flatIndex].toolBudget = singleResult.toolBudget;
	statusPayload.steps[run.flatIndex].toolBudgetBlocked = singleResult.toolBudgetBlocked;
	if (singleResult.toolBudget) statusPayload.toolBudget = singleResult.toolBudget;
	if (singleResult.toolBudgetBlocked) statusPayload.toolBudgetBlocked = true;
	if (singleResult.turnBudget) statusPayload.turnBudget = singleResult.turnBudget;
	if (singleResult.turnBudgetExceeded) statusPayload.turnBudgetExceeded = true;
	if (singleResult.wrapUpRequested) statusPayload.wrapUpRequested = true;
	statusPayload.steps[run.flatIndex].model = singleResult.model;
	statusPayload.steps[run.flatIndex].thinking = resolveEffectiveThinking(
		singleResult.model,
		statusPayload.steps[run.flatIndex].thinking,
	);
	statusPayload.steps[run.flatIndex].attemptedModels = singleResult.attemptedModels;
	statusPayload.steps[run.flatIndex].modelAttempts = singleResult.modelAttempts;
	statusPayload.steps[run.flatIndex].totalCost = singleResult.totalCost;
	statusPayload.steps[run.flatIndex].error =
		run.stopped || childStopped
			? stopMessage
			: run.timedOut
				? (timeoutMessage ?? "Subagent timed out.")
				: singleResult.error;
	statusPayload.steps[run.flatIndex].transcriptPath =
		singleResult.transcriptPath ?? statusPayload.steps[run.flatIndex].transcriptPath;
	statusPayload.steps[run.flatIndex].transcriptError = singleResult.transcriptError;
	statusPayload.steps[run.flatIndex].structuredOutput = singleResult.structuredOutput;
	statusPayload.steps[run.flatIndex].structuredOutputPath = singleResult.structuredOutputPath;
	statusPayload.steps[run.flatIndex].structuredOutputSchemaPath = singleResult.structuredOutputSchemaPath;
	statusPayload.steps[run.flatIndex].acceptance = singleResult.acceptance;
	statusPayload.steps[run.flatIndex].watchdog = singleResult.watchdog;
	if (stepTokens) {
		statusPayload.steps[run.flatIndex].tokens = stepTokens;
		statusPayload.totalTokens = { ...run.previousCumulativeTokens };
	}
	statusPayload.lastUpdate = stepEndTime;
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
			ts: stepEndTime,
			runId: id,
			stepIndex: run.flatIndex,
			agent: seqStep.agent,
			exitCode: run.stopped || childStopped ? 1 : run.timedOut ? 1 : childInterrupted ? 0 : singleResult.exitCode,
			durationMs: stepEndTime - stepStartTime,
			tokens: stepTokens,
		}),
	);
	if (singleResult.completionGuardTriggered) {
		const event = buildControlEvent({
			from: statusPayload.steps[run.flatIndex].activityState,
			to: "needs_attention",
			runId: id,
			agent: seqStep.agent,
			index: run.flatIndex,
			ts: stepEndTime,
			message: `${seqStep.agent} completed without making edits for an implementation task`,
			reason: "completion_guard",
		});
		appendControlEvent(run, event);
	}

	run.flatIndex++;
	if (singleResult.exitCode !== 0) {
		return false;
	}
	return true;
}
