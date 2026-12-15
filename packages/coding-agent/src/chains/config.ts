/** User → enclosing projects → owned Session. YAML is only an input to the startup importer. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import type { ChainConfig, ChainConfigScope, ChainStep, ChainsConfigDoc } from "@oh-my-pi/pi-tui/overlays/chain-types";
import { patchRosterToml } from "../advisor/config";
import { orderedConfigCandidatePaths, readBoundedText } from "../advisor/watchdog";
import { convertSettingsYamlToToml } from "../config/settings-to-toml";
import {
	createSessionPathGuard,
	readSessionDefinitionDirectory,
	realTarget,
	writeSessionDefinition,
} from "../session/definition-artifacts";
import { BUILTIN_TOOL_NAMES, normalizeToolNames } from "../tools/builtin-names";
import { writeFileAtomically } from "../utils/atomic-file";

const CHAINS_FILE_NAME = "CHAINS.toml";

const KNOWN_TOOL_NAMES = new Set<string>(BUILTIN_TOOL_NAMES);

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function parseTools(value: unknown, where: string, warnings: string[]): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) {
		warnings.push(`${where}: tools must be a list — ignored`);
		return undefined;
	}
	if (value.some(item => typeof item !== "string")) warnings.push(`${where}: tools must be names`);
	const names = normalizeToolNames(value.filter((item): item is string => typeof item === "string"));
	const known = names.filter(name => {
		if (KNOWN_TOOL_NAMES.has(name)) return true;
		warnings.push(`${where}: unknown tool "${name}" — dropped`);
		return false;
	});
	return known.length > 0 ? known : undefined;
}

function parseStep(raw: unknown, where: string, warnings: string[]): ChainStep | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push(`${where}: expected a mapping — step dropped`);
		return undefined;
	}
	const entry = raw as Record<string, unknown>;
	const name = stringField(entry.name)?.trim();
	const prompt = stringField(entry.prompt);
	if (!name || !prompt) {
		warnings.push(`${where}: a step needs a name and a prompt — step dropped`);
		return undefined;
	}
	// Carry unrecognized metadata with its step through reordering, copy and save.
	const { enabled, model: rawModel, tools: rawTools, context, systemPrompt, ...fields } = entry;
	if (
		(enabled != null && typeof enabled !== "boolean") ||
		(context != null && typeof context !== "boolean") ||
		(rawModel != null && typeof rawModel !== "string") ||
		(systemPrompt != null && typeof systemPrompt !== "string")
	)
		warnings.push(`${where}: invalid step options`);
	const step: ChainStep = { ...fields, name, prompt };
	// Only an explicit `false` disables: steps written before the key existed stay enabled.
	if (enabled === false) step.enabled = false;
	const model = stringField(rawModel)?.trim();
	if (model) step.model = model;
	const tools = parseTools(rawTools, `${where} (${name})`, warnings);
	if (tools) step.tools = tools;
	if (context === true) step.context = true;
	// Presence, not content: an explicitly empty override replaces the bundled prompt with none.
	if (typeof systemPrompt === "string") step.systemPrompt = systemPrompt;
	return step;
}

/** Validate one mapping entry by entry, keeping every valid chain for runtime discovery. */
function parseChainsDoc(doc: Record<string, unknown>, filePath: string): ChainsConfigDoc {
	const warnings: string[] = [];
	const chains: ChainConfig[] = [];
	const rawChains = doc.chains ?? [];
	if (!Array.isArray(rawChains)) {
		return { chains, warnings: [`${filePath}: chains must be a list — file skipped`] };
	}
	rawChains.forEach((raw, index) => {
		const where = `${filePath}: chains[${index}]`;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			warnings.push(`${where}: expected a mapping — chain dropped`);
			return;
		}
		const entry = raw as Record<string, unknown>;
		const name = stringField(entry.name)?.trim();
		if (!name) {
			warnings.push(`${where}: a chain needs a name — chain dropped`);
			return;
		}
		const rawSteps = Array.isArray(entry.steps) ? entry.steps : [];
		const steps = rawSteps
			.map((step, stepIndex) => parseStep(step, `${where}.steps[${stepIndex}]`, warnings))
			.filter((step): step is ChainStep => step !== undefined);
		if (steps.length === 0) {
			warnings.push(`${where} (${name}): no valid steps — chain dropped`);
			return;
		}
		const { description: rawDescription, ...fields } = entry;
		if (rawDescription != null && typeof rawDescription !== "string") warnings.push(`${where}: invalid description`);
		const chain: ChainConfig = { ...fields, name, steps };
		const description = stringField(rawDescription)?.trim();
		if (description) chain.description = description;
		chains.push(chain);
	});
	return warnings.length > 0 ? { chains, warnings } : { chains };
}

