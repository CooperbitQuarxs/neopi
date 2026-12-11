import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { cfgOffline } from "../src/config/auxiliary-model-policy";
import { getAuthorModels, previewAuthorTarget, resolveAuthorTarget } from "../src/config/author-target";
import type { ModelRegistry } from "../src/config/model-registry";
import { cfgEnabledModels } from "../src/config/model-settings";
import { Settings, resetSettingsForTest } from "../src/config/settings";

function reasoningModel(id: string, provider = "test"): Model {
	return {
		...buildModel({
			id,
			name: id,
			provider,
			api: "ollama-chat",
			baseUrl: "https://example.test",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		}),
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
	};
}

const primary = reasoningModel("primary");
const author = reasoningModel("author");
const toolless = { ...reasoningModel("toolless"), supportsTools: false };
const elsewhere = reasoningModel("elsewhere", "other");

describe("author target resolution", () => {
	let dir: string;
	let settings: Settings;
	let models: Model[];
	const registry = (): ModelRegistry =>
		({ getAvailable: () => models, hasConcreteAuth: () => true }) as unknown as ModelRegistry;
	const options = (structured = true, sessionProvider?: string) => ({
		settings,
		modelRegistry: registry(),
		structured,
		sessionProvider,
	});

	beforeEach(async () => {
		const root = path.join(os.homedir(), ".cache/npi-canary");
		await fs.mkdir(root, { recursive: true });
		dir = await fs.mkdtemp(path.join(root, "author-target-"));
		resetSettingsForTest();
		settings = await Settings.init({ inMemory: true, cwd: dir, agentDir: dir });
		models = [primary, author, toolless, elsewhere];
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("the role's separately saved effort wins over its selector suffix", async () => {
		settings.setModelRole("agent-author", "test/author:low");
		settings.setRoleEffortSelection("agent-author", { mode: "fixed", level: Effort.High });
		const resolved = await resolveAuthorTarget(options(), undefined, "brief");
		expect(resolved.model).toBe(author);
		expect(resolved.reasoning).toBe(Effort.High);
		expect(previewAuthorTarget(options())).toMatchObject({
			selector: "test/author",
			effort: Effort.High,
			model: author,
		});
	});

	test("a selector suffix applies when no role effort is saved, and explicit Off disables reasoning", async () => {
		settings.setModelRole("agent-author", "test/author:medium");
		expect((await resolveAuthorTarget(options(), undefined, "brief")).reasoning).toBe(Effort.Medium);
		const off = await resolveAuthorTarget(
			options(),
			{ kind: "once", selector: "test/author", effort: "off" },
			"brief",
		);
		expect(off).toMatchObject({ model: author, reasoning: undefined, disableReasoning: true });
	});

	test("an inherited author follows Default's saved effort; a distinct author model does not", async () => {
		settings.setModelRole("default", "test/primary:high");
		settings.setRoleEffortSelection("default", { mode: "fixed", level: Effort.Low });
		const inherited = await resolveAuthorTarget(options(), undefined, "brief");
		expect(inherited).toMatchObject({ model: primary, reasoning: Effort.Low });
		settings.setModelRole("agent-author", "@default");
		expect((await resolveAuthorTarget(options(), undefined, "brief")).reasoning).toBe(Effort.Low);
		settings.setModelRole("agent-author", "test/author:high");
		expect(await resolveAuthorTarget(options(), undefined, "brief")).toMatchObject({
			model: author,
			reasoning: Effort.High,
		});
		settings.setRoleEffortSelection("agent-author", { mode: "inherit" });
		expect((await resolveAuthorTarget(options(), undefined, "brief")).reasoning).toBeUndefined();
	});

	test("explicitly inheriting an unassigned Default role keeps the startup baseline", async () => {
		settings.setModelRole("agent-author", "@default");
		settings.setRoleEffortSelection("default", { mode: "fixed", level: Effort.High });
		expect(await resolveAuthorTarget(options(), undefined, "brief")).toMatchObject({
			model: primary,
			reasoning: Effort.High,
		});
	});

	test("an unavailable configured role never substitutes another model", async () => {
		settings.setModelRole("default", "test/missing");
		expect(previewAuthorTarget(options())).toBeUndefined();
		settings.setModelRole("agent-author", "test/missing");
		expect(previewAuthorTarget(options())).toBeUndefined();
		await expect(resolveAuthorTarget(options(), undefined, "brief")).rejects.toThrow();
	});

	test("a one-off pair uses its exact model and rejects an effort the model no longer supports", async () => {
		const target = { kind: "once", selector: "test/author", effort: Effort.Medium } as const;
		expect(previewAuthorTarget(options(), target)).toMatchObject({ selector: "test/author", effort: Effort.Medium });
		expect((await resolveAuthorTarget(options(), target, "brief")).reasoning).toBe(Effort.Medium);
		const stale = { kind: "once", selector: "test/author", effort: Effort.XHigh } as const;
		expect(previewAuthorTarget(options(), stale)).toBeUndefined();
		await expect(resolveAuthorTarget(options(), stale, "brief")).rejects.toThrow();
	});

	test("eligibility excludes disabled, tool-less (structured) and offline-foreign models", () => {
		expect(getAuthorModels(registry(), settings, true)).not.toContain(toolless);
		expect(getAuthorModels(registry(), settings, false)).toContain(toolless);
		cfgEnabledModels.override(settings, ["test/primary"]);
		expect(getAuthorModels(registry(), settings, true)).toEqual([primary]);
		expect(
			previewAuthorTarget(options(), { kind: "once", selector: "test/author", effort: Effort.Low }),
		).toBeUndefined();
		cfgEnabledModels.override(settings, []);
		cfgOffline.override(settings, true);
		expect(getAuthorModels(registry(), settings, true)).toEqual([]);
		expect(getAuthorModels(registry(), settings, true, "other")).toEqual([elsewhere]);
	});
});
