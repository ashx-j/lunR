// Steering in a background run: routing steer requests to child steps, their acks and the steering lifecycle in status.json and events.jsonl.
import * as fs from "node:fs";
import * as path from "node:path";
import { enqueueStepSteer, type SteerAck, type SteerCapability, type SteerRequest } from "./control-channel.ts";
import type { SteeringTargetState, SteeringTargetStatus } from "../../shared/types.ts";
import {
	createSteeringStatus,
	recordSteeringRequest,
	steeringStatus,
	terminalSteeringNoticeState,
	updateSteeringTarget,
} from "./steering.ts";
import { appendJsonl } from "./runner-event-log.ts";
import { type RunState, writeStatusPayload } from "./runner-state.ts";

function steeringMarkerPath(run: RunState, requestId: string): string {
	return path.join(run.asyncDir, "control", "steer-recovery", `${Buffer.from(requestId).toString("base64url")}.json`);
}

export function markSteeringAttention(run: RunState, index: number): void {
	const { statusPayload } = run;
	const step = statusPayload.steps[index];
	if (step) step.activityState = "needs_attention";
	statusPayload.activityState = "needs_attention";
}

export function emitSteeringEvent(
	run: RunState,
	type: string,
	request: SteerRequest,
	index?: number,
	extra: Record<string, unknown> = {},
): void {
	const { eventsPath, id } = run;
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type,
			ts: Date.now(),
			runId: id,
			requestId: request.id,
			...(index !== undefined ? { index } : {}),
			...extra,
		}),
	);
}

function emitSteeringNotice(
	run: RunState,
	requestId: string,
	state: "failed" | "partial" | "recovered",
	message: string,
): void {
	const { eventsPath, id, config } = run;
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.steering.notice",
			ts: Date.now(),
			runId: id,
			requestId,
			state,
			message,
			...(config.sessionId ? { currentSessionId: config.sessionId } : {}),
		}),
	);
}

function recordSteeringLifecycle(
	run: RunState,
	request: SteerRequest,
	targets: Array<{ index: number; state: SteeringTargetState; reason?: string }>,
): void {
	const { statusPayload } = run;
	const lifecycle = steeringStatus(statusPayload);
	recordSteeringRequest(lifecycle, {
		id: request.id,
		requestedAt: request.ts,
		source: request.source,
		message: request.message,
		targets,
	});
	for (const target of targets) {
		const step = statusPayload.steps[target.index];
		if (!step) continue;
		step.steering ??= createSteeringStatus();
		recordSteeringRequest(step.steering, {
			id: request.id,
			requestedAt: request.ts,
			source: request.source,
			message: request.message,
			targets: [target],
		});
	}
}

export function updateSteeringLifecycleTarget(
	run: RunState,
	requestId: string,
	index: number,
	state: SteeringTargetState,
	now: number,
	fields: Pick<SteeringTargetStatus, "reason" | "replacementRunId"> = {},
): SteeringTargetStatus | undefined {
	const { statusPayload } = run;
	const updated = updateSteeringTarget(steeringStatus(statusPayload), requestId, index, state, now, fields);
	const step = statusPayload.steps[index];
	if (step?.steering) updateSteeringTarget(step.steering, requestId, index, state, now, fields);
	return updated;
}

export function emitTerminalSteeringNotice(run: RunState, requestId: string, failureMessage: string): void {
	const { statusPayload, id } = run;
	// Question outcomes are reconciled by the supervisor channel, not actionable steering notices.
	if (
		steeringStatus(statusPayload).recent.find((request) => request.id === requestId)?.source === "supervisor-question"
	)
		return;
	const state = terminalSteeringNoticeState(steeringStatus(statusPayload), requestId);
	if (state === "partial")
		emitSteeringNotice(run, requestId, "partial", `Steering partially delivered for run ${id}.`);
	else if (state === "failed") emitSteeringNotice(run, requestId, "failed", failureMessage);
}

/** Routes a steer request to its target steps and records the outcome per target. */
export function deliverSteerRequest(run: RunState, request: SteerRequest): void {
	const { statusPayload, id, steeringCapabilities, asyncDir } = run;
	if (statusPayload.state !== "running") {
		const reason = `run became ${statusPayload.state} before steering request was consumed`;
		const indexes =
			request.targetIndex !== undefined
				? [request.targetIndex]
				: request.targetIndexes?.length
					? request.targetIndexes
					: statusPayload.steps.map((_, index) => index);
		const targets = indexes.map((index) => ({ index, state: "failed" as const, reason }));
		recordSteeringLifecycle(run, request, targets);
		emitSteeringEvent(run, "subagent.steer.requested", request, undefined, { targets });
		for (const target of targets) emitSteeringEvent(run, "subagent.steer.failed", request, target.index, { reason });
		emitTerminalSteeringNotice(run, request.id, `Steering failed for run ${id}: ${reason}.`);
		statusPayload.lastUpdate = Date.now();
		writeStatusPayload(run);
		return;
	}
	const runningIndexes = statusPayload.steps
		.map((step, index) => ({ step, index }))
		.filter(({ step }) => step.status === "running")
		.map(({ index }) => index);
	const targets =
		request.targetIndex !== undefined
			? [request.targetIndex]
			: request.targetIndexes?.length
				? request.targetIndexes
				: runningIndexes.length > 0
					? runningIndexes
					: statusPayload.mode === "single" && statusPayload.steps[0]?.status === "pending"
						? [0]
						: [];
	const now = Date.now();
	const targetStates = targets.map((index) => {
		const step = statusPayload.steps[index];
		if (!step) return { index, state: "failed" as const, reason: "child index out of range" };
		if (step.status === "pending") return { index, state: "scheduled" as const };
		if (step.status !== "running") return { index, state: "failed" as const, reason: `child is ${step.status}` };
		if (steeringCapabilities.get(index)?.supported === false)
			return { index, state: "failed" as const, reason: "child Pi session does not support steering" };
		return { index, state: "routed" as const };
	});
	recordSteeringLifecycle(run, request, targetStates);
	emitSteeringEvent(run, "subagent.steer.requested", request, undefined, { targets: targetStates });
	for (const target of targetStates) {
		if (target.state === "routed") {
			try {
				enqueueStepSteer(asyncDir, target.index, request);
				updateSteeringLifecycleTarget(run, request.id, target.index, "routed", now);
				emitSteeringEvent(run, "subagent.steer.routed", request, target.index);
			} catch (error) {
				markSteeringAttention(run, target.index);
				updateSteeringLifecycleTarget(run, request.id, target.index, "failed", now, {
					reason: error instanceof Error ? error.message : String(error),
				});
				emitSteeringEvent(run, "subagent.steer.failed", request, target.index, {
					reason: error instanceof Error ? error.message : String(error),
				});
			}
		} else if (target.state === "failed") {
			markSteeringAttention(run, target.index);
			emitSteeringEvent(run, "subagent.steer.failed", request, target.index, { reason: target.reason });
		} else {
			emitSteeringEvent(run, "subagent.steer.scheduled", request, target.index);
		}
	}
	emitTerminalSteeringNotice(run, request.id, `Steering failed for run ${id}: no requested child remained steerable.`);
	statusPayload.lastUpdate = now;
	writeStatusPayload(run);
}

