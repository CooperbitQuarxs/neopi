import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	createLivePersonaFeature,
	defaultLiveInstructions,
	type LivePersonaFeature,
	LivePersonaStore,
	resolveActiveCodexLivePersona,
	resolveCodexLivePersona,
	resolveLiveInstructions,
} from "@oh-my-pi/pi-coding-agent/live/personas";
import { cfgLivePersona } from "@oh-my-pi/pi-coding-agent/live/settings";

describe("live personas", () => {
	let dir: string;
	let statePath: string;
	let settings: Settings;
	let personas: LivePersonaFeature;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-personas-"));
		statePath = path.join(dir, "neopi-live-personas.json");
		settings = Settings.isolated();
		personas = createLivePersonaFeature(new LivePersonaStore(statePath), settings);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(dir, { recursive: true, force: true });
	});

	const resolve = () => resolveLiveInstructions(statePath, undefined, settings);

	test("keeps a permanent editable Codex profile that drives the call only when selected", async () => {
		const baseline = await resolveCodexLivePersona(statePath);
		expect(baseline.instructions).toContain("You are Codex");
		expect(baseline.model).toBe("gpt-live-1.1-codex");
		expect((await personas.data()).active).toBe("default");
		expect(await resolveActiveCodexLivePersona(statePath, settings)).toBeUndefined();
		await personas.clone("default", "iris");
		await personas.use("iris");
		const data = await personas.data();
		expect(data.items.find(item => item.name === "Codex")?.editableBuiltin).toBe(true);
		await personas.saveAll({ iris: { instructions: "Regular live prompt" } }, undefined, {
			instructions: "Edited Codex prompt",
			model: "gpt-live-1-codex",
			voice: "sol",
		});
		expect(await resolve()).toBe("Regular live prompt");
		const codex = { instructions: "Edited Codex prompt", model: "gpt-live-1-codex", voice: "sol" };
		expect(await resolveCodexLivePersona(statePath)).toEqual(codex);
		await personas.use("Codex");
		expect(await resolveActiveCodexLivePersona(statePath, settings)).toEqual(codex);
		expect(await resolve()).toBe("Edited Codex prompt");
		await expect(personas.delete("Codex")).rejects.toThrow(/permanent/);
	});

	test("selection precedence is session over project over user", async () => {
		for (const name of ["user", "proj", "sess"]) {
			await personas.clone("default", name);
			await personas.edit(name, `${name} instructions`);
		}
		await personas.use("user", "global");
		expect(await resolve()).toBe("user instructions");
		await personas.use("proj", "project");
		expect(await resolve()).toBe("proj instructions");
		await personas.use("sess", "session");
		expect(await resolve()).toBe("sess instructions");
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("user");
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBe("proj");
		// Each scope's view of the selection, as the configuration editor shows it.
		expect((await personas.data("global")).active).toBe("user");
		expect((await personas.data("project")).active).toBe("proj");
		expect((await personas.data("session")).active).toBe("sess");
		// Selecting the default in a narrower scope overrides a wider custom selection.
		await personas.use("default", "session");
		expect(await resolve()).toBe(defaultLiveInstructions);
		settings.writeScopeValue(cfgLivePersona, undefined, "session");
		expect(await resolve()).toBe("proj instructions");
	});

	test("moves a legacy active selection into the user scope once and drops it from the store", async () => {
		await Bun.write(
			statePath,
			JSON.stringify({ schemaVersion: 1, personas: { iris: { instructions: "Legacy Iris." } }, active: "iris" }),
		);
		expect(await resolve()).toBe("Legacy Iris.");
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("iris");
		expect((await Bun.file(statePath).json()).active).toBeUndefined();
		// A later legacy field never overrides an explicit user-scope choice.
		await personas.use("default");
		await Bun.write(
			statePath,
			JSON.stringify({ schemaVersion: 1, personas: { iris: { instructions: "Legacy Iris." } }, active: "iris" }),
		);
		await personas.use("iris");
		await Bun.write(
			statePath,
			JSON.stringify({
				schemaVersion: 1,
				personas: { iris: { instructions: "Legacy Iris." }, other: { instructions: "Other." } },
				active: "other",
			}),
		);
		expect(await resolve()).toBe("Legacy Iris.");
		expect((await Bun.file(statePath).json()).active).toBeUndefined();
	});

	test("Project Inherit leaves an unmigrated legacy selection and file untouched", async () => {
		const legacyPath = path.join(dir, "omomp-live-personas.json");
		const original = JSON.stringify({ schemaVersion: 1, personas: {}, active: "Codex" });
		await Bun.write(legacyPath, original);
		settings.writeScopeValue(cfgLivePersona, "Codex", "project");
		settings.writeScopeValue(cfgLivePersona, "Codex", "session");

		expect(await personas.inherit("project")).toBe("default");
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBeUndefined();
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBeUndefined();
		expect(settings.readScopeValue(cfgLivePersona, "session")).toBe("Codex");
		expect(await Bun.file(legacyPath).text()).toBe(original);
		expect(await Bun.file(statePath).exists()).toBe(false);
	});

	test("adopts legacy persona state without losing the selected instructions", async () => {
		const legacyPath = path.join(dir, "omomp-live-personas.json");
		await Bun.write(
			legacyPath,
			JSON.stringify({
				schemaVersion: 1,
				personas: { iris: { instructions: "Legacy Iris instructions." } },
				active: "iris",
			}),
		);

		expect(await resolve()).toBe("Legacy Iris instructions.");
		expect(await Bun.file(statePath).exists()).toBe(true);
		expect(await Bun.file(legacyPath).exists()).toBe(false);
	});

	test("inspects legacy state without adopting its filename or moving its selection into Settings", async () => {
		const legacyPath = path.join(dir, "omomp-live-personas.json");
		const content = JSON.stringify({
			schemaVersion: 1,
			personas: { iris: { instructions: "Legacy Iris instructions." } },
			active: "iris",
		});
		await Bun.write(legacyPath, content);
		const state = await new LivePersonaStore(statePath).peek();
		expect(state.personas.iris?.instructions).toBe("Legacy Iris instructions.");
		expect(state.active).toBe("iris");
		expect(await Bun.file(legacyPath).text()).toBe(content);
		expect(await Bun.file(statePath).exists()).toBe(false);
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBeUndefined();
	});

	test("default is immutable: edit, delete, and clone-over are rejected loudly", async () => {
		await expect(personas.edit("default", "hijacked")).rejects.toThrow(/immutable/);
		await expect(personas.delete("default")).rejects.toThrow(/immutable/);
		await personas.clone("default", "iris");
		await expect(personas.clone("iris", "default")).rejects.toThrow(/immutable/);
		// Case-variant shadowing of the reserved name is also refused.
		await expect(personas.clone("iris", "Default")).rejects.toThrow(/immutable/);
		expect(await resolve()).toBe(defaultLiveInstructions);
	});

	test("clone copies instruction text from the bundled default and from custom personas", async () => {
		const instructionsOf = async (name: string) =>
			(await personas.data()).items.find(item => item.name === name)?.instructions;
		await personas.clone("default", "iris");
		expect(await instructionsOf("iris")).toBe(defaultLiveInstructions);
		await personas.edit("iris", "You are Iris but sassy, {{firstName}}.");
		await personas.clone("iris", "iris2");
		expect(await instructionsOf("iris2")).toBe("You are Iris but sassy, {{firstName}}.");
		await expect(personas.clone("default", "iris")).rejects.toThrow(/already exists/);
		await expect(personas.clone("ghost", "copy")).rejects.toThrow(/Unknown live persona/);
		await expect(personas.clone("default", "bad name")).rejects.toThrow(/letters, numbers/);
	});

	test("selection keeps template variables intact and rejects unknown names", async () => {
		await personas.clone("default", "iris");
		await personas.edit("iris", "Custom instructions for {{firstName}} ({{username}}).");
		await personas.use("iris");
		expect(await resolve()).toBe("Custom instructions for {{firstName}} ({{username}}).");
		await personas.use("default");
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBeUndefined();
		expect(await resolve()).toBe(defaultLiveInstructions);
		await expect(personas.use("ghost")).rejects.toThrow(/Unknown live persona/);
	});

	test("deleting the selected persona clears that selection in every scope", async () => {
		await personas.clone("default", "iris");
		await personas.edit("iris", "Short-lived instructions.");
		await personas.use("iris", "project");
		expect(await resolve()).toBe("Short-lived instructions.");
		await personas.delete("iris");
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBeUndefined();
		expect(await resolve()).toBe(defaultLiveInstructions);
	});

	test("resolver degrades to the bundled template on missing, corrupt, or dangling state", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(await resolve()).toBe(defaultLiveInstructions);
		await fs.writeFile(statePath, "{ not json", "utf8");
		expect(await resolve()).toBe(defaultLiveInstructions);
		await fs.writeFile(statePath, JSON.stringify({ schemaVersion: 99 }), "utf8");
		expect(await resolve()).toBe(defaultLiveInstructions);
		// Dangling selection: the setting names a persona the store does not have.
		await fs.writeFile(statePath, JSON.stringify({ schemaVersion: 1, personas: {} }), "utf8");
		settings.writeScopeValue(cfgLivePersona, "ghost", "session");
		warn.mockClear();
		expect(await resolve()).toBe(defaultLiveInstructions);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("missing or empty"), { persona: "ghost" });
	});
});
