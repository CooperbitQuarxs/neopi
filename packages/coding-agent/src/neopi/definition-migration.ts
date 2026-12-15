import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getProjectAgentDir, getSessionsDir, isEnoent, withFileLock } from "@oh-my-pi/pi-utils";
import { DEFINITION_LAYOUT, DEFINITION_LAYOUT_FILE, definitionLayoutFloor } from "../cli/definition-layout";
import type { Settings } from "../config/settings";
import { type LivePersonaState, validateLivePersonaState } from "../live/personas";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "../live/settings";
import {
	createSessionPathGuard,
	isWithin,
	readSessionDefinitionDirectory,
	realTarget,
	sessionPersonaFiles,
	writeSessionDefinition,
} from "../session/definition-artifacts";
import { migrateChains } from "../chains/config";
import { writeFileAtomically } from "../utils/atomic-file";
import { isRecord } from "./json-state";
import { emptyPersonaState, PERSONA_STATE_FILE, type PersonaState, validatePersonaState } from "./persona-state";

const OLD_PERSONAS = "omomp-persona.json";

async function readOptional(file: string): Promise<unknown> {
	try {
		return await Bun.file(file).json();
	} catch (error) {
		if (!isEnoent(error)) throw error;
		// A dangling link is not a missing source.
		try {
			await fs.lstat(file);
		} catch (statError) {
			if (isEnoent(statError)) return;
			throw statError;
		}
		throw error;
	}
}

function insert<T>(definitions: Record<string, T>, name: string, value: T): string {
	let target = name;
	for (let i = 1; Object.hasOwn(definitions, target); i++) target = `${name} (migrated)${i === 1 ? "" : ` ${i}`}`;
	Object.defineProperty(definitions, target, { value, enumerable: true, writable: true, configurable: true });
	return target;
}