function parseChainsText(text: string, filePath: string): ChainsConfigDoc {
	try {
		return parseChainsDoc(parseSettingsToml(text), filePath);
	} catch (err) {
		return { chains: [], warnings: [`${filePath}: failed to parse TOML (${String(err)})`] };
	}
}

export interface DiscoveredChains {
	/** Merged by exact name, later owners shadowing earlier ones in declaration order. */
	chains: ChainConfig[];
	warnings: string[];
}

/** Never follow a definition leaf into a different owner, including a dangling link. */
async function readFile(file: string, checkConfigOwner = false): Promise<string | undefined> {
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${file}: expected an unaliased regular file`);
		if (checkConfigOwner) await checkOwner(file);
		const read = await readBoundedText(file, undefined);
		if ("rejected" in read) throw new Error(`${file}: ${read.rejected.kind}`);
		return read.content;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

async function checkOwner(file: string, sessionRoot?: string): Promise<string> {
	const parent = path.dirname(file);
	const owner = await realTarget(parent);
	if (sessionRoot !== undefined) {
		if (owner !== sessionRoot) throw new Error(`Session chain directory changed: ${parent}`);
	} else {
		if (path.basename(parent) === ".omp" && owner !== path.join(await realTarget(path.dirname(parent)), ".omp"))
			throw new Error(`Cannot use a redirected project chain directory: ${parent}`);
		const foreign = await createSessionPathGuard();
		if (await foreign(owner, true)) throw new Error(`Not a User or Project chain directory: ${parent}`);
	}
	return path.join(owner, path.basename(file));
}

/** Read fresh owner paths on every use, including after a session switch or move. */
export async function discoverChains(cwd: string, agentDir?: string, sessionDir?: string): Promise<DiscoveredChains> {
	const paths = orderedConfigCandidatePaths(cwd, agentDir, [CHAINS_FILE_NAME]).map(item => item.path);
	const sessionRoot = sessionDir && (await readSessionDefinitionDirectory(sessionDir));
	const sessionFile = sessionRoot ? path.join(sessionRoot, CHAINS_FILE_NAME) : undefined;
	if (sessionFile) paths.push(sessionFile);
	const chains = new Map<string, ChainConfig>();
	const warnings: string[] = [];
	for (const file of paths) {
		let doc: ChainsConfigDoc;
		try {
			const source = await readFile(file, file !== sessionFile);
			if (source === undefined) continue;
			doc = parseChainsText(source, file);
		} catch (error) {
			warnings.push(`${file}: ${String(error)}`);
			continue;
		}
		for (const message of doc.warnings ?? []) {
			warnings.push(message);
			logger.warn("Chain config", { path: file, error: message });
		}
		for (const chain of doc.chains) chains.set(chain.name, chain);
	}
	return { chains: [...chains.values()], warnings };
}

interface ChainDirectories {
	projectDir: string;
	agentDir: string;
	sessionDir?: string;
}

export function chainsConfigFilePath(scope: ChainConfigScope, dirs: ChainDirectories): string {
	const dir = scope === "user" ? dirs.agentDir : scope === "session" ? dirs.sessionDir : dirs.projectDir;
	if (!dir) throw new Error(`No ${scope} directory is available for prompt chains.`);
	return path.join(dir, CHAINS_FILE_NAME);
}

/** Keep an existing nested Project file local; a new Project file belongs at the repository root. */
export async function chainProjectDirectory(cwd: string, agentDir: string, fallback: string): Promise<string> {
	const paths = orderedConfigCandidatePaths(cwd, agentDir, [CHAINS_FILE_NAME]);
	for (const candidate of paths.reverse()) {
		if (candidate.level !== "project") continue;
		try {
			await fs.lstat(candidate.path);
			return path.dirname(candidate.path);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	return fallback;
}

/** Load a single unmerged editor document. Only absence is an empty file. */
export async function loadChainsConfigFile(file: string): Promise<ChainsConfigDoc> {
	if (path.basename(file) !== CHAINS_FILE_NAME) throw new Error(`Expected ${CHAINS_FILE_NAME}: ${file}`);
	const source = await readFile(file);
	return source === undefined ? { chains: [] } : parseChainsText(source, file);
}

function chainsTomlValue(doc: ChainsConfigDoc): Record<string, unknown>[] {
	return doc.chains.map(({ description, steps, ...chain }) => ({
		...chain,
		...(description?.trim() ? { description } : {}),
		steps: steps.map(({ enabled, model, context, tools, systemPrompt, ...step }) => ({
			...step,
			...(enabled === false ? { enabled: false } : {}),
			...(model?.trim() ? { model } : {}),
			...(context ? { context: true } : {}),
			...(tools?.length ? { tools } : {}),
			...(systemPrompt !== undefined ? { systemPrompt } : {}),
		})),
	}));
}

interface ChainRevision {
	file: string;
	source: string | undefined;
}

/** Guard the read/modify/write, including a first creation or removal while the editor was open. */
export async function saveChainsConfigFile(
	file: string,
	doc: ChainsConfigDoc,
	revision?: ChainRevision,
	assertTarget?: () => void,
): Promise<void> {
	if (path.basename(file) !== CHAINS_FILE_NAME) throw new Error(`Expected ${CHAINS_FILE_NAME}: ${file}`);
	if (doc.warnings?.length) throw new Error(doc.warnings.join("; "));
	await fs.mkdir(path.dirname(file), { recursive: true });
	await withFileLock(file, async () => {
		if (revision && (await realTarget(file)) !== revision.file) throw new Error(`Chain file redirected: ${file}`);
		const source = await readFile(file);
		if (revision && (file !== revision.file || source !== revision.source))
			throw new Error(`${file} changed; reopen /chain configure before saving.`);
		const current = source === undefined ? {} : parseSettingsToml(source);
		const problems = parseChainsDoc(current, file).warnings;
		if (problems?.length) throw new Error(problems.join("; "));
		const next = Object.fromEntries(Object.entries(current).filter(([key]) => key !== "chains"));
		if (doc.chains.length) {
			next.chains = chainsTomlValue(doc);
			const validated = parseChainsDoc(next, file);
			if (validated.warnings?.length) throw new Error(validated.warnings.join("; "));
			if (new Set(validated.chains.map(chain => chain.name)).size !== doc.chains.length)
				throw new Error(`${file}: duplicate chain name`);
		}
		const output = Object.keys(next).length ? patchRosterToml(source ?? "", next, "chains") : undefined;
		assertTarget?.();
		if (output === undefined) {
			if (source !== undefined) await fs.unlink(file);
		} else await writeFileAtomically(file, output, { noReplace: source === undefined });
		if (revision) revision.source = output;
	});
}

/** A menu owns its destinations and revisions. Never retarget a dirty draft to a new session or alias. */
export function chainEditorFiles(
	dirs: ChainDirectories,
	assertTarget: () => void,
	ensureTranscript: () => Promise<void>,
	activeName: () => string,
) {
	const revisions = new Map<ChainConfigScope, ChainRevision>();
	const pin = (scope: ChainConfigScope, file: string, source: string | undefined) => {
		assertTarget();
		for (const [other, revision] of revisions) {
			if (other !== scope && revision.file === file)
				throw new Error(`${scope} and ${other} refer to the same chain file.`);
		}
		revisions.set(scope, { file, source });
	};
	return {
		activeName,
		async loadDoc(scope: ChainConfigScope): Promise<ChainsConfigDoc> {
			assertTarget();
			const file = chainsConfigFilePath(scope, dirs);
			let root: string | undefined;
			if (scope === "session") {
				const directory = path.dirname(file);
				root = await readSessionDefinitionDirectory(directory);
				if (!root) {
					// Prospective owner: the first write must still materialize and authorize the transcript.
					root = path.join(await realTarget(path.dirname(directory)), path.basename(directory));
					if ((await realTarget(directory)) !== root)
						throw new Error("Session chain directory is not owned by this transcript.");
					// A prospective path confers no read authority, even if a file appears during the load.
					pin(scope, path.join(root, CHAINS_FILE_NAME), undefined);
					return { chains: [] };
				}
			}
			const target = await checkOwner(file, root);
			const source = await readFile(target);
			pin(scope, target, source);
			return source === undefined ? { chains: [] } : parseChainsText(source, target);
		},
		async save(scope: ChainConfigScope, doc: ChainsConfigDoc): Promise<void> {
			assertTarget();
			const revision = revisions.get(scope);
			if (!revision) throw new Error("Load this scope before saving chains.");
			const file = chainsConfigFilePath(scope, dirs);
			const write = async (root?: string) => {
				const target = await checkOwner(file, root);
				if (target !== revision.file) throw new Error(`Chain directory changed: ${file}`);
				const original = revision.source === undefined ? [] : parseChainsText(revision.source, file).chains;
				await saveChainsConfigFile(target, doc, revision, () => {
					assertTarget();
					const active = activeName();
					if (
						active &&
						!original.some(chain => chain.name === active) &&
						doc.chains.some(chain => chain.name === active)
					)
						throw new Error("A new chain would replace the active selection. Choose a different name.");
				});
			};
			if (scope === "session") await writeSessionDefinition(path.dirname(file), write, ensureTranscript);
			else await write();
		},
	};
}

interface ChainImport {
	file: string;
	source: string | undefined;
	content: string;
	count: number;
	renamed: string[];
}

const IMPORTED = "chains-v1\n";

/** A completion record survives intentional deletion of the last chain or the entire TOML file. */
async function planImport(file: string): Promise<ChainImport | undefined> {
	const marker = await readFile(`${file}.imported`, true);
	if (marker === IMPORTED) return;
	if (marker !== undefined) throw new Error(`Unexpected chain import record: ${file}.imported`);
	const directory = path.dirname(file);
	const inputs: Record<string, unknown>[] = [];
	for (const filename of ["CHAINS.yml", "CHAINS.yaml"]) {
		const legacy = path.join(directory, filename);
		const yaml = await readFile(legacy, true);
		if (yaml === undefined) continue;
		try {
			// Convert the original document, not the runtime projection: unknown fields survive.
			inputs.push(parseSettingsToml(convertSettingsYamlToToml(yaml).content));
		} catch (error) {
			throw new Error(`${legacy}: ${String(error)}`, { cause: error });
		}
	}
	if (!inputs.length) return;
	const target = await checkOwner(file);
	const source = await readFile(target);
	const current = source === undefined ? {} : parseSettingsToml(source, target);
	const reserved = new Set<string>();
	const lists = [current, ...inputs].map(doc => {
		const parsed = parseChainsDoc(doc, file);
		if (parsed.warnings?.length) throw new Error(parsed.warnings.join("; "));
		for (const chain of parsed.chains) reserved.add(chain.name);
		return (doc.chains ?? []) as Record<string, unknown>[];
	});
	const rows = [...lists[0]!];
	const byName = new Map(rows.map(row => [String(row.name).trim(), row]));
	const renamed: string[] = [];
	const next = { ...current };
	for (const [index, input] of inputs.entries()) {
		for (const [key, value] of Object.entries(input)) {
			if (key === "chains") continue;
			if (!Object.hasOwn(next, key)) Object.defineProperty(next, key, { value, enumerable: true, writable: true });
			else if (!isDeepStrictEqual(next[key], value)) throw new Error(`${file}: conflicting top-level key ${key}`);
		}
		for (const entry of lists[index + 1]!) {
			const name = String(entry.name).trim();
			let candidate = name;
			let number = 1;
			// Replay after publication but before completion finds the identical entry in its assigned slot.
			while (byName.has(candidate) || (candidate !== name && reserved.has(candidate))) {
				const existing = byName.get(candidate);
				if (existing && isDeepStrictEqual(existing, { ...entry, name: candidate })) break;
				candidate = `${name} (migrated)${number === 1 ? "" : ` ${number}`}`;
				number++;
			}
			if (byName.has(candidate)) continue;
			if (candidate !== name) renamed.push(candidate);
			const row = { ...entry, name: candidate };
			rows.push(row);
			byName.set(candidate, row);
		}
	}
	if (rows.length) next.chains = rows;
	const content = patchRosterToml(source ?? "", next, "chains");
	if (!isDeepStrictEqual(parseSettingsToml(content), next)) throw new Error(`${file}: conversion lost chain data`);
	return { file: target, source, content, count: rows.length - lists[0]!.length, renamed };
}

/** Startup only. Preflight all owners before publishing; concurrent startups serialize on each editor lock. */
export async function migrateChains(cwd: string, agentDir: string): Promise<string | undefined> {
	const plans: ChainImport[] = [];
	for (const { path: file } of orderedConfigCandidatePaths(cwd, agentDir, [CHAINS_FILE_NAME])) {
		const plan = await planImport(file);
		if (plan) plans.push(plan);
	}
	const notices: string[] = [];
	for (const { file, source, content, count, renamed } of plans) {
		await withFileLock(file, async () => {
			if ((await checkOwner(file)) !== file) throw new Error(`Chain import directory changed: ${file}`);
			const current = await planImport(file);
			if (!current) return;
			if (current.source !== source || current.content !== content)
				throw new Error(`${file} changed during chain migration. Restart to retry.`);
			if (content !== source) await writeFileAtomically(file, content, { noReplace: source === undefined });
			await writeFileAtomically(`${file}.imported`, IMPORTED, { noReplace: true });
			notices.push(`${file}: ${count} imported${renamed.length ? ` (renamed: ${renamed.join(", ")})` : ""}`);
		});
	}
	return notices.length ? `Prompt chains: ${notices.join("; ")}` : undefined;
}
