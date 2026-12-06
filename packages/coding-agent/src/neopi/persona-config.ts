/**
 * `/persona` command surface shared by the TUI and text (ACP/RPC) modes, plus
 * the doc conversion for the fullscreen persona editor, which also edits live
 * voice personas for `/live configure`.
 */
import type { PersonaConfigDoc, PersonaConfigEntry } from "@oh-my-pi/pi-tui/overlays/persona-config";
import type { Settings, SettingsScope } from "../config/settings";
import {
	liveIngestSettingsFromFields,
	liveIngestSourceFields,
	type LiveIngestPersonaSettings,
} from "../live/ingest-settings";
import {
	CODEX_LIVE_PERSONA,
	createLivePersonaFeature,
	DEFAULT_LIVE_PERSONA,
	defaultLiveInstructions,
	type LivePersonaDefinition,
} from "../live/personas";
import type { AgentSession } from "../session/agent-session";
import {
	type PersonaDefinition,
	type PersonaHost,
	type PersonaUi,
	parsePersonaDefinition,
	personaFeature,
} from "./persona";

/** Editor variant: system-prompt personas, or live voice personas (`/live configure`). */
export type PersonaScope = "persona" | "live";

/** Where the live editor reads and writes the `live.persona` selection. */
export interface LivePersonaSelectionScope {
	settings: Settings;
	scope: SettingsScope;
}

export const PERSONA_USAGE =
	"Usage: /persona [set <name>|off|list|show <name>|status|clone <source> <name>|delete <name>]";

export const PERSONA_SUBCOMMANDS = [
	{ name: "set", description: "Switch to a persona", usage: "<name>" },
	{ name: "off", description: "Stop using a persona" },
	{ name: "list", description: "List personas; * marks the active one" },
	{ name: "show", description: "Print a persona's definition", usage: "<name>" },
	{ name: "status", description: "Show the active persona" },
	{ name: "clone", description: "Copy a persona under a new name", usage: "<source> <name>" },
	{ name: "delete", description: "Delete a persona", usage: "<name>" },
] as const;

/** A persona name offered by autocomplete. */
export interface PersonaNameItem {
	name: string;
	description: string;
	active: boolean;
}

