import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import { chainsConfigFilePath, discoverChains, loadChainsConfigFile, saveChainsConfigFile } from "../src/chains/config";

const SCRATCH = "/mnt/alias/m2/agents/scratch/toml34";

describe("CHAINS.toml sibling", () => {
	let root = "";
	let project = "";
	let agentDir = "";

	beforeEach(async () => {
		await fs.mkdir(SCRATCH, { recursive: true });
		root = await fs.mkdtemp(path.join(SCRATCH, "chains-"));
		project = path.join(root, "project");
		agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("replaces CHAINS.yml in the same directory", async () => {
		await Bun.write(
			path.join(project, "CHAINS.yml"),
			"chains:\n  - name: yaml\n    steps:\n      - name: s\n        prompt: p\n",
		);
		await Bun.write(
			path.join(project, "CHAINS.toml"),
			'[[chains]]\nname = "toml"\n\n[[chains.steps]]\nname = "s"\nprompt = "from toml"\n',
		);

		const { chains, warnings } = await discoverChains(project, agentDir);

		expect(warnings).toEqual([]);
		expect(chains).toEqual([{ name: "toml", steps: [{ name: "s", prompt: "from toml" }] }]);
	});

	it("loads a TOML-only directory and lets a project chain shadow a user chain", async () => {
		await Bun.write(
			path.join(agentDir, "CHAINS.toml"),
			'[[chains]]\nname = "polish"\nsteps = [{ name = "user", prompt = "u" }]\n[[chains]]\nname = "solo"\nsteps = [{ name = "x", prompt = "x" }]\n',
		);
		await Bun.write(
			path.join(project, "CHAINS.yml"),
			"chains:\n  - name: polish\n    steps:\n      - name: project\n        prompt: p\n",
		);

		const { chains } = await discoverChains(project, agentDir);

		expect(chains.map(chain => [chain.name, chain.steps[0]!.name])).toEqual([
			["polish", "project"],
			["solo", "x"],
		]);
	});

	it("skips invalid TOML with a warning and never falls back to the YAML beside it", async () => {
		await Bun.write(
			path.join(project, "CHAINS.yml"),
			"chains:\n  - name: yaml\n    steps:\n      - name: s\n        prompt: p\n",
		);
		// Bun's TOML reader tolerates an unclosed `[[table]`; an unterminated array is a hard parse error.
		await Bun.write(path.join(project, "CHAINS.toml"), "chains = [\n");

		const { chains, warnings } = await discoverChains(project, agentDir);

		expect(chains).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(`${path.join(project, "CHAINS.toml")}: failed to parse TOML`);
	});

	it("saves to TOML when it exists, keeping unknown top-level keys and leaving the YAML bytes untouched", async () => {
		const yamlFile = path.join(project, "CHAINS.yml");
		const yamlBytes = "chains:\n  - name: ignored\n    steps:\n      - name: s\n        prompt: p\n";
		await Bun.write(yamlFile, yamlBytes);
		const tomlFile = path.join(project, "CHAINS.toml");
		await Bun.write(
			tomlFile,
			'# notes\nfuture = 1\n\n[[chains]]\nname = "old"\nsteps = [{ name = "s", prompt = "p" }]\n',
		);

		const filePath = chainsConfigFilePath("project", { projectDir: project, agentDir });
		expect(filePath).toBe(tomlFile);
		const doc = await loadChainsConfigFile(filePath);
		expect(doc.chains.map(chain => chain.name)).toEqual(["old"]);

		const next = {
			chains: [
				{
					name: "new",
					description: "Rewritten",
					steps: [
						{ name: "one", enabled: false, model: "x/y", tools: ["bash"], prompt: "Multi\nline\n" },
						{ name: "two", context: true, systemPrompt: "", prompt: "second" },
					],
				},
			],
		};
		await saveChainsConfigFile(filePath, next);

		const written = await Bun.file(tomlFile).text();
		expect(written).toStartWith("# notes\nfuture = 1\n");
		expect(parseSettingsToml(written).future).toBe(1);
		expect(await loadChainsConfigFile(filePath)).toEqual(next);
		expect(await Bun.file(yamlFile).text()).toBe(yamlBytes);
	});

	it("refuses to recreate a TOML file deleted after the editor resolved it", async () => {
		const tomlFile = path.join(project, "CHAINS.toml");
		await Bun.write(tomlFile, '[[chains]]\nname = "old"\nsteps = [{ name = "s", prompt = "p" }]\n');
		const filePath = chainsConfigFilePath("project", { projectDir: project, agentDir });
		await fs.rm(tomlFile);

		await expect(
			saveChainsConfigFile(filePath, { chains: [{ name: "c", steps: [{ name: "s", prompt: "p" }] }] }),
		).rejects.toThrow("no longer exists");
		expect(await Bun.file(tomlFile).exists()).toBe(false);
	});

	it("removes an emptied TOML file without touching the YAML beside it", async () => {
		const yamlFile = path.join(project, "CHAINS.yml");
		const yamlBytes = "chains:\n  - name: ignored\n    steps:\n      - name: s\n        prompt: p\n";
		await Bun.write(yamlFile, yamlBytes);
		const tomlFile = path.join(project, "CHAINS.toml");
		await Bun.write(tomlFile, '[[chains]]\nname = "old"\nsteps = [{ name = "s", prompt = "p" }]\n');

		await saveChainsConfigFile(tomlFile, { chains: [] });

		expect(await Bun.file(tomlFile).exists()).toBe(false);
		expect(await Bun.file(yamlFile).text()).toBe(yamlBytes);
	});

	it("keeps YAML-only path, load, and save unchanged and creates no TOML file", async () => {
		const filePath = chainsConfigFilePath("user", { projectDir: project, agentDir });
		expect(filePath).toBe(path.join(agentDir, "CHAINS.yml"));
		await saveChainsConfigFile(filePath, { chains: [{ name: "c", steps: [{ name: "s", prompt: "p" }] }] });

		expect(await Bun.file(filePath).text()).toBe(
			"chains:\n  - name: c\n    steps:\n      - name: s\n        prompt: p\n",
		);
		expect(await Bun.file(path.join(agentDir, "CHAINS.toml")).exists()).toBe(false);
		expect(await loadChainsConfigFile(filePath)).toEqual({
			chains: [{ name: "c", steps: [{ name: "s", prompt: "p" }] }],
		});
	});
});
