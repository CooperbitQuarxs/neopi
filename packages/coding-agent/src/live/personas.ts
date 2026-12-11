/**
 * Live personas: named instruction sets for the live voice model.
 *
 * Shares the NeoPi persona conventions: schema-v1 JSON state in the agent dir
 * written atomically through {@link JsonStateStore}, a named-persona record,
 * and loud errors on invalid mutations. The "default" persona is the bundled prompts/live-instructions.md
 * template: it is never stored, cannot be edited, deleted, or replaced (clone
 * it instead), and is what the resolver falls back to whenever the store is
 * missing, corrupt, or the selection dangles.
 *
 * The store holds definitions only. Which persona a call uses is the `live.persona`
 * setting ({@link cfgLivePersona}), resolved session > project > user like any
 * other setting. A pre-setting `active` field in the store moves into the user
 * scope the first time the store is read with settings available.
 *
 * Integration seam: {@link resolveLiveInstructions} returns the active
 * persona's raw instruction text with {{firstName}}/{{username}} template
 * variables intact, so the live controller can pass it through `prompt.render`
 * exactly as it renders the bundled template today.
 */
import * as nodePath from "node:path";
import { getAgentDir, logger } from "@oh-my-pi/pi-utils";
import { resolvePromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import { findScopedSettings, type Settings, type SettingsScope } from "../config/settings";
import { isRecord, JsonStateStore } from "../neopi/json-state";
import { codexLiveIngest, normalizeLiveIngestSettings, type LiveIngestPersonaSettings } from "./ingest-settings";
import codexInstructionsTemplate from "./prompts/codex-backend.md" with { type: "text" };
import { DEFAULT_LIVE_MODEL } from "./protocol";
import liveInstructionsTemplate from "./prompts/live-instructions.md" with { type: "text" };
import { cfgLivePersona } from "./settings";

/** Reserved name of the immutable bundled persona. */
export const DEFAULT_LIVE_PERSONA = "default";
export const CODEX_LIVE_PERSONA = "Codex";
const codexDefaults: LivePersonaDefinition = {
	instructions: codexInstructionsTemplate.trimEnd(),
	model: DEFAULT_LIVE_MODEL,
	voice: "maple",
};

/** Bundled default instruction template (raw, template variables intact). */
export const defaultLiveInstructions: string = liveInstructionsTemplate;

export interface LivePersonaDefinition {
	/** Raw live-model instructions; may reference {{firstName}}/{{username}} for prompt.render. */
	instructions: string;
	ingest?: LiveIngestPersonaSettings;
	model?: string;
	voice?: string;
}

export interface LivePersonaState {
	schemaVersion: 1;
	/** Custom personas by name; the bundled "default" is never stored. */
	personas: Record<string, LivePersonaDefinition>;
	/** Resolved settings for the bundled default, whose instruction text remains immutable. */
	defaultIngest?: LiveIngestPersonaSettings;
	codex?: LivePersonaDefinition;
	/** Legacy selection from before `live.persona`; migrated on read and never written. */
	active?: string;
}

export const emptyLivePersonaState = (): LivePersonaState => ({ schemaVersion: 1, personas: {} });

const isDefinition = (v: unknown): v is LivePersonaDefinition =>
	isRecord(v) &&
	typeof v.instructions === "string" &&
	(v.model === undefined || typeof v.model === "string") &&
	(v.voice === undefined || typeof v.voice === "string");

export function validateLivePersonaState(v: unknown): LivePersonaState {
	if (
		!isRecord(v) ||
		v.schemaVersion !== 1 ||
		!isRecord(v.personas) ||
		!Object.values(v.personas).every(isDefinition) ||
		(v.active !== undefined && typeof v.active !== "string")
	) {
		throw new Error("Invalid schema-v1 neopi-live-personas.json");
	}
	const state = v as unknown as LivePersonaState;
	if (state.codex !== undefined && !isDefinition(state.codex)) throw new Error("Invalid Codex live persona");
	const validateIngest = (value: unknown, field: string): void => {
		if (value === undefined) return;
		try {
			normalizeLiveIngestSettings(value);
		} catch (error) {
			throw new Error(
				`Invalid schema-v1 neopi-live-personas.json: ${field} ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	validateIngest(state.defaultIngest, "defaultIngest");
	validateIngest(state.codex?.ingest, "codex.ingest");
	for (const [name, persona] of Object.entries(state.personas))
		validateIngest(persona.ingest, `personas.${name}.ingest`);
	return v as unknown as LivePersonaState;
}

/** State file beside neopi-persona.json: profile, XDG, and PI_CODING_AGENT_DIR aware. */
export const defaultLivePersonaStatePath = (): string => nodePath.join(getAgentDir(), "neopi-live-personas.json");

/** Atomic schema-v1 store for live personas; see {@link JsonStateStore}. */
export class LivePersonaStore extends JsonStateStore<LivePersonaState> {
	constructor(path: string | (() => string) = defaultLivePersonaStatePath) {
		super(path, "omomp-live-personas.json", validateLivePersonaState, emptyLivePersonaState);
	}
}

export interface LivePersonaItem {
	name: string;
	instructions: string;
	active: boolean;
	/** True only for the immutable bundled default. */
	builtin: boolean;
	editableBuiltin?: boolean;
	model?: string;
	voice?: string;
	ingest: LiveIngestPersonaSettings;
}

export interface LivePersonaData {
	items: LivePersonaItem[];
	/** Selected persona: the effective `live.persona`, or the given scope's view of it. */
	active: string;
}

export interface LivePersonaFeature {
	/** `scope` resolves the selection through that settings scope only (the editor's view). */
	data(scope?: SettingsScope): Promise<LivePersonaData>;
	/** Select `name` for later live calls, optionally checking the target immediately before writing. */
	use(name: string, scope?: SettingsScope, beforeWrite?: () => void): Promise<string>;
	/** Remove just this layer's selection and return the validated selection it now inherits. */
	inherit(scope: SettingsScope, beforeWrite?: () => void): Promise<string>;
	clone(source: string, name: string): Promise<string>;
	edit(name: string, instructions: string): Promise<string>;
	delete(name: string): Promise<string>;
	/** Replace every custom live persona at once (the configuration menu's save); selection is untouched. */
	saveAll(
		personas: Record<string, LivePersonaDefinition>,
		defaultIngest?: LiveIngestPersonaSettings,
		codex?: LivePersonaDefinition,
	): Promise<string>;
}

const stateListeners = new Set<() => void>();

export function onLivePersonaStateChanged(listener: () => void): () => void {
	stateListeners.add(listener);
	return () => {
		stateListeners.delete(listener);
	};
}

function notifyLivePersonaStateChanged(): void {
	for (const listener of stateListeners) {
		try {
			listener();
		} catch (error) {
			logger.debug("live persona state listener failed", { error: String(error) });
		}
	}
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function validName(name: string): void {
	if (!NAME_PATTERN.test(name)) {
		throw new Error("Live persona name must contain only letters, numbers, '.', '_' or '-'");
	}
}

/** The bundled default may be cloned but never edited, deleted, or shadowed. */
function assertMutable(name: string): void {
	if (name.toLowerCase() === DEFAULT_LIVE_PERSONA) {
		throw new Error(
			`Live persona '${DEFAULT_LIVE_PERSONA}' is immutable: it cannot be edited, deleted, or replaced. Clone it instead.`,
		);
	}
}

function codexDefinition(state: LivePersonaState): LivePersonaDefinition {
	const override = state.codex ?? state.personas[CODEX_LIVE_PERSONA];
	return {
		instructions: override?.instructions.trim() ? override.instructions : codexDefaults.instructions,
		model: override?.model?.trim() || codexDefaults.model,
		voice: override?.voice?.trim() || codexDefaults.voice,
		...(override?.ingest === undefined ? {} : { ingest: override.ingest }),
	};
}

/** Settings scopes a selection can be written to, highest precedence first. */
const SELECTION_SCOPES = ["session", "project", "global"] as const satisfies readonly SettingsScope[];

/** The caller's settings, else the process-global instance; undefined before settings initialize. */
function liveSettings(settings: Settings | undefined): Settings | undefined {
	return settings ?? findScopedSettings();
}

/**
 * Read the store, moving a legacy `active` selection into the user-scope `live.persona`
 * (unless the user scope already selects one) and dropping it from the file. Without
 * settings the legacy field is left for a later read and is not consulted.
 */
async function readLivePersonaState(
	store: LivePersonaStore,
	settings: Settings | undefined,
): Promise<LivePersonaState> {
	const state = await store.read();
	const scoped = liveSettings(settings);
	if (state.active === undefined || !scoped) return state;
	const legacy = state.active;
	delete state.active;
	if (scoped.readScopeValue(cfgLivePersona, "global") === undefined && legacy !== DEFAULT_LIVE_PERSONA) {
		scoped.writeScopeValue(cfgLivePersona, legacy, "global");
		await scoped.flush();
	}
	await store.write(state);
	return state;
}

/** Validate a configured name without adopting, migrating, or writing the inspected state. */
export function validatedLivePersonaName(name: string, state: LivePersonaState | undefined): string {
	return state &&
		(name === DEFAULT_LIVE_PERSONA || name === CODEX_LIVE_PERSONA || state.personas[name]?.instructions?.trim())
		? name
		: DEFAULT_LIVE_PERSONA;
}

/**
 * The selected persona name, validated against `state`: the effective `live.persona`, or
 * the value visible through `scope` alone. Unknown or empty selections fall back to the
 * bundled default with a warning.
 */
function selectedLivePersona(state: LivePersonaState, settings: Settings | undefined, scope?: SettingsScope): string {
	const scoped = liveSettings(settings);
	if (!scoped) return DEFAULT_LIVE_PERSONA;
	const name = scope
		? String(scoped.resolveFileScopeValue(cfgLivePersona, scope).value ?? DEFAULT_LIVE_PERSONA)
		: cfgLivePersona.get(scoped);
	const active = validatedLivePersonaName(name, state);
	if (active !== name)
		logger.warn("Selected live persona missing or empty; using the default live persona", { persona: name });
	return active;
}

export async function resolveCodexLivePersona(statePath?: string): Promise<LivePersonaDefinition> {
	const store = new LivePersonaStore(statePath);
	try {
		return codexDefinition(await store.read());
	} catch (error) {
		logger.warn("Codex live persona state unreadable; using bundled settings", { error: String(error) });
		return { ...codexDefaults };
	}
}

/**
 * The Codex profile when it is the selected live persona, else undefined. Live calls use
 * this so the selected persona, not a hard-wired Codex prompt, drives the voice.
 */
export async function resolveActiveCodexLivePersona(
	statePath?: string,
	settings?: Settings,
): Promise<LivePersonaDefinition | undefined> {
	const store = new LivePersonaStore(statePath);
	try {
		const state = await readLivePersonaState(store, settings);
		return selectedLivePersona(state, settings) === CODEX_LIVE_PERSONA ? codexDefinition(state) : undefined;
	} catch (error) {
		logger.warn("Live persona state unreadable; using default live instructions", { error: String(error) });
		return undefined;
	}
}

/** Name of the selected live persona for `ingest-settings`; same validation as the resolvers. */
export async function resolveSelectedLivePersona(
	store: LivePersonaStore,
	settings?: Settings,
): Promise<{ state: LivePersonaState; active: string }> {
	const state = await readLivePersonaState(store, settings);
	return { state, active: selectedLivePersona(state, settings) };
}

export function createLivePersonaFeature(
	store: LivePersonaStore = new LivePersonaStore(),
	settings?: Settings,
): LivePersonaFeature {
	const readState = () => readLivePersonaState(store, settings);
	function instructionsOf(state: LivePersonaState, name: string): string {
		if (name === DEFAULT_LIVE_PERSONA) return liveInstructionsTemplate;
		if (name === CODEX_LIVE_PERSONA) return codexDefinition(state).instructions;
		const definition = state.personas[name];
		if (!definition) throw new Error(`Unknown live persona: ${name}`);
		return definition.instructions;
	}
	async function data(scope?: SettingsScope): Promise<LivePersonaData> {
		const state = await readState();
		const active = selectedLivePersona(state, settings, scope);
		const codex = codexDefinition(state);
		const customs = Object.entries(state.personas)
			.filter(([name]) => name !== CODEX_LIVE_PERSONA)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, definition]) => ({
				name,
				instructions: definition.instructions,
				active: name === active,
				builtin: false,
				ingest: normalizeLiveIngestSettings(definition.ingest),
			}));
		return {
			active,
			items: [
				{
					name: DEFAULT_LIVE_PERSONA,
					instructions: liveInstructionsTemplate,
					active: active === DEFAULT_LIVE_PERSONA,
					builtin: true,
					ingest: normalizeLiveIngestSettings(state.defaultIngest),
				},
				{
					...codex,
					name: CODEX_LIVE_PERSONA,
					active: active === CODEX_LIVE_PERSONA,
					builtin: true,
					editableBuiltin: true,
					ingest: codexLiveIngest(codex.ingest),
				},
				...customs,
			],
		};
	}
	return {
		data,
		async use(name, scope = "global", beforeWrite) {
			instructionsOf(await readState(), name);
			const scoped = liveSettings(settings);
			if (!scoped) throw new Error("Settings are not initialized; cannot select a live persona");
			beforeWrite?.();
			// The user scope stores the default as absence; narrower scopes store it to override wider ones.
			scoped.writeScopeValue(
				cfgLivePersona,
				name === DEFAULT_LIVE_PERSONA && scope === "global" ? undefined : name,
				scope,
			);
			await scoped.flush();
			notifyLivePersonaStateChanged();
			return `Live persona '${name}' selected in ${scope === "global" ? "user" : scope} scope.`;
		},
		async inherit(scope, beforeWrite) {
			const state = await store.peek();
			const scoped = liveSettings(settings);
			if (!scoped) throw new Error("Settings are not initialized; cannot select a live persona");
			beforeWrite?.();
			scoped.writeScopeValue(cfgLivePersona, undefined, scope);
			const active = selectedLivePersona(state, scoped, scope);
			await scoped.flush();
			notifyLivePersonaStateChanged();
			return active;
		},
		async clone(source, name) {
			validName(name);
			assertMutable(name);
			if (name === CODEX_LIVE_PERSONA) throw new Error("Codex is a reserved live persona");
			const state = await readState();
			if (state.personas[name]) throw new Error(`Live persona already exists: ${name}`);
			state.personas[name] = {
				instructions: instructionsOf(state, source),
				ingest:
					source === DEFAULT_LIVE_PERSONA
						? state.defaultIngest && normalizeLiveIngestSettings(state.defaultIngest)
						: source === CODEX_LIVE_PERSONA
							? codexLiveIngest(codexDefinition(state).ingest)
							: state.personas[source]?.ingest && normalizeLiveIngestSettings(state.personas[source]?.ingest),
			};
			await store.write(state);
			notifyLivePersonaStateChanged();
			return `Cloned live persona '${source}' into '${name}'.`;
		},
		async edit(name, instructions) {
			validName(name);
			assertMutable(name);
			const state = await readState();
			if (name !== CODEX_LIVE_PERSONA && !state.personas[name]) throw new Error(`Unknown live persona: ${name}`);
			if (!instructions.trim()) throw new Error("live persona instructions are empty");
			if (name === CODEX_LIVE_PERSONA) state.codex = { ...codexDefinition(state), instructions };
			else state.personas[name] = { ...state.personas[name], instructions };
			await store.write(state);
			notifyLivePersonaStateChanged();
			return `Updated live persona '${name}'.`;
		},
		async delete(name) {
			if (name === CODEX_LIVE_PERSONA) throw new Error("Codex is a permanent live persona");
			assertMutable(name);
			const state = await readState();
			if (!state.personas[name]) throw new Error(`Unknown live persona: ${name}`);
			delete state.personas[name];
			await store.write(state);
			const scoped = liveSettings(settings);
			if (scoped) {
				for (const scope of SELECTION_SCOPES) {
					if (scoped.readScopeValue(cfgLivePersona, scope) === name)
						scoped.writeScopeValue(cfgLivePersona, undefined, scope);
				}
				await scoped.flush();
			}
			notifyLivePersonaStateChanged();
			return `Deleted live persona '${name}'.`;
		},
		async saveAll(personas, defaultIngest, codex) {
			for (const [name, definition] of Object.entries(personas)) {
				validName(name);
				assertMutable(name);
				if (name === CODEX_LIVE_PERSONA) throw new Error("Codex is a reserved live persona");
				if (!definition.instructions.trim()) throw new Error(`${name}: live persona instructions are empty`);
			}
			const state = await readState();
			state.personas = personas;
			if (codex) {
				if (!codex.instructions.trim()) throw new Error("Codex live persona instructions are empty");
				state.codex = codex;
			}
			if (defaultIngest === undefined) delete state.defaultIngest;
			else state.defaultIngest = normalizeLiveIngestSettings(defaultIngest);
			await store.write(state);
			notifyLivePersonaStateChanged();
			const count = Object.keys(personas).length;
			return `Saved ${count} live persona${count === 1 ? "" : "s"}.`;
		},
	};
}

/**
 * Resolve the instruction template for the next live session.
 *
 * Returns the selected persona's raw instruction text, or the bundled
 * live-instructions.md template when no custom persona is selected. Never
 * throws: a missing, corrupt, or dangling store degrades to the default with a
 * logged warning, so live call start cannot be broken by persona state.
 *
 * Template variables ({{firstName}}, {{username}}) are preserved verbatim for
 * the controller's existing `prompt.render(instructions, user)` call.
 */
export async function resolveLiveInstructions(statePath?: string, cwd?: string, settings?: Settings): Promise<string> {
	const store = new LivePersonaStore(statePath);
	const bundled = () => resolvePromptAsset("live/live-instructions.md", liveInstructionsTemplate, { cwd }).text;
	let state: LivePersonaState;
	try {
		state = await readLivePersonaState(store, settings);
	} catch (error) {
		logger.warn("Live persona state unreadable; using default live instructions", {
			path: store.path,
			error: error instanceof Error ? error.message : String(error),
		});
		return bundled();
	}
	const active = selectedLivePersona(state, settings);
	if (active === CODEX_LIVE_PERSONA) return codexDefinition(state).instructions;
	if (active === DEFAULT_LIVE_PERSONA) return bundled();
	return state.personas[active]!.instructions;
}
