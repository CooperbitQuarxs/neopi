/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

// Post-processing chains
export const cfgChainingAuto = register({
	id: "chaining.auto",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Chaining",
		label: "Chain Every Prompt",
		description:
			"Run submitted plain prompts through the active prompt chain. Configure a chain first: without one, the prompt stays unsent. Leave off to run the chain only on request.",
	},
});

export const cfgChainingActive = register({ id: "chaining.active", type: "string", default: "" });
