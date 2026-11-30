type RequestParams = {
	action?: string;
	task?: unknown;
	tasks?: unknown[];
	chain?: unknown[];
};

const LAUNCH_COMPATIBLE_ACTIONS = new Set(["schedule", "append-step", "resume", "steer"]);

// Grok fills the flat schema, so a real single launch also carries dummy tasks/chain.
// Edits the caller's fresh copy in place.
function omitDummyFanoutBesideTask<T extends RequestParams>(params: T): T {
	if (typeof params.task === "string" && params.task.length > 0) {
		delete params.tasks;
		delete params.chain;
	}
	return params;
}

function omitExecutionModeActionAlias<T extends RequestParams>(params: T): T {
	const action = params.action?.toLowerCase();
	if (action === "single" && params.task !== undefined) {
		const rest = { ...params };
		delete rest.action;
		return omitDummyFanoutBesideTask(rest);
	}
	if ((action === "parallel" || action === "tasks") && (params.tasks?.length ?? 0) > 0) {
		const rest = { ...params };
		delete rest.action;
		return rest;
	}
	return params;
}

function hasLaunchFields(params: RequestParams): boolean {
	return (
		params.task !== undefined ||
		(Array.isArray(params.tasks) && params.tasks.length > 0) ||
		(Array.isArray(params.chain) && params.chain.length > 0)
	);
}

function omitConflictingControlAction<T extends RequestParams>(params: T): T {
	const action = params.action?.toLowerCase();
	if (!action || LAUNCH_COMPATIBLE_ACTIONS.has(action) || !hasLaunchFields(params)) return params;
	const rest = { ...params };
	delete rest.action;
	return omitDummyFanoutBesideTask(rest);
}

/** Drop execution-mode aliases and control actions mixed into a launch payload. */
export function resolveSubagentRequestParams<T extends RequestParams>(params: T): T {
	return omitConflictingControlAction(omitExecutionModeActionAlias(params));
}
