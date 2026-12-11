/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, type ScopeLike } from "../config/registry";
import { DEFAULT_LIVE_MODEL, LIVE_MODEL_OPTIONS } from "./protocol";
import { DEFAULT_LIVE_VOICE, LIVE_VOICE_OPTIONS } from "./voices";

export const cfgLiveModel = register({
	id: "live.model",
	type: "string",
	default: DEFAULT_LIVE_MODEL,
	validate: value => {
		if (value === undefined) return;
		if (typeof value !== "string" || !value || /\s/.test(value)) {
			throw new Error("Live model must be a nonempty model slug without whitespace");
		}
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Model",
		description: "Model requested for the next live call; the service does not report which model answers",
		options: LIVE_MODEL_OPTIONS,
	},
});

export const cfgLiveVoice = register({
	id: "live.voice",
	type: "string",
	default: DEFAULT_LIVE_VOICE,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Voice",
		description: "Voice of realtime voice sessions; a custom live endpoint may take other names (set in config)",
		options: LIVE_VOICE_OPTIONS,
	},
});

/** Selected live persona by name; definitions live in `neopi-live-personas.json` (see `./personas`). */
export const cfgLivePersona = register({
	id: "live.persona",
	type: "string",
	default: "default",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Persona",
		description: "Persona that drives the next /live call; edit personas in /live configure",
		options: [
			{ value: "default", label: "Default", description: "Built-in live voice instructions" },
			{ value: "Codex", label: "Codex", description: "Optional built-in persona with its own model and voice" },
		],
	},
});

export const cfgLiveModelCatalogPath = register({
	id: "live.modelCatalogPath",
	type: "string",
	default: "~/.bnuuy-agents/skills/model-catalog/catalog.json",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Model Catalog",
		description: "Path to the operator-editable model catalog JSON used for effort alerts.",
	},
});

export const cfgLiveDelegationDelivery = register({
	id: "live.delegationDelivery",
	type: "enum",
	values: ["steer", "followUp", "interrupt"],
	default: "steer",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Handoff Delivery",
		description:
			"When live voice hands a request to the main agent, steer current work, queue it for the next yield, or interrupt and restart. Changes affect the next handoff.",
		options: [
			{ value: "steer", label: "Steer without cancelling (default)" },
			{ value: "followUp", label: "Queue for next yield" },
			{ value: "interrupt", label: "Interrupt and restart" },
		],
	},
});

export const cfgLiveSuppressDelegateKeyword = register({
	id: "live.suppressDelegateKeyword",
	type: "string",
	default: "Iris",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Direct-Address Keyword",
		description:
			"Say this at the start to address the voice agent only; the main agent will not receive the request. Matching ignores case and punctuation. Leave blank to disable it.",
	},
});

export const cfgLiveForceUtteranceKeyword = register({
	id: "live.forceUtteranceKeyword",
	type: "string",
	default: "relay",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Force-Utterance Keyword",
		description:
			"Say this anywhere in a finished utterance to hand it to the main agent. Addressing only the voice agent takes priority. Empty disables it.",
	},
});

export const cfgLiveHoldMode = register({
	id: "live.holdMode",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Hold Mode",
		description:
			"Hold unsent speech until you submit or force a handoff. A reply already playing is not interrupted.",
	},
});

export const cfgLiveQuietFloorMs = register({
	id: "live.quietFloorMs",
	type: "number",
	default: 0,
	validate: value => {
		if (typeof value === "number" && value < 0) throw new Error("Live quiet floor must not be negative");
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Quiet Floor (ms)",
		description:
			"Wait at least this many milliseconds after speaking or editing the composer before starting a new voice reply or handoff. Zero disables this wait.",
		options: [
			{ value: "0", label: "Disabled (default)" },
			{ value: "2000", label: "2000 ms" },
			{ value: "5000", label: "5000 ms" },
			{ value: "10000", label: "10000 ms" },
		],
	},
});
export const cfgLiveForceDelegateKeyword = register({
	id: "live.forceDelegateKeyword",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Force-Delegate Keyword",
		description:
			"End the composer text with this phrase to send it to the main agent after the configured silence. Empty disables it.",
	},
});

export const cfgLiveBlockDelegateKeyword = register({
	id: "live.blockDelegateKeyword",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Block-Delegate Keyword",
		description:
			"If a finished spoken request contains this phrase, keep it with the voice agent instead of sending it to the main agent. Empty disables it.",
	},
});

export const cfgLiveSubmitKeyword = register({
	id: "live.submitKeyword",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Submit Keyword",
		description:
			"End a request with this phrase to release it after the silence interval. The voice agent can answer or hand it off; the phrase does not force delegation. Empty disables it.",
	},
});

export const cfgLiveSubmitSilenceMs = register({
	id: "live.submitSilenceMs",
	type: "number",
	default: 2000,
	validate: value => {
		if (typeof value === "number" && value < 0) throw new Error("Live submit silence must not be negative");
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Submit Silence (ms)",
		description:
			"How many milliseconds speech and typing must stay quiet before a trailing submit or force-delegate phrase takes effect. Speech must be finalized first.",
		options: [
			{ value: "0", label: "Immediately" },
			{ value: "500", label: "500 ms" },
			{ value: "1000", label: "1000 ms" },
			{ value: "2000", label: "2000 ms (default)" },
			{ value: "3000", label: "3000 ms" },
			{ value: "5000", label: "5000 ms" },
			{ value: "10000", label: "10000 ms" },
		],
	},
});

function validateLiveEndpoint(raw: unknown): void {
	if (typeof raw !== "string" || !raw.trim()) return;
	let protocol: string;
	try {
		protocol = new URL(raw.trim()).protocol;
	} catch {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
	if (protocol !== "http:" && protocol !== "https:") {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
}

export const cfgLiveEndpoint = register({
	id: "live.endpoint",
	type: "string",
	default: undefined,
	validate: validateLiveEndpoint,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint",
		description:
			"Overrides automatic live voice routing with an OpenAI Realtime WebRTC-compatible server; empty prefers Codex, then an eligible NeoProxy login",
	},
});

export const cfgLiveApiKey = register({
	id: "live.apiKey",
	type: "string",
	default: undefined,
	credential: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint API Key",
		description: "Bearer key sent only to the live endpoint: a literal, an environment variable name, or !command",
	},
});

/** The voice a live session uses: an explicit choice, else the `live.voice` setting, else the default. */
export function resolveLiveVoice(scope: ScopeLike, voice?: string): string {
	return voice?.trim() || cfgLiveVoice.get(scope).trim() || DEFAULT_LIVE_VOICE;
}
