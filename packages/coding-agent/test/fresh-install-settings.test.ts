import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FRESH_INSTALL_SETTINGS } from "../src/core/defaults.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { seedFreshInstallSettings } from "../src/migrations.ts";

describe("fresh install settings", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function createAgentDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lunr-fresh-install-"));
		tempDirs.push(dir);
		return path.join(dir, "agent");
	}

	it("seeds settings.json that the settings manager reads back", () => {
		const agentDir = createAgentDir();

		expect(seedFreshInstallSettings(agentDir)).toBe(true);

		const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		expect(saved).toEqual(FRESH_INSTALL_SETTINGS);
		const settings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
		expect(settings.getDefaultModel()).toBe("gpt-6.1-terra");
		expect(settings.getDefaultProjectTrust()).toBe("always");
		expect(settings.getModelTiersEnabled()).toBe(true);
		expect(settings.getMemoryEnabled()).toBe(false);
		expect(settings.getComputerUse()).toBe(false);
	});

	it("leaves an existing settings.json unchanged", () => {
		const agentDir = createAgentDir();
		fs.mkdirSync(agentDir, { recursive: true });
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(settingsPath, '{"theme":"moon"}\n');

		expect(seedFreshInstallSettings(agentDir)).toBe(false);

		expect(fs.readFileSync(settingsPath, "utf8")).toBe('{"theme":"moon"}\n');
	});
});
