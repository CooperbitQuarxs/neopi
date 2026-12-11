/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain. Each Mixture of
 * Agents milestone registers only the keys it reads.
 */
import { register } from "../config/registry";

export const cfgMoaMaxHops = register({
	id: "moa.max_hops",
	type: "number",
	default: 24,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Max Hops",
		description:
			"Choose the default number of member steps per mixture run window before its normal limit action. An individual mixture can set its own limits.max_hops.",
	},
});

export const cfgMoaHardMaxHops = register({
	id: "moa.hard_max_hops",
	type: "number",
	default: 200,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Hard Hop Cap",
		description:
			"Stop a mixture after this many total member steps, including across resumes. This lifetime cap overrides the normal limit action; a higher cap permits more calls.",
	},
});

export const cfgMoaShowTraceCards = register({
	id: "moa.show_trace_cards",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Show Mixture Trace Cards",
		description:
			"Show expandable cards for mixture steps above the answer. Turn off for a quieter transcript; the mixture still runs the same way.",
	},
});

export const cfgMoaPartBudgetTokens = register({
	id: "moa.part_budget_tokens",
	type: "number",
	default: 16_000,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Transit Part Budget",
		description:
			"Limit the tokens each part of a handoff can carry to the next mixture member. Lower values trim more text and save room in the next model’s prompt.",
	},
});

export const cfgMoaConversationBudgetTokens = register({
	id: "moa.conversation_budget_tokens",
	type: "number",
	default: 8_000,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Conversation Budget",
		description:
			"Cap earlier conversation for mixture handoffs. Templates decide whether to include it. Lower values save prompt space but give members less context.",
	},
});

export const cfgMoaBudgetUsd = register({
	id: "moa.budget_usd",
	type: "number",
	default: 0,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Budget (USD)",
		description:
			"Default USD threshold for the limit action in each run window. A mixture can override it; a call can exceed it. 0 turns it off, not the lifetime cap.",
	},
});

export const cfgMoaHardBudgetUsd = register({
	id: "moa.hard_budget_usd",
	type: "number",
	default: 0,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Hard Budget (USD)",
		description:
			"Stop the mixture once recorded lifetime spending reaches this amount in USD, including across resumes. 0 disables this cap. It is checked between steps, so a running call can exceed it.",
	},
});

export const cfgMoaWallClockMinutes = register({
	id: "moa.wall_clock_minutes",
	type: "number",
	default: 240,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Time Limit",
		description:
			"Default minutes per run window before the limit action. A mixture can override it. The deadline can interrupt regular calls, but not the final limit-action call.",
	},
});

export const cfgMoaOnLimit = register({
	id: "moa.on_limit",
	type: "enum",
	values: ["stop", "pause", "judge"] as const,
	default: "pause",
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Limit Action",
		description:
			"At a normal limit, stop, pause, or judge using a configured final model. If that model ran last, stop instead. Hard caps always stop the run.",
	},
});

export const cfgMoaJudgeMinConfidence = register({
	id: "moa.judge_min_confidence",
	type: "number",
	default: 0.55,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Route Confidence Floor",
		description:
			"Choose the minimum confidence for accepting a native judge’s route choice. A higher value uses the mixture’s fallback more often; a route can override it. Other judge types do not use this threshold.",
	},
});

export const cfgMoaDecisionStateTokens = register({
	id: "moa.decision_state_tokens",
	type: "number",
	default: 4_000,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Decision State Budget",
		description:
			"Limit tokens per state part supplied to a judge when it chooses a route, decides whether to stop, or returns a verdict. Smaller values save prompt space but may remove evidence.",
	},
});

export const cfgMoaTranscriptBudgetTokens = register({
	id: "moa.transcript_budget_tokens",
	type: "number",
	default: 24_000,
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Transcript Budget",
		description:
			"Set the default budget for folding prior mixture output. The newest two steps stay verbatim even over budget, but the separate part limit can still trim them.",
	},
});

export const cfgMoaSummaryModel = register({
	id: "moa.summary_model",
	type: "string",
	default: "@smol",
	ui: {
		tab: "model",
		group: "Mixture of Agents",
		label: "Mixture Summary Model",
		description:
			"Choose the model or role that summarizes earlier mixture steps when the handoff asks for a summary. It must resolve to an allowed model that is not a mixture.",
	},
});