// Receipt precedes publication. If a process dies between the two atomic writes,
// distinguish its exact output from a new collision before planning a retry.
interface Receipt {
	done: string[];
	pending?: { owner: string; digest: string };
}
function digest(value: unknown): string {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

async function normalizeSources(
	state: PersonaState,
	root: string,
	kind: "User" | "Project" | "Session",
	shared: boolean,
) {
	const session = kind === "Session";
	for (const def of Object.values(state.personas)) {
		const source = def.source;
		if (source.kind !== "file") continue;
		const oldRoot = "legacyRoot" in source ? source.legacyRoot : undefined;
		if (oldRoot === undefined && !shared) continue;
		if (oldRoot !== undefined && (typeof oldRoot !== "string" || !path.isAbsolute(oldRoot)))
			throw new Error("Invalid Persona source root");
		const origin = await fs.realpath(oldRoot ?? root);
		if (oldRoot !== undefined && kind !== "User" && origin !== (await fs.realpath(root)))
			throw new Error(`Foreign Persona source root: ${origin}`);
		const file = await fs.realpath(path.resolve(origin, source.path));
		if (
			!isWithin(file, origin) ||
			(session && !isWithin(file, root)) ||
			(await (
				await createSessionPathGuard(session ? root : undefined)
			)(file))
		)
			throw new Error(`Unsafe Persona source: ${file}`);
		// A former shared store may be opened from a different project tomorrow.
		// Snapshot only those cross-root prompts; ordinary file definitions stay live.
		def.source = { kind: "inline", content: await Bun.file(file).text() };
	}
}

/** Run only at CLI startup, never from discovery, a picker or a prompt reader. */
export async function migrateDefinitions(
	settings: Settings,
	cwd: string,
	sessionDir?: string,
): Promise<string | undefined> {
	const agent = settings.getAgentDir();
	const marker = path.join(agent, DEFINITION_LAYOUT_FILE);
	const journal = path.join(agent, "definition-migration.json");
	await fs.mkdir(agent, { recursive: true });
	return withFileLock(marker, async () => {
		const floor = await definitionLayoutFloor(agent);
		if (floor > DEFINITION_LAYOUT)
			throw new Error(`This profile requires definition layout ${floor}; update NeoPi before opening it.`);
		const raw = await readOptional(journal);
		if (
			raw !== undefined &&
			(!isRecord(raw) ||
				!Array.isArray(raw.done) ||
				!raw.done.every(x => typeof x === "string") ||
				(raw.pending !== undefined &&
					(!isRecord(raw.pending) ||
						typeof raw.pending.owner !== "string" ||
						typeof raw.pending.digest !== "string")))
		)
			throw new Error(`Invalid definition migration record: ${journal}`);
		const receipt: Receipt = raw === undefined ? { done: [] } : (raw as unknown as Receipt);
		const save = () => writeFileAtomically(journal, JSON.stringify(receipt));
		const notices: string[] = [];
		const finish = async (owner: string) => {
			if (receipt.pending?.owner === owner) delete receipt.pending;
			receipt.done.push(owner);
			await save();
		};
		const publish = async (owner: string, value: unknown, write: () => Promise<void>) => {
			if (receipt.pending && receipt.pending.owner !== owner)
				throw new Error(`Finish the interrupted definition migration in ${receipt.pending.owner} first.`);
			receipt.pending = { owner, digest: digest(value) };
			await save();
			await write();
			await finish(owner);
		};
		const resumed = async (owner: string, value: unknown) => {
			if (receipt.pending?.owner !== owner || receipt.pending.digest !== digest(value)) return false;
			await finish(owner);
			notices.push(`recovered ${owner}`);
			return true;
		};
		// A crash must never leave data requiring a newer reader without its floor.
		if (floor < DEFINITION_LAYOUT) await writeFileAtomically(marker, `${DEFINITION_LAYOUT}\n`);
		const userFile = await realTarget(path.join(agent, PERSONA_STATE_FILE));
		const migratePersonas = async (root: string, kind: "User" | "Project" | "Session") => {
			const owner = path.join(root, OLD_PERSONAS);
			if (receipt.done.includes(owner)) return;
			const session = kind === "Session";
			if (session) {
				const entry = await fs.lstat(owner).catch(error => {
					if (!isEnoent(error)) throw error;
				});
				if (!sessionPersonaFiles(root) || (entry && !entry.isFile()))
					throw new Error(`Unsafe Session persona store: ${root}`);
			}
			const destination = await realTarget(path.join(root, PERSONA_STATE_FILE));
			const guard = await createSessionPathGuard(session ? root : undefined);
			if ((await guard(destination)) || (await guard(await realTarget(owner))))
				throw new Error(`Foreign Session persona store: ${root}`);
			const shared = kind === "Project" && destination === userFile;
			const previous = await readOptional(owner);
			const current = await readOptional(destination);
			if (current === undefined && previous === undefined) {
				await finish(owner);
				return;
			}
			const original = structuredClone(current);
			const state = current === undefined ? emptyPersonaState() : validatePersonaState(current);
			if (await resumed(owner, state)) return;
			const before = digest(state);
			await normalizeSources(state, root, kind, false);
			if (previous !== undefined && (await realTarget(owner)) !== destination) {
				const old = validatePersonaState(previous);
				await normalizeSources(old, root, kind, shared);
				const names = new Map<string, string>();
				for (const [name, def] of Object.entries(old.personas)) names.set(name, insert(state.personas, name, def));
				for (const [id, name] of Object.entries(old.sessionPersonas))
					if (!Object.hasOwn(state.sessionPersonas, id)) {
						state.sessionPersonas[id] = names.get(name) ?? name;
						if (old.sessionSources?.[id]) (state.sessionSources ??= {})[id] = old.sessionSources[id];
						if (old.redirects?.[id]) (state.redirects ??= {})[id] = old.redirects[id];
					}
			}
			if (digest(state) === before) {
				await finish(owner);
				return;
			}
			const write = async () => {
				if (!Bun.deepEquals(await readOptional(destination), original))
					throw new Error(`Persona store changed during migration: ${destination}. Retry startup.`);
				await writeFileAtomically(destination, `${JSON.stringify(state, null, 2)}\n`);
			};
			await publish(owner, state, () =>
				session ? writeSessionDefinition(root, write) : withFileLock(destination, write),
			);
			notices.push(`${kind} personas (${Object.keys(state.personas).length})`);
		};
		const liveOwner = "User live personas";
		if (!receipt.done.includes(liveOwner)) {
			const sources = await Promise.all(
				["neopi-live-personas.json", "omomp-live-personas.json"].map(file => readOptional(path.join(agent, file))),
			);
			if (sources.every(source => source === undefined)) await finish(liveOwner);
			else {
				await settings.reloadFromDisk();
				const state: LivePersonaState = structuredClone(
					validateLivePersonaState(
						settings.readScopeValue(cfgLivePersonaDefinitions, "global") ?? { personas: {} },
					),
				);
				let active = settings.readScopeValue(cfgLivePersona, "global");
				if (!(await resumed(liveOwner, { state, active }))) {
					for (const source of sources) {
						if (source === undefined) continue;
						if (
							!isRecord(source) ||
							source.schemaVersion !== 1 ||
							(source.active !== undefined && typeof source.active !== "string")
						)
							throw new Error("Invalid legacy live persona state");
						if (!isRecord(source.personas)) throw new Error("Invalid legacy live persona definitions");
						const { Codex, ...custom } = source.personas;
						if (Codex !== undefined && source.codex !== undefined) insert(custom, "Codex (migrated)", Codex);
						const old = validateLivePersonaState({
							personas: custom,
							defaultIngest: source.defaultIngest,
							codex: source.codex ?? Codex,
						});
						if (old.defaultIngest && !state.defaultIngest) state.defaultIngest = old.defaultIngest;
						if (old.codex) {
							if (!state.codex) state.codex = old.codex;
							else insert(state.personas, "Codex (migrated)", old.codex);
						}
						for (const [name, def] of Object.entries(old.personas)) {
							const assigned = insert(state.personas, name, def);
							if (active === undefined && source.active === name) active = assigned;
						}
						active ??= source.active;
					}
					await publish(liveOwner, { state, active }, async () => {
						settings.writeScopeValue(cfgLivePersonaDefinitions, state, "global");
						if (active !== undefined) settings.writeScopeValue(cfgLivePersona, active, "global");
						await settings.flush();
					});
					notices.push(`User live personas (${Object.keys(state.personas).length})`);
				}
			}
		}
		await migratePersonas(agent, "User");
		const project = getProjectAgentDir(cwd);
		if (project !== agent) await migratePersonas(project, "Project");
		const sessions = getSessionsDir(agent);
		if (!receipt.done.includes(sessions)) {
			const files = new Bun.Glob(`**/{${OLD_PERSONAS},${PERSONA_STATE_FILE}}`);
			if (
				await fs.stat(sessions).catch(error => {
					if (!isEnoent(error)) throw error;
				})
			) {
				for await (const file of files.scan({ cwd: sessions, absolute: true, dot: true, followSymlinks: false })) {
					const root = await readSessionDefinitionDirectory(path.dirname(file));
					if (root) await migratePersonas(root, "Session");
				}
			}
			await finish(sessions);
		}
		if (sessionDir && !isWithin(sessionDir, sessions)) {
			const root = await readSessionDefinitionDirectory(sessionDir);
			if (root) await migratePersonas(root, "Session");
		}
		// A malformed optional roster must not keep the operator out of NeoPi.
		try {
			const chains = await migrateChains(cwd, agent);
			if (chains) notices.push(chains);
		} catch (error) {
			notices.push(`Prompt chain import failed; repair the source and restart: ${String(error)}`);
		}
		return notices.length ? `Migrated definitions: ${notices.join("; ")}.` : undefined;
	});
}
