/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { combine, register, type SettingValueOf } from "../config/registry";

// TTSR
export const cfgTtsrEnabled = register({
	id: "ttsr.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR",
		description:
			"Check streaming output and tool arguments for rules, and allow judged rules. Matches can interrupt a reply, block a tool call, or warn the agent.",
	},
});

export const cfgTtsrJudge = register({
	id: "ttsr.judge",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "Judged Rules",
		description:
			"Question rules send eligible reply text, reasoning, or tool arguments to the judge. Auto requires a native judge; violations warn without interrupting.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Judge only when the judge role resolves to a native TypeSafe jev model",
			},
			{ value: "on", label: "On", description: "Always judge, whichever model the judge role resolves to" },
			{ value: "off", label: "Off", description: "Never judge; question rules stay inactive" },
		],
	},
});

export const cfgTtsrContextMode = register({
	id: "ttsr.contextMode",
	type: "enum",
	values: ["discard", "keep"] as const,
	default: "discard",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Context Mode",
		description:
			"Keep or drop the interrupted reply from the model's retry context. This does not delete it from the session log.",
	},
});

export const cfgTtsrInterruptMode = register({
	id: "ttsr.interruptMode",
	type: "enum",
	values: ["never", "prose-only", "tool-only", "always"] as const,
	default: "always",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Interrupt Mode",
		description:
			"Choose the default interruption scope: text and reasoning, tool calls, both, or neither. Individual rules can override it; matches can still add warnings.",
		options: [
			{ value: "always", label: "always", description: "Interrupt on prose and tool streams" },
			{ value: "prose-only", label: "prose-only", description: "Interrupt only on reply/thinking matches" },
			{ value: "tool-only", label: "tool-only", description: "Interrupt only on tool-call argument matches" },
			{ value: "never", label: "never", description: "Never interrupt; inject warning after completion" },
		],
	},
});

export const cfgTtsrRepeatMode = register({
	id: "ttsr.repeatMode",
	type: "enum",
	values: ["once", "after-gap"] as const,
	default: "once",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Repeat Mode",
		description: "How rules can repeat: once per session or after a message gap",
	},
});

export const cfgTtsrRepeatGap = register({
	id: "ttsr.repeatGap",
	type: "number",
	default: 10,
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Repeat Gap",
		description:
			"For rules that repeat after a gap, count this many model turns after the warning lands before the same rule can fire again.",
		options: [
			{ value: "5", label: "5 messages" },
			{ value: "10", label: "10 messages" },
			{ value: "15", label: "15 messages" },
			{ value: "20", label: "20 messages" },
			{ value: "30", label: "30 messages" },
		],
	},
});

export const cfgTtsrBuiltinRules = register({
	id: "ttsr.builtinRules",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "Built-in Rules",
		description: "Load the default rules shipped with the agent (override individually with ttsr.disabledRules)",
	},
});

export const cfgTtsrDisabledRules = register({
	id: "ttsr.disabledRules",
	type: "array",
	default: [] as string[],
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "Disabled Rules",
		description:
			"List exact names of bundled or custom rules to exclude from streaming checks, always-on instructions, and the rulebook. This does not delete rule files.",
	},
});

/** Time-traveling stream rules configuration (`ttsr.*`). */
export const cfgTtsr = combine({
	enabled: cfgTtsrEnabled,
	judge: cfgTtsrJudge,
	contextMode: cfgTtsrContextMode,
	interruptMode: cfgTtsrInterruptMode,
	repeatMode: cfgTtsrRepeatMode,
	repeatGap: cfgTtsrRepeatGap,
	builtinRules: cfgTtsrBuiltinRules,
	disabledRules: cfgTtsrDisabledRules,
});

/** Time-traveling stream rules configuration ({@link cfgTtsr}). */
export type TtsrSettings = SettingValueOf<typeof cfgTtsr>;
