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
			"Choose how the next live handoff reaches the main agent: steer without cancelling, queue until it yields, or interrupt and restart.",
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
			"Say this at the start to address only the voice agent. The main agent may still get the transcript. Matching ignores case and punctuation. Leave blank to disable it.",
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
			"Say this anywhere to delegate once speech is final. Direct address and block phrases take priority. Hold and quiet still apply. Leave blank to disable it.",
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
			"Pause new voice replies and handoffs until you submit or force a handoff. This does not mute your microphone or interrupt a reply already playing.",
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
			"Delay new voice replies and handoff delivery by this many milliseconds after speech or edits. A manual Interrupt and restart handoff can cancel work sooner. 0 disables the wait.",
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
			"End the composer text or live transcript with this phrase to force a handoff after the required silence. Voice-only speech stays out. Leave blank to disable it.",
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
			"Keep matching finalized speech out of automatic live handoffs. This does not redact the live transcript or block direct sends to the main agent. Restart live voice to change it.",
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
			"Setting a phrase holds new voice input until submission, even with Hold Mode off. End a request with it to submit after the required silence, without forcing a handoff.",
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
			"Milliseconds of silence before a trailing submit or force-delegate phrase runs. Speech must be final, and the quiet floor still applies if it is longer.",
		options: [
			{ value: "0", label: "No extra delay" },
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
