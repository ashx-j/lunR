import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readSkillContent, resolveSkillPath } from "./prompt-loader.ts";
import type { SkillLoadedDetails } from "./skill-loaded-renderer.ts";

export interface PendingSkillMessage {
	customType: "skill-loaded";
	content: string;
	display: true;
	details: SkillLoadedDetails;
}

type SkillMessageResolution =
	| { kind: "none" }
	| { kind: "ready"; message: PendingSkillMessage }
	| { kind: "error"; error: string };

function normalizeSkillName(skillName: string): string {
	return skillName.startsWith("skill:") ? skillName.slice("skill:".length) : skillName;
}

function isPathResolvableSkillName(skillName: string): boolean {
	if (skillName === "." || skillName === "..") return false;
	if (skillName.includes("/")) return false;
	if (skillName.includes("\\")) return false;
	return true;
}

function resolveRegisteredSkillPath(pi: ExtensionAPI, skillName: string): string | undefined {
	const normalizedSkillName = normalizeSkillName(skillName);
	if (!normalizedSkillName) return undefined;
	const candidates = new Set([normalizedSkillName, `skill:${normalizedSkillName}`]);

	for (const command of pi.getCommands()) {
		if (command.source !== "skill") continue;
		const sourceInfo =
			"sourceInfo" in command ? (command as { sourceInfo?: { path?: string } }).sourceInfo : undefined;
		if (!sourceInfo?.path) continue;
		if (!candidates.has(command.name)) continue;
		return sourceInfo.path;
	}

	return undefined;
}

/** Builds the skill message a prompt's `skill` field injects with its turn, from a registered skill command or the skill folders. */
export function resolveSkillMessage(
	pi: ExtensionAPI,
	skillName: string | undefined,
	cwd: string,
): SkillMessageResolution {
	if (!skillName) {
		return { kind: "none" };
	}

	const normalizedSkillName = normalizeSkillName(skillName);
	if (!normalizedSkillName) {
		return { kind: "error", error: `Skill "${skillName}" not found` };
	}

	const skillPath =
		resolveRegisteredSkillPath(pi, skillName) ??
		(isPathResolvableSkillName(normalizedSkillName) ? resolveSkillPath(normalizedSkillName, cwd) : undefined);
	if (!skillPath) {
		return { kind: "error", error: `Skill "${skillName}" not found` };
	}

	try {
		const skillContent = readSkillContent(skillPath);
		return {
			kind: "ready",
			message: {
				customType: "skill-loaded",
				content: `<skill name="${normalizedSkillName}">\n${skillContent}\n</skill>`,
				display: true,
				details: { skillName: normalizedSkillName, skillContent, skillPath },
			},
		};
	} catch (error) {
		return {
			kind: "error",
			error: `Failed to read skill "${skillName}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
