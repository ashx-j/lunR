import type { TUI } from "@earendil-works/pi-tui";
import { beforeAll, expect, it, vi } from "vitest";
import webAccessExtension from "../src/builtin-extensions/pi-web-access/index.ts";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/index.ts";
import { ExtensionWidgets } from "../src/modes/interactive/extension-widgets.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("moon"));

type ShortcutOptions = Parameters<ExtensionAPI["registerShortcut"]>[1];

it("shows the web search activity widget when its shortcut toggles it on", async () => {
	const shortcuts = new Map<string, ShortcutOptions>();
	const api: Partial<ExtensionAPI> = {
		on: vi.fn(),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		registerShortcut: (key, options) => shortcuts.set(key, options),
	};
	// The extension registers only through the members stubbed above.
	webAccessExtension(api as ExtensionAPI);

	const tui: Partial<TUI> = { requestRender: vi.fn() };
	const widgets = new ExtensionWidgets({ ui: tui as TUI });
	const ui: Partial<ExtensionContext["ui"]> = {
		theme,
		setWidget: (key, content, options) => widgets.set(key, content, options),
	};
	await shortcuts.get("ctrl+shift+w")?.handler({ ui } as ExtensionContext);

	const rendered = widgets.above.render(80).join("\n");
	expect(rendered).toContain("Web Search Activity");
	expect(rendered).toContain("No activity yet");
});
