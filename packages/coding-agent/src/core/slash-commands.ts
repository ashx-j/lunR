import { APP_NAME } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
	/** Runs when typed but stays out of autocomplete and suggestions (aliases and shortcuts). */
	hidden?: boolean;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{ name: "model", description: "Select model (opens selector UI)", argumentHint: "<provider/model>" },
	{ name: "refresh", description: "Refresh model lists for all providers" },
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{ name: "export", description: "Export session (HTML default, or specify path: .html/.jsonl)" },
	{ name: "import", description: "Import and resume a session from a JSONL file" },
	{ name: "copy", description: "Copy last agent message to clipboard" },
	{ name: "paste-image", description: "Paste an image from the clipboard" },
	{ name: "name", description: "Set session display name" },
	{ name: "title", description: "Set session display name (alias of /name)", hidden: true },
	{ name: "session", description: "Show session info and stats" },
	{ name: "usage", description: "Show token totals, context, and plan usage" },
	{ name: "fast", description: "Toggle OpenAI Codex subscription Fast mode", argumentHint: "[on|off|status]" },
	{ name: "context", description: "Show estimated context window breakdown" },
	{
		name: "plan",
		description: "Use read-only mode to plan a task, or /plan <task> to start planning",
		argumentHint: "[on|off|status|<task>]",
	},
	{
		name: "mode",
		description: "Set permission mode: yolo, auto, ask, or read",
		argumentHint: "[yolo|auto|ask|read]",
	},
	{ name: "read", description: "Activate read-only permission mode", hidden: true },
	{ name: "ask", description: "Activate ask permission mode (approve each change and web request)", hidden: true },
	{ name: "yolo", description: "Activate YOLO permission mode (auto-approve tools)", hidden: true },
	{ name: "auto", description: "Activate auto permission mode (a review model checks risky actions)", hidden: true },
	{ name: "processes", description: "View and manage background processes started this session" },
	{ name: "rollback", description: "Undo the last turn's file changes and rewind the conversation" },
	{ name: "help", description: "Show the commands and keys you need most" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "debug", description: "Write the rendered screen to the debug log", hidden: true },
	{ name: "fork", description: "Create a new fork from a previous user message" },
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "undo", description: "Rewind the conversation one turn; files stay as they are (/redo restores)" },
	{ name: "edit", description: "Rewind the last turn and put its text in the chat box" },
	{ name: "redo", description: "Restore a turn undone with /undo" },
	{ name: "trust", description: "Save project trust decision for future sessions" },
	{ name: "login", description: "Configure provider authentication", argumentHint: "<provider>" },
	{
		name: "auth",
		description: "Configure provider authentication (alias of /login)",
		argumentHint: "<provider>",
		hidden: true,
	},
	{ name: "logout", description: "Remove provider authentication" },
	{ name: "deauth", description: "Remove provider authentication (alias of /logout)", hidden: true },
	{ name: "new", description: "Start a new session" },
	{ name: "init", description: "Generate a starter AGENTS.md for this project" },
	{ name: "compact", description: "Manually compact the session context" },
	{ name: "handoff", description: "Mark this saved session for phone continuation for 8 hours, or cancel" },
	{ name: "reclaim", description: "Reclaim this session after its remote owner releases it" },
	{ name: "resume", description: "Resume a different session" },
	{ name: "sessions", description: "Browse and resume sessions", hidden: true },
	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, themes, and context files" },
	{ name: "quit", description: `Quit ${APP_NAME}` },
	{ name: "exit", description: `Quit ${APP_NAME} (alias of /quit)`, hidden: true },
];
