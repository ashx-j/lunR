// Resolves, interrupts, resumes and steers nested runs: async runs started by a subagent child.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { resolveSubagentIntercomTarget } from "../../intercom/intercom-bridge.ts";
import { deliverInterruptRequest, requestAsyncSteer } from "../background/control-channel.ts";
import { waitForSteeringAction } from "../background/steering.ts";
import { reconcileAsyncRun } from "../background/stale-run-reconciler.ts";
import {
	type NestedRunResolutionScope,
	resolveInheritedNestedRouteFromEnv,
	resolveNestedParentAddressFromEnv,
	resolveNestedAsyncDir,
	readNestedControlResults,
	writeNestedControlRequest,
} from "../shared/nested-events.ts";
import type { ResolvedSubagentRunId } from "../background/run-id-resolver.ts";
import { type NestedRunSummary, type Details, RESULTS_DIR } from "../../shared/types.ts";
import type { ExecutorDeps } from "./executor-types.ts";

export function nestedResolutionScopeForExecutor(deps: ExecutorDeps): NestedRunResolutionScope | undefined {
	if (deps.allowMutatingManagementActions !== false) return undefined;
	const route = resolveInheritedNestedRouteFromEnv();
	const address = route ? resolveNestedParentAddressFromEnv() : undefined;
	return {
		routes: route ? [route] : [],
		...(address
			? {
					descendantOf: {
						parentRunId: address.parentRunId,
						...(address.parentStepIndex !== undefined ? { parentStepIndex: address.parentStepIndex } : {}),
					},
				}
			: {}),
	};
}

// Foreground and nested run records keep none of these; the revive code reads them with fallbacks
// (the description falls back to the agent, permissions to "read-only", the model to the tier).
export type NoRecordedChildConfig = {
	childId?: undefined;
	description?: undefined;
	permissions?: undefined;
	model?: undefined;
	thinking?: undefined;
	modelSelection?: undefined;
};

export type NestedResumeSourceTarget = {
	kind: "revive";
	source: "nested";
	runId: string;
	state: "complete" | "failed" | "paused" | "stopped";
	agent: string;
	index: number;
	intercomTarget: string;
	cwd?: string;
	sessionFile: string;
} & NoRecordedChildConfig;

function nestedRunSessionFile(run: NestedRunSummary): string | undefined {
	return run.sessionFile ?? (run.steps?.length === 1 ? run.steps[0]?.sessionFile : undefined);
}

function nestedRunAgent(run: NestedRunSummary): string | undefined {
	return run.agent ?? run.agents?.[0] ?? (run.steps?.length === 1 ? run.steps[0]?.agent : undefined);
}

function pathWithin(base: string, candidate: string): boolean {
	const resolvedBase = path.resolve(base);
	const resolvedCandidate = path.resolve(candidate);
	return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`);
}

function validateNestedSessionFile(run: NestedRunSummary, trustedSessionRoots: string[]): string {
	const sessionFile = nestedRunSessionFile(run);
	if (!sessionFile) throw new Error(`Nested run '${run.id}' does not have a persisted session file to resume from.`);
	if (path.extname(sessionFile) !== ".jsonl")
		throw new Error(`Nested run '${run.id}' session file must be a .jsonl file: ${sessionFile}`);
	const resolved = path.resolve(sessionFile);
	if (!path.isAbsolute(sessionFile))
		throw new Error(`Nested run '${run.id}' session file must be absolute: ${sessionFile}`);
	if (!fs.existsSync(resolved)) throw new Error(`Nested run '${run.id}' session file does not exist: ${sessionFile}`);
	const stat = fs.lstatSync(resolved);
	if (!stat.isFile() || stat.isSymbolicLink())
		throw new Error(`Nested run '${run.id}' session file is not a regular file: ${sessionFile}`);
	const realSessionFile = fs.realpathSync(resolved);
	const trustedRoots = trustedSessionRoots.filter((root) => fs.existsSync(root)).map((root) => fs.realpathSync(root));
	if (!trustedRoots.some((root) => pathWithin(root, realSessionFile))) {
		throw new Error(`Nested run '${run.id}' session file is outside trusted nested session roots: ${sessionFile}`);
	}
	if (!realSessionFile.split(path.sep).includes(run.id)) {
		throw new Error(
			`Nested run '${run.id}' session file is not under that nested run's session directory: ${sessionFile}`,
		);
	}
	return realSessionFile;
}

