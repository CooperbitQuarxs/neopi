import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { definitionLayoutFloor } from "../src/cli/definition-layout";
import { Settings } from "../src/config/settings";
import { resolveSelectedLivePersona } from "../src/live/personas";
import { migrateDefinitions } from "../src/neopi/definition-migration";
import { createPersonaFeature, PersonaStore } from "../src/neopi/persona";
import { listCustomPersonalitiesForScope } from "../src/neopi/personality-settings";
import { hasSessionDefinitions } from "../src/session/definition-artifacts";
import { SessionManager } from "../src/session/session-manager";

const inline = (content: string) => ({ mode: "replace", source: { kind: "inline", content } });
const store = (content: string) =>
	JSON.stringify({ schemaVersion: 1, personas: { guide: inline(content) }, sessionPersonas: { s: "guide" } });

async function fixture(root: string) {
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd);
	await Bun.write(path.join(agentDir, "config.yml"), "customPersonalities:\n  local: Custom prompt\n");
	const settings = await Settings.loadIsolated({ agentDir, cwd });
	const feature = createPersonaFeature(new PersonaStore(path.join(agentDir, "neopi-persona.json")), () => agentDir);
	return { cwd, agentDir, settings, feature };
}

test("unselected session definitions keep otherwise empty sessions available, respecting TOML clears", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-sidecar-"));
	const { cwd, agentDir } = await fixture(tmp.path);
	const manager = SessionManager.create(cwd, path.join(getSessionsDir(agentDir), "project"));
	try {
		await manager.ensureDefinitionTranscript();
		const file = manager.getSessionFile()!;
		const root = manager.getArtifactsDir()!;
		await Bun.write(path.join(root, "settings.yml"), "customPersonalities:\n  local: Prompt\n");
		expect(hasSessionDefinitions(file)).toBe(true);
		await Bun.write(path.join(root, "settings.toml"), "customPersonalities = {}\n");
		expect(hasSessionDefinitions(file)).toBe(false);
		await Bun.write(
			path.join(root, "settings.toml"),
			'[live.personaDefinitions.personas.voice]\ninstructions = "session only"\n',
		);
		expect(hasSessionDefinitions(file)).toBe(true);
	} finally {
		await manager.close();
	}
});

test("startup imports each owner once, even when two launches race; current names and scoped personalities survive", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-layout-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	const old = path.join(agentDir, "omomp-persona.json");
	await Bun.write(old, store("old"));
	await Bun.write(
		path.join(agentDir, "neopi-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { guide: inline("current"), "guide (migrated)": inline("reserved") },
			sessionPersonas: {},
		}),
	);
	await Bun.write(path.join(cwd, ".omp", "omomp-persona.json"), store("project"));
	await Bun.write(
		path.join(agentDir, "neopi-live-personas.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { voice: { instructions: "new" }, Codex: { instructions: "custom" } },
			active: "voice",
		}),
	);
	await Bun.write(
		path.join(agentDir, "omomp-live-personas.json"),
		JSON.stringify({ schemaVersion: 1, personas: { voice: { instructions: "old" } } }),
	);
	const manager = SessionManager.create(cwd, path.join(getSessionsDir(agentDir), "project"));
	try {
		await manager.ensureOnDisk();
		const sessionDir = manager.getArtifactsDir()!;
		await Bun.write(path.join(sessionDir, "omomp-persona.json"), store("session"));
		const notices = await Promise.all([migrateDefinitions(settings, cwd), migrateDefinitions(settings, cwd)]);
		expect(notices.filter(Boolean)).toHaveLength(1);
		expect(notices.find(Boolean)).toContain("Session personas");
		expect(await definitionLayoutFloor(agentDir)).toBe(1);
		expect(await feature.instructions("guide", { cwd, sessionDir })).toBe("session");
		expect(await feature.instructions("guide", { cwd })).toBe("project");
		expect(await feature.instructions("guide", { cwd: tmp.path })).toBe("current");
		expect(await feature.instructions("guide (migrated) 2", { cwd })).toBe("old");
		expect((await feature.data("s", { cwd })).active).toBe("guide (migrated) 2");
		const reloaded = await Settings.loadReadOnly({ agentDir, cwd });
		expect(resolveSelectedLivePersona(reloaded)).toMatchObject({
			active: "voice",
			state: {
				codex: { instructions: "custom" },
				personas: { voice: { instructions: "new" }, "voice (migrated)": { instructions: "old" } },
			},
		});
		expect(listCustomPersonalitiesForScope(reloaded, "global")).toEqual([
			{ name: "local", prompt: "Custom prompt", scope: "global" },
		]);
		await Bun.write(old, "not JSON");
		await Bun.write(path.join(agentDir, "neopi-live-personas.json"), "not JSON");
		expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
		const other = path.join(tmp.path, "later");
		await Bun.write(path.join(other, ".omp", "omomp-persona.json"), store("later"));
		expect(await migrateDefinitions(settings, other)).toContain("Project");
		expect(await feature.instructions("guide", { cwd: other })).toBe("later");
	} finally {
		await manager.close();
	}
});

test("a malformed source is neither discarded nor marked imported; retry preserves anchored Markdown", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-retry-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	const source = path.join(agentDir, "omomp-persona.json");
	await Bun.write(source, "{");
	await expect(migrateDefinitions(settings, cwd)).rejects.toThrow();
	expect(await Bun.file(source).text()).toBe("{");
	await Bun.write(path.join(cwd, "guide.md"), "correct source");
	await Bun.write(
		source,
		JSON.stringify({
			schemaVersion: 1,
			personas: { guide: { mode: "replace", source: { kind: "file", path: "guide.md", legacyRoot: cwd } } },
			sessionPersonas: {},
		}),
	);
	await migrateDefinitions(settings, cwd);
	expect(await feature.instructions("guide", { cwd })).toBe("correct source");
	await fs.unlink(path.join(agentDir, "neopi-persona.json"));
	expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
	expect((await feature.data("s", { cwd })).items).toEqual([]);
});