function firstLine(text: string): string {
	const line = text.trim().split("\n", 1)[0] ?? "";
	return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** System-prompt personas for completion; `sessionId` marks the session's active persona. */
export async function personaNameItems(sessionId: string | undefined): Promise<PersonaNameItem[]> {
	const data = await personaFeature().data(sessionId ?? "");
	return data.items.map(item => ({
		name: item.name,
		description: `${item.definition.mode} · ${item.definition.source.kind === "file" ? item.definition.source.path : firstLine(item.definition.source.content)}`,
		active: item.active,
	}));
}

/** Live personas for the `/settings` Live Persona picker, built-ins first. */
export async function livePersonaOptions(
	settings: Settings,
): Promise<Array<{ value: string; label: string; description: string }>> {
	const data = await createLivePersonaFeature(undefined, settings).data();
	return data.items.map(item => ({
		value: item.name,
		label: item.name,
		description: item.editableBuiltin
			? "Optional built-in persona with its own model and voice"
			: item.builtin
				? "Built-in live voice instructions"
				: firstLine(item.instructions),
	}));
}

export interface ParsedPersonaCommand {
	verb: string;
	args: string[];
}

export function parsePersonaCommand(input: string): ParsedPersonaCommand {
	const [verb = "", ...args] = input.trim().split(/\s+/).filter(Boolean);
	return { verb: verb.toLowerCase(), args };
}

/**
 * Run a non-menu persona subcommand. Returns the message to show, or
 * `undefined` when the verb/arguments do not form a command (caller shows usage).
 */
export async function runPersonaCommand(command: ParsedPersonaCommand, host: PersonaHost): Promise<string | undefined> {
	const { verb, args } = command;
	const [first, second] = args;
	const personas = personaFeature();
	switch (verb) {
		case "set":
			return first ? personas.use(first, host) : undefined;
		case "off":
			return personas.off(host);
		case "list":
			return personas.list(host.sessionId);
		case "show":
			return first ? personas.show(first) : undefined;
		case "":
		case "status":
			return personas.status(host.sessionId);
		case "clone":
			return first && second ? personas.clone(first, second) : undefined;
		case "delete":
			return first ? personas.delete(first, host) : undefined;
		default:
			return undefined;
	}
}

function entry(fields: Partial<PersonaConfigEntry> & { name: string }): PersonaConfigEntry {
	return {
		mode: "replace",
		sourceKind: "inline",
		content: "",
		path: "",
		literal: "",
		inheritToTasks: false,
		...fields,
	};
}

export async function loadPersonaConfigDoc(
	scope: PersonaScope,
	sessionId: string,
	selection?: LivePersonaSelectionScope,
): Promise<PersonaConfigDoc> {
	if (scope === "live") {
		const data = await createLivePersonaFeature(undefined, selection?.settings).data(selection?.scope);
		return {
			entries: data.items.map(item =>
				entry({
					name: item.name,
					originalName: item.builtin ? undefined : item.name,
					builtin: item.builtin || undefined,
					editableBuiltin: item.editableBuiltin,
					liveModel: item.model,
					liveVoice: item.voice,
					content: item.instructions,
					sources: liveIngestSourceFields(item.ingest),
					sourcesRaw: structuredClone(item.ingest),
				}),
			),
			active: data.active === DEFAULT_LIVE_PERSONA ? undefined : data.active,
		};
	}
	const data = await personaFeature().data(sessionId);
	return {
		entries: data.items.map(item => {
			const { definition } = item;
			return entry({
				name: item.name,
				originalName: item.name,
				mode: definition.mode,
				sourceKind: definition.source.kind,
				content: definition.source.kind === "inline" ? definition.source.content : "",
				path: definition.source.kind === "file" ? definition.source.path : "",
				literal: definition.literal ?? "",
				inheritToTasks: definition.inheritToTasks === true,
			});
		}),
		active: data.active,
	};
}

/**
 * Persist the editor's doc. For live personas, definitions are saved and, with a
 * `selection`, a changed active entry is written to `live.persona` in that scope;
 * an unchanged selection writes nothing, so saving never pins an inherited value.
 */
export async function savePersonaConfigDoc(
	scope: PersonaScope,
	doc: PersonaConfigDoc,
	host: PersonaHost,
	selection?: LivePersonaSelectionScope,
): Promise<string> {
	if (scope === "live") {
		const personas: Record<string, { instructions: string; ingest: LiveIngestPersonaSettings }> = {};
		let defaultIngest: LiveIngestPersonaSettings | undefined;
		let codex: LivePersonaDefinition | undefined;
		for (const item of doc.entries) {
			const ingest = liveIngestSettingsFromFields(item.sources, item.sourcesRaw);
			if (item.name === CODEX_LIVE_PERSONA && item.editableBuiltin) {
				codex = { instructions: item.content, ingest };
				if (item.liveModel?.trim()) codex.model = item.liveModel.trim();
				if (item.liveVoice?.trim()) codex.voice = item.liveVoice.trim();
			} else if (item.builtin) defaultIngest = ingest;
			else personas[item.name] = { instructions: item.content, ingest };
		}
		const live = createLivePersonaFeature(undefined, selection?.settings);
		const saved = await live.saveAll(personas, defaultIngest, codex);
		if (!selection) return saved;
		const next = doc.active ?? DEFAULT_LIVE_PERSONA;
		if ((await live.data(selection.scope)).active === next) return saved;
		return `${saved} ${await live.use(next, selection.scope)}`;
	}
	const personas: Record<string, PersonaDefinition> = {};
	const renames = new Map<string, string>();
	for (const item of doc.entries) {
		personas[item.name] = parsePersonaDefinition(
			item.mode,
			item.sourceKind,
			item.sourceKind === "inline" ? item.content : item.path,
			item.mode === "literal-substitute" ? item.literal : undefined,
			item.inheritToTasks,
		);
		if (item.originalName && item.originalName !== item.name) renames.set(item.originalName, item.name);
	}
	return personaFeature().saveAll(personas, renames, doc.active, host);
}

/** Content a new entry starts from in the editor. */
export function newPersonaContent(scope: PersonaScope): string {
	return scope === "live" ? defaultLiveInstructions : "";
}

/** Persona capabilities of a live session; `ui` is present only in the TUI. */
export function sessionPersonaHost(session: AgentSession, ui?: PersonaUi): PersonaHost {
	return {
		sessionId: session.sessionManager.getSessionId(),
		ui,
		invalidatePromptCache: () => session.invalidatePromptCache(),
		appendEntry: (customType, data) => {
			session.sessionManager.appendCustomEntry(customType, data);
		},
	};
}
