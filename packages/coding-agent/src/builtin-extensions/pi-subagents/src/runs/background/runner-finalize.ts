// Finishes a background run: the summary, cost and token totals, the final status.json, the completed event, the log and the result file.
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import {
	type CostSummary,
	DEFAULT_MAX_OUTPUT,
	SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
	truncateOutput,
	type Usage,
} from "../../shared/types.ts";
import { turnBudgetExceededMessage } from "../shared/turn-budget.ts";
import { emptyUsage, tokenUsageFromAttempts } from "./attempt-usage.ts";
import { closeSteerInbox, consumeSteerRequests } from "./control-channel.ts";
import { writeRunLog } from "./run-log.ts";
import { appendJsonl } from "./runner-event-log.ts";
import { type RunState, writeStatusPayload } from "./runner-state.ts";
import {
	deliverSteerRequest,
	emitSteeringEvent,
	emitTerminalSteeringNotice,
	markSteeringAttention,
	updateSteeringLifecycleTarget,
} from "./runner-steering.ts";
import { steeringStatus } from "./steering.ts";

/** Ends the run after its last step: stops the timers and control inbox, fails undelivered steering and writes every final artifact. */
export function finalizeRun(run: RunState, disposeControlInbox: () => void): void {
	const {
		config,
		results,
		statusPayload,
		asyncDir,
		id,
		stopMessage,
		timeoutMessage,
		eventsPath,
		overallStartTime,
		logPath,
		cwd,
		artifactsDir,
		outputs,
	} = run;
	const { resultPath, maxOutput, taskIndex, totalTasks } = config;
	let summary = results.map((r) => `${r.agent}:\n${r.output}`).join("\n\n");
	let truncated = false;

	if (maxOutput) {
		const config = { ...DEFAULT_MAX_OUTPUT, ...maxOutput };
		const lastArtifactPath = results[results.length - 1]?.artifactPaths?.outputPath;
		const truncResult = truncateOutput(summary, config, lastArtifactPath);
		if (truncResult.truncated) {
			summary = truncResult.text;
			truncated = true;
		}
	}

	const resultMode = config.resultMode ?? statusPayload.mode;
	const totalCost = results.reduce<CostSummary>(
		(sum, result) => ({
			inputTokens: sum.inputTokens + (result.totalCost?.inputTokens ?? 0),
			outputTokens: sum.outputTokens + (result.totalCost?.outputTokens ?? 0),
			costUsd: sum.costUsd + (result.totalCost?.costUsd ?? 0),
		}),
		{ inputTokens: 0, outputTokens: 0, costUsd: 0 },
	);
	statusPayload.totalTokens = results.reduce(
		(total, result) => {
			const usage = tokenUsageFromAttempts(result.modelAttempts);
			if (usage) {
				total.input += usage.input;
				total.output += usage.output;
				total.total += usage.total;
				total.cacheRead += usage.cacheRead ?? 0;
				total.cacheWrite += usage.cacheWrite ?? 0;
			}
			return total;
		},
		{ input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
	);
	const finalTotalCost =
		totalCost.inputTokens > 0 || totalCost.outputTokens > 0 || totalCost.costUsd > 0 ? totalCost : undefined;
	const finalFlatAgents = statusPayload.steps.map((step) => step.agent);
	const agentName =
		finalFlatAgents.length === 1
			? finalFlatAgents[0]!
			: resultMode === "parallel"
				? `parallel:${finalFlatAgents.join("+")}`
				: `chain:${finalFlatAgents.join("->")}`;
	if (run.activityTimer) {
		clearInterval(run.activityTimer);
		run.activityTimer = undefined;
	}
	if (run.timeoutTimer) {
		clearTimeout(run.timeoutTimer);
		run.timeoutTimer = undefined;
	}
	statusPayload.state = run.stopped
		? "stopped"
		: run.timedOut || run.turnBudgetExceeded
			? "failed"
			: run.interrupted
				? "paused"
				: results.every((r) => r.success)
					? "complete"
					: "failed";
	closeSteerInbox(asyncDir, statusPayload.state);
	disposeControlInbox();
	for (const request of consumeSteerRequests(asyncDir)) deliverSteerRequest(run, request);
	const effectiveSessionFile = run.latestSessionFile;
	const steeringLifecycle = steeringStatus(statusPayload);
	for (const request of steeringLifecycle.recent) {
		let changed = false;
		for (const target of request.targets) {
			if (target.state !== "scheduled" && target.state !== "routed") continue;
			changed = true;
			updateSteeringLifecycleTarget(run, request.id, target.index, "failed", Date.now(), {
				reason: "child terminated before steering delivery",
			});
			markSteeringAttention(run, target.index);
			emitSteeringEvent(
				run,
				"subagent.steer.failed",
				{
					type: "steer",
					id: request.id,
					ts: request.requestedAt,
					message: "child terminated before steering delivery",
				},
				target.index,
				{ reason: "child terminated before steering delivery" },
			);
		}
		if (changed)
			emitTerminalSteeringNotice(
				run,
				request.id,
				`Steering failed for run ${id}: child terminated before delivery.`,
			);
	}
	const runEndedAt = Date.now();
	statusPayload.activityState = undefined;
	if (run.stopped) {
		statusPayload.stopped = true;
		statusPayload.error = stopMessage;
	}
	if (run.timedOut) {
		statusPayload.timedOut = true;
		statusPayload.error = timeoutMessage ?? "Subagent timed out.";
	}
	if (run.turnBudgetExceeded && !statusPayload.error) {
		const budget = statusPayload.turnBudget;
		statusPayload.error = budget
			? turnBudgetExceededMessage(budget, budget.turnCount)
			: "Subagent exceeded turn budget.";
	}
	statusPayload.endedAt = runEndedAt;
	statusPayload.lastUpdate = runEndedAt;
	statusPayload.sessionFile = effectiveSessionFile;
	statusPayload.totalCost = finalTotalCost;
	if (statusPayload.state === "failed" && !statusPayload.error) {
		const failedStep = statusPayload.steps.find((s) => s.status === "failed");
		if (failedStep?.agent) {
			statusPayload.error = `Step failed: ${failedStep.agent}`;
		}
	}
	writeStatusPayload(run);
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.run.completed",
			lifecycleArtifactVersion: SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
			ts: runEndedAt,
			runId: id,
			status: statusPayload.state,
			durationMs: runEndedAt - overallStartTime,
			totalTokens: statusPayload.totalTokens,
			totalCost: finalTotalCost,
		}),
	);
	writeRunLog(logPath, {
		id,
		mode: statusPayload.mode,
		cwd,
		startedAt: overallStartTime,
		endedAt: runEndedAt,
		steps: statusPayload.steps.map((step) => ({
			agent: step.agent,
			status: step.status,
			durationMs: step.durationMs,
		})),
		summary,
		truncated,
		artifactsDir,
		sessionFile: effectiveSessionFile,
	});

	try {
		writeAtomicJson(resultPath, {
			lifecycleArtifactVersion: SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
			id,
			agent: agentName,
			mode: resultMode,
			success:
				!run.stopped &&
				!run.timedOut &&
				!run.turnBudgetExceeded &&
				!run.interrupted &&
				results.every((r) => r.success),
			state: run.stopped
				? "stopped"
				: run.timedOut || run.turnBudgetExceeded
					? "failed"
					: run.interrupted
						? "paused"
						: results.every((r) => r.success)
							? "complete"
							: "failed",
			summary: run.stopped
				? stopMessage
				: run.timedOut
					? (timeoutMessage ?? "Subagent timed out.")
					: run.turnBudgetExceeded
						? (statusPayload.error ?? "Subagent exceeded turn budget.")
						: run.interrupted
							? "Paused after interrupt. Waiting for explicit next action."
							: summary,
			...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
			...(config.deadlineAt !== undefined ? { deadlineAt: config.deadlineAt } : {}),
			...(statusPayload.turnBudget ? { turnBudget: statusPayload.turnBudget } : {}),
			...(statusPayload.turnBudgetExceeded ? { turnBudgetExceeded: true } : {}),
			...(statusPayload.wrapUpRequested ? { wrapUpRequested: true } : {}),
			...(statusPayload.toolBudget ? { toolBudget: statusPayload.toolBudget } : {}),
			...(statusPayload.toolBudgetBlocked ? { toolBudgetBlocked: true } : {}),
			...(run.stopped
				? { stopped: true, error: stopMessage }
				: run.timedOut
					? { timedOut: true, error: timeoutMessage ?? "Subagent timed out." }
					: run.turnBudgetExceeded
						? { error: statusPayload.error ?? "Subagent exceeded turn budget." }
						: {}),
			results: results.map((r) => ({
				childId: r.childId,
				description: r.description,
				permissions: r.permissions,
				agent: r.agent,
				output: r.output,
				error: r.error,
				protocolError: r.protocolError,
				success: r.success,
				skipped: r.skipped || undefined,
				interrupted: r.interrupted || undefined,
				timedOut: r.timedOut || undefined,
				stopped: r.stopped || undefined,
				turnBudget: r.turnBudget,
				turnBudgetExceeded: r.turnBudgetExceeded || undefined,
				wrapUpRequested: r.wrapUpRequested || undefined,
				toolBudget: r.toolBudget,
				toolBudgetBlocked: r.toolBudgetBlocked || undefined,
				sessionFile: r.sessionFile,
				intercomTarget: r.intercomTarget,
				model: r.model,
				attemptedModels: r.attemptedModels,
				modelAttempts: r.modelAttempts,
				totalCost: r.totalCost,
				usageRequests: r.usageRequests,
				usage:
					r.receiptUsage ??
					r.modelAttempts?.reduce((total, attempt) => {
						if (attempt.usage)
							for (const key of Object.keys(total) as Array<keyof Usage>) total[key] += attempt.usage[key] ?? 0;
						return total;
					}, emptyUsage()),
				artifactPaths: r.artifactPaths,
				truncated: r.truncated,
				transcriptPath: r.transcriptPath,
				transcriptError: r.transcriptError,
				structuredOutput: r.structuredOutput,
				structuredOutputPath: r.structuredOutputPath,
				structuredOutputSchemaPath: r.structuredOutputSchemaPath,
				acceptance: r.acceptance,
				watchdog: r.watchdog,
			})),
			outputs,
			workflowGraph: statusPayload.workflowGraph,
			exitCode:
				run.stopped || run.timedOut || run.turnBudgetExceeded
					? 1
					: run.interrupted || results.every((r) => r.success)
						? 0
						: 1,
			timestamp: runEndedAt,
			durationMs: runEndedAt - overallStartTime,
			totalTokens: statusPayload.totalTokens,
			totalCost: finalTotalCost,
			truncated,
			artifactsDir,
			cwd,
			asyncDir,
			sessionId: config.sessionId,
			sessionFile: effectiveSessionFile,
			intercomTarget: config.controlIntercomTarget,
			...(taskIndex !== undefined && { taskIndex }),
			...(totalTasks !== undefined && { totalTasks }),
		});
	} catch (err) {
		console.error(`Failed to write result file ${resultPath}:`, err);
	}
}