export function resolveNestedResumeTarget(
	match: ResolvedSubagentRunId & { kind: "nested" },
	trustedSessionRoots: string[],
): NestedResumeSourceTarget {
	const run = match.match.run;
	if (run.state === "running" || run.state === "queued")
		throw new Error(`Nested run '${run.id}' is live; route the follow-up to the owner process instead.`);
	const agent = nestedRunAgent(run);
	if (!agent) throw new Error(`Could not determine child agent for nested run '${run.id}'.`);
	const state =
		run.state === "complete" || run.state === "failed" || run.state === "paused" || run.state === "stopped"
			? run.state
			: "failed";
	const asyncDir = resolveNestedAsyncDir(match.match.rootRunId, run);
	return {
		kind: "revive",
		source: "nested",
		runId: run.id,
		state,
		agent,
		index: 0,
		intercomTarget: resolveSubagentIntercomTarget(run.id, agent, 0),
		cwd: asyncDir ? path.dirname(asyncDir) : undefined,
		sessionFile: validateNestedSessionFile(run, trustedSessionRoots),
	};
}

async function waitForNestedControlResult(
	target: ResolvedSubagentRunId & { kind: "nested" },
	requestId: string,
	timeoutMs = 1_000,
) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const result = readNestedControlResults(target.match.route).find(
			(candidate) => candidate.requestId === requestId && candidate.targetRunId === target.match.run.id,
		);
		if (result) return result;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return undefined;
}

async function sendNestedControlRequest(
	target: ResolvedSubagentRunId & { kind: "nested" },
	action: "interrupt" | "resume",
	message?: string,
) {
	const requestId = randomUUID();
	writeNestedControlRequest(target.match.route, {
		ts: Date.now(),
		requestId,
		targetRunId: target.match.run.id,
		action,
		...(message ? { message } : {}),
	});
	return waitForNestedControlResult(target, requestId);
}

