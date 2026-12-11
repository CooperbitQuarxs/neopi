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
			"Choose the token budget for earlier conversation available to a mixture run. Lower values save prompt space but can leave members with less background; templates decide whether to use it.",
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
			"Set the default USD spending threshold per run window that triggers the mixture’s normal limit action. A mixture can override it; 0 disables this threshold. The separate lifetime cap still applies. Checks occur between steps, so a call can exceed it.",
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
			"Choose the default wall-clock minutes per mixture run window before its normal limit action. A mixture can set its own time limit; the deadline also applies to calls.",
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
			"When a normal time, step or spending limit is reached, stop, pause for a later resume, or ask a final model. The latter requires a final model in each mixture using this default and may stop instead of repeating the same final model. Hard limits always stop.",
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
			"Choose the default token budget for earlier mixture output passed in handoffs. A handoff can override it; when over budget, it can omit or summarize older steps while keeping the latest two verbatim, which may themselves exceed the budget.",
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
			"Choose the model or model role that summarizes earlier steps for mixture handoffs configured to use summaries. Faster models can reduce time and cost; the selector must resolve to an allowed non-mixture model.",
	},
});