/** Records a child's ack (delivered or failed) for a routed steer request. */
export function consumeSteerAck(run: RunState, ack: SteerAck): void {
	const { statusPayload, id } = run;
	const lifecycle = steeringStatus(statusPayload);
	const request = lifecycle.recent.find((candidate) => candidate.id === ack.requestId);
	if (!request || !request.targets.some((target) => target.index === ack.index)) return;
	const late = fs.existsSync(steeringMarkerPath(run, ack.requestId));
	const now = Date.now();
	if (ack.state === "delivered") {
		updateSteeringLifecycleTarget(run, ack.requestId, ack.index, late ? "late" : "delivered", now, {
			reason: late ? "acknowledged after recovery commit" : undefined,
		});
		emitSteeringEvent(
			run,
			"subagent.steer.delivered",
			{ type: "steer", id: ack.requestId, ts: now, message: ack.message },
			ack.index,
			{ late, message: ack.message },
		);
	} else {
		markSteeringAttention(run, ack.index);
		updateSteeringLifecycleTarget(run, ack.requestId, ack.index, "failed", now, { reason: ack.message });
		emitSteeringEvent(
			run,
			"subagent.steer.failed",
			{ type: "steer", id: ack.requestId, ts: now, message: ack.message },
			ack.index,
			{ reason: ack.message },
		);
	}
	emitTerminalSteeringNotice(run, ack.requestId, `Steering failed for run ${id}: ${ack.message}`);
	statusPayload.lastUpdate = now;
	writeStatusPayload(run);
}

/** Delivers the steer requests that waited for the step at `flatIndex` to start. */
export function flushPendingStepSteers(run: RunState, flatIndex: number): void {
	const { pendingStepSteers } = run;
	const remaining: SteerRequest[] = [];
	for (const request of pendingStepSteers.splice(0)) {
		if (request.targetIndex === undefined) deliverSteerRequest(run, { ...request, targetIndex: flatIndex });
		else if (request.targetIndex === flatIndex) deliverSteerRequest(run, request);
		else remaining.push(request);
	}
	pendingStepSteers.push(...remaining);
}

/** The control inbox's steer handler: delivers now and keeps a copy for a step that has not started yet. */
export function handleSteerRequest(run: RunState, request: SteerRequest): void {
	const { statusPayload, pendingStepSteers } = run;
	const targetStep = request.targetIndex !== undefined ? statusPayload.steps[request.targetIndex] : undefined;
	if (targetStep?.status === "pending") {
		deliverSteerRequest(run, request);
		pendingStepSteers.push(request);
	} else if (
		request.targetIndexes !== undefined ||
		request.targetIndex !== undefined ||
		statusPayload.steps.some((step) => step.status === "running")
	) {
		deliverSteerRequest(run, request);
	} else {
		deliverSteerRequest(run, request);
		pendingStepSteers.push(request);
	}
}

/** The control inbox's capability handler: fails open steer targets on a child that cannot be steered. */
export function handleSteerCapability(run: RunState, capability: SteerCapability): void {
	const { steeringCapabilities, statusPayload, id } = run;
	steeringCapabilities.set(capability.index, capability);
	if (!capability.supported) {
		const now = Date.now();
		const lifecycle = steeringStatus(statusPayload);
		for (const request of lifecycle.recent) {
			if (
				!request.targets.some(
					(target) =>
						target.index === capability.index && (target.state === "routed" || target.state === "scheduled"),
				)
			)
				continue;
			markSteeringAttention(run, capability.index);
			updateSteeringLifecycleTarget(run, request.id, capability.index, "failed", now, {
				reason: "child Pi session does not support steering",
			});
			emitSteeringEvent(
				run,
				"subagent.steer.failed",
				{
					type: "steer",
					id: request.id,
					ts: request.requestedAt,
					message: "child Pi session does not support steering",
				},
				capability.index,
				{ reason: "child Pi session does not support steering" },
			);
			emitTerminalSteeringNotice(
				run,
				request.id,
				`Steering failed for run ${id}: child ${capability.index} does not support steering.`,
			);
		}
		statusPayload.lastUpdate = now;
		writeStatusPayload(run);
	}
}
