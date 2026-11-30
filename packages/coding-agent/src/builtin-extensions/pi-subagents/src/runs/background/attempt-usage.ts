// Sums a step's model attempts into usage, token and cost totals.

import { tokenUsageFromUsage } from "../../shared/session-tokens.ts";
import type { CostSummary, ModelAttempt, TokenUsage, Usage } from "../../shared/types.ts";

export function emptyUsage(): Required<Usage> {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		turns: 0,
		unknownRequests: 0,
		partialRequests: 0,
		unknownCosts: 0,
	};
}

export function tokenUsageFromAttempts(attempts: ModelAttempt[] | undefined): TokenUsage | null {
	if (!attempts?.some((attempt) => attempt.usage)) return null;
	const usage = emptyUsage();
	for (const attempt of attempts)
		if (attempt.usage) {
			for (const key of Object.keys(usage) as Array<keyof Usage>) usage[key] += attempt.usage[key] ?? 0;
		}
	return tokenUsageFromUsage(usage);
}

export function costSummaryFromAttempts(attempts: ModelAttempt[] | undefined): CostSummary | undefined {
	if (!attempts || attempts.length === 0) return undefined;
	let inputTokens = 0;
	let outputTokens = 0;
	let costUsd = 0;
	for (const attempt of attempts) {
		inputTokens += (attempt.usage?.input ?? 0) + (attempt.usage?.cacheRead ?? 0) + (attempt.usage?.cacheWrite ?? 0);
		outputTokens += attempt.usage?.output ?? 0;
		costUsd += attempt.usage?.cost ?? 0;
	}
	return inputTokens > 0 || outputTokens > 0 || costUsd > 0 ? { inputTokens, outputTokens, costUsd } : undefined;
}