function directNestedAsyncInterrupt(
	target: ResolvedSubagentRunId & { kind: "nested" },
): AgentToolResult<Details> | undefined {
	const run = target.match.run;
	const asyncDir = resolveNestedAsyncDir(target.match.rootRunId, run);
	if (!asyncDir) return undefined;
	const status = reconcileAsyncRun(asyncDir, {
		resultsDir: path.join(RESULTS_DIR, "nested", target.match.rootRunId),
	}).status;
	const pid = typeof status?.pid === "number" && status.pid > 0 ? status.pid : run.pid;
	if (!status || status.state !== "running" || typeof pid !== "number" || pid <= 0) return undefined;
	try {
		deliverInterruptRequest({ asyncDir, pid, source: "nested-interrupt" });
		return {
			content: [{ type: "text", text: `Interrupt requested for nested async run ${run.id}.` }],
			details: { mode: "management", results: [] },
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			content: [{ type: "text", text: `Failed to interrupt nested async run ${run.id}: ${message}` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
}

async function directNestedAsyncSteer(input: {
	target: ResolvedSubagentRunId & { kind: "nested" };
	message: string;
	index?: number;
	signal?: AbortSignal;
}): Promise<AgentToolResult<Details> | undefined> {
	const run = input.target.match.run;
	const asyncDir = resolveNestedAsyncDir(input.target.match.rootRunId, run);
	if (!asyncDir) return undefined;
	const status = reconcileAsyncRun(asyncDir, {
		resultsDir: path.join(RESULTS_DIR, "nested", input.target.match.rootRunId),
	}).status;
	if (!status || (status.state !== "running" && status.state !== "queued")) return undefined;
	const steps = status.steps ?? [];
	if (input.index !== undefined) {
		if (input.index < 0 || input.index >= steps.length)
			return {
				content: [
					{
						type: "text",
						text: `Nested async run ${run.id} has ${steps.length} children. Index ${input.index} is out of range.`,
					},
				],
				isError: true,
				details: { mode: "management", results: [] },
			};
		const step = steps[input.index];
		if (step && step.status !== "running" && step.status !== "pending")
			return {
				content: [
					{
						type: "text",
						text: `Nested async run ${run.id} child ${input.index} is ${step.status} and cannot be steered.`,
					},
				],
				isError: true,
				details: { mode: "management", results: [] },
			};
	}
	const runningIndexes = steps
		.map((step, index) => (step.status === "running" ? index : undefined))
		.filter((index): index is number => index !== undefined);
	const effectiveTargetIndex =
		input.index ??
		(status.mode === "single" && runningIndexes.length === 0 && steps[0]?.status === "pending" ? 0 : undefined);
	const targetIndexes = effectiveTargetIndex !== undefined ? [effectiveTargetIndex] : runningIndexes;
	if (targetIndexes.length === 0)
		return {
			content: [{ type: "text", text: `Nested async run ${run.id} has no running child to steer.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	const requestId = randomUUID();
	try {
		requestAsyncSteer(asyncDir, {
			message: input.message,
			...(effectiveTargetIndex !== undefined ? { targetIndex: effectiveTargetIndex } : { targetIndexes }),
			source: "nested-steer",
			id: requestId,
		});
	} catch (error) {
		return {
			content: [
				{
					type: "text",
					text: `Failed to queue steering for nested async run ${run.id}: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	const targets = targetIndexes.map((index) => ({
		index,
		state: steps[index]?.status === "pending" ? ("scheduled" as const) : ("pending" as const),
	}));
	if (targets.every((target) => target.state === "scheduled")) {
		const scheduled = { requestId, state: "scheduled" as const, sourceRunId: run.id, targets };
		return {
			content: [{ type: "text", text: `Steering scheduled for nested async run ${run.id} (request ${requestId}).` }],
			details: { mode: "management", results: [], steering: scheduled },
		};
	}
	const waited = await waitForSteeringAction({
		asyncDir,
		sourceRunId: run.id,
		requestId,
		timeoutMs: 3_000,
		signal: input.signal,
	});
	const result = waited ?? { requestId, state: "pending" as const, sourceRunId: run.id, targets };
	const stateText =
		result.state === "delivered"
			? "delivered"
			: result.state === "failed"
				? "failed"
				: result.state === "partial"
					? "partial"
					: "pending";
	return {
		content: [{ type: "text", text: `Steering ${stateText} for nested async run ${run.id} (request ${requestId}).` }],
		...(result.state === "failed" || result.state === "partial" ? { isError: true } : {}),
		details: { mode: "management", results: [], steering: result },
	};
}

export async function interruptNestedRun(
	target: ResolvedSubagentRunId & { kind: "nested" },
): Promise<AgentToolResult<Details>> {
	const run = target.match.run;
	if (run.state === "complete")
		return {
			content: [{ type: "text", text: `Nested run ${run.id} is already complete and cannot be interrupted.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	if (run.state === "failed")
		return {
			content: [{ type: "text", text: `Nested run ${run.id} has failed and cannot be interrupted.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	if (run.state === "paused")
		return {
			content: [{ type: "text", text: `Nested run ${run.id} is already paused.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	const result = await sendNestedControlRequest(target, "interrupt");
	if (result)
		return {
			content: [{ type: "text", text: result.message }],
			isError: result.ok ? undefined : true,
			details: { mode: "management", results: [] },
		};
	const direct = directNestedAsyncInterrupt(target);
	if (direct) return direct;
	return {
		content: [
			{
				type: "text",
				text: `Nested run ${run.id} owner is not reachable and no safe direct async interrupt fallback is available.`,
			},
		],
		isError: true,
		details: { mode: "management", results: [] },
	};
}

export async function resumeLiveNestedRun(input: {
	target: ResolvedSubagentRunId & { kind: "nested" };
	message: string;
}): Promise<AgentToolResult<Details>> {
	const run = input.target.match.run;
	const result = await sendNestedControlRequest(input.target, "resume", input.message);
	if (result)
		return {
			content: [{ type: "text", text: result.message }],
			isError: result.ok ? undefined : true,
			details: { mode: "management", results: [] },
		};
	return {
		content: [
			{
				type: "text",
				text: `Nested run ${run.id} appears live but its owner route is not reachable. Wait for completion, then retry action='resume'.`,
			},
		],
		isError: true,
		details: { mode: "management", results: [] },
	};
}

export async function steerNestedRun(input: {
	target: ResolvedSubagentRunId & { kind: "nested" };
	message: string;
	index?: number;
	signal?: AbortSignal;
}): Promise<AgentToolResult<Details>> {
	const run = input.target.match.run;
	if (run.state !== "running" && run.state !== "queued")
		return {
			content: [{ type: "text", text: `Nested run ${run.id} is ${run.state} and cannot be steered.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	const direct = await directNestedAsyncSteer(input);
	if (direct) return direct;
	return {
		content: [
			{
				type: "text",
				text: `Nested run ${run.id} is not a live async Pi child session with a steering inbox. action='steer' cannot target foreground nested runs.`,
			},
		],
		isError: true,
		details: { mode: "management", results: [] },
	};
}
