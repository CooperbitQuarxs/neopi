import type { Settings } from "../config/settings";
import { type LivePersonaDefinition, resolveActiveCodexLivePersona } from "./personas";
import { cfgLiveModel, resolveLiveVoice } from "./settings";

/** What one live call runs with, identical for `/live`, extensions, RPC, and Tern. */
export interface LiveCallProfile {
	voice: string;
	model: string;
	/** The Codex persona when it is the selected live persona. */
	codex: LivePersonaDefinition | undefined;
}

/** An explicit voice wins over the persona's voice, which wins over the `live.voice` setting. */
export async function resolveLiveCallProfile(settings: Settings, explicitVoice?: string): Promise<LiveCallProfile> {
	const codex = await resolveActiveCodexLivePersona(undefined, settings);
	return {
		voice: explicitVoice?.trim() || codex?.voice || resolveLiveVoice(settings),
		model: codex?.model || cfgLiveModel.get(settings),
		codex,
	};
}
