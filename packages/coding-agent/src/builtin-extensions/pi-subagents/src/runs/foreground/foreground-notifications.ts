// Control notices and result intercom messages a foreground run sends to its parent.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type IntercomBridgeState, resolveSubagentIntercomTarget } from "../../intercom/intercom-bridge.ts";
import {
	attachNestedChildrenToResultChildren,
	buildSubagentResultIntercomPayload,
	deliverSubagentResultIntercomEvent,
	formatSubagentResultReceipt,
	resolveSubagentResultStatus,
	stripDetailsOutputsForIntercomReceipt,
} from "../../intercom/result-intercom.ts";
import {
	type ControlEvent,
	type Details,
	type NestedRunSummary,
	type ResolvedControlConfig,
	type SingleResult,
	SUBAGENT_CONTROL_EVENT,
	SUBAGENT_CONTROL_INTERCOM_EVENT,
	type SubagentRunMode,
} from "../../shared/types.ts";
import { getSingleResultOutput } from "../../shared/utils.ts";
import {
	formatControlIntercomMessage,
	formatControlNoticeMessage,
	shouldNotifyControlEvent,
} from "../shared/subagent-control.ts";
import type { ExecutionContextData, ExecutorDeps } from "./executor-types.ts";

function emitControlNotification(input: {
	pi: ExtensionAPI;
	controlConfig: ResolvedControlConfig;
	intercomBridge: IntercomBridgeState;
	event: ControlEvent;
}): void {
	if (!shouldNotifyControlEvent(input.controlConfig, input.event)) return;
	const childIntercomTarget = input.intercomBridge.active
		? resolveSubagentIntercomTarget(input.event.runId, input.event.agent, input.event.index)
		: undefined;
	const payload = {
		event: input.event,
		source: "foreground" as const,
		childIntercomTarget,
		noticeText: formatControlNoticeMessage(input.event, childIntercomTarget),
	};
	if (input.controlConfig.notifyChannels.includes("event")) {
		input.pi.events.emit(SUBAGENT_CONTROL_EVENT, payload);
	}
	if (
		input.event.type !== "active_long_running" &&
		input.controlConfig.notifyChannels.includes("intercom") &&
		input.intercomBridge.active &&
		input.intercomBridge.orchestratorTarget
	) {
		input.pi.events.emit(SUBAGENT_CONTROL_INTERCOM_EVENT, {
			...payload,
			to: input.intercomBridge.orchestratorTarget,
			message: formatControlIntercomMessage(input.event, childIntercomTarget),
		});
	}
}

function resultSummaryForIntercom(result: SingleResult): string {
	const output = getSingleResultOutput(result);
	if (result.exitCode !== 0 && result.error) {
		return output ? `${result.error}\n\nOutput:\n${output}` : result.error;
	}
	const summary = output || result.error || "(no output)";
	// Inline mode sends the reply as the summary, so name the saved output file too: a relative
	// `output` lands in the run's directory, not where the model would guess.
	const reference = result.outputReference?.message;
	return reference && !summary.includes(reference) ? `${summary}\n\n${reference}` : summary;
}

export function createForegroundControlNotifier(
	data: Pick<ExecutionContextData, "controlConfig" | "intercomBridge">,
	deps: Pick<ExecutorDeps, "pi">,
): (event: ControlEvent) => void {
	return (event) =>
		emitControlNotification({
			pi: deps.pi,
			controlConfig: data.controlConfig,
			intercomBridge: data.intercomBridge,
			event,
		});
}

async function emitForegroundResultIntercom(input: {
	pi: ExtensionAPI;
	intercomBridge: IntercomBridgeState;
	runId: string;
	mode: SubagentRunMode;
	results: SingleResult[];
	chainSteps?: number;
	nestedChildren?: NestedRunSummary[];
}): Promise<ReturnType<typeof buildSubagentResultIntercomPayload> | null> {
	if (!input.intercomBridge.active || !input.intercomBridge.orchestratorTarget) return null;
	const children = input.results.flatMap((result, index) =>
		result.detached
			? []
			: [
					{
						agent: result.agent,
						status: resolveSubagentResultStatus({
							exitCode: result.exitCode,
							interrupted: result.interrupted,
							detached: result.detached,
						}),
						summary: resultSummaryForIntercom(result),
						index,
						artifactPath: result.artifactPaths?.outputPath,
						sessionPath: result.sessionFile,
						intercomTarget: resolveSubagentIntercomTarget(input.runId, result.agent, index),
					},
				],
	);
	if (children.length === 0) return null;
	const payload = buildSubagentResultIntercomPayload({
		to: input.intercomBridge.orchestratorTarget,
		runId: input.runId,
		mode: input.mode,
		source: "foreground",
		children: attachNestedChildrenToResultChildren(input.runId, children, input.nestedChildren),
		...(typeof input.chainSteps === "number" ? { chainSteps: input.chainSteps } : {}),
	});
	const delivered = await deliverSubagentResultIntercomEvent(input.pi.events, payload);
	if (!delivered) return null;
	return payload;
}

export async function maybeBuildForegroundIntercomReceipt(input: {
	pi: ExtensionAPI;
	intercomBridge: IntercomBridgeState;
	runId: string;
	mode: SubagentRunMode;
	details: Details;
	nestedChildren?: NestedRunSummary[];
}): Promise<{ text: string; details: Details } | null> {
	const payload = await emitForegroundResultIntercom({
		pi: input.pi,
		intercomBridge: input.intercomBridge,
		runId: input.runId,
		mode: input.mode,
		results: input.details.results,
		...(typeof input.details.totalSteps === "number" ? { chainSteps: input.details.totalSteps } : {}),
		...(input.nestedChildren?.length ? { nestedChildren: input.nestedChildren } : {}),
	});
	if (!payload) return null;
	// The receipt replaces the result text, so output files that failed to save must be named here.
	const warnings = input.details.results.flatMap((result) =>
		result.outputSaveError ? [`Output warning (${result.agent}): ${result.outputSaveError}`] : [],
	);
	return {
		text: [formatSubagentResultReceipt({ mode: input.mode, runId: input.runId, payload }), ...warnings].join("\n"),
		details: stripDetailsOutputsForIntercomReceipt(input.details),
	};
}
