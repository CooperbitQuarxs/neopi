import * as path from "node:path";
import { isRecord, PRODUCT_NAME } from "@oh-my-pi/pi-utils";
import { combine, effect, register, type ScopeLike, type Setting, type SettingValueOf } from "../config/registry";
import { compileSelectorRegex, isRegexSelectorPattern } from "../config/selector-pattern";
import { BUILTIN_PERSONALITIES, validatePersonalityDefinition } from "../neopi/personalities";
import { cfgEditMode } from "../edit/settings";
import { cfgEvalJs } from "../eval/settings";
import {
	SERVICE_TIER_ANTHROPIC_OPTIONS,
	SERVICE_TIER_ANTHROPIC_VALUES,
	SERVICE_TIER_GOOGLE_OPTIONS,
	SERVICE_TIER_GOOGLE_VALUES,
	SERVICE_TIER_INHERIT_OPTIONS,
	SERVICE_TIER_INHERIT_SETTING_VALUES,
	SERVICE_TIER_OPENAI_OPTIONS,
	SERVICE_TIER_OPENAI_VALUES,
} from "../config/service-tier";
import {
	TINY_MODEL_DEVICE_DEFAULT,
	TINY_MODEL_DEVICE_SETTING_OPTIONS,
	TINY_MODEL_DEVICE_SETTING_VALUES,
} from "../tiny/device";
import {
	TINY_MODEL_DTYPE_DEFAULT,
	TINY_MODEL_DTYPE_SETTING_OPTIONS,
	TINY_MODEL_DTYPE_SETTING_VALUES,
} from "../tiny/dtype";
import { DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS, MAX_WEB_SEARCH_TIMEOUT_SECONDS } from "../web/search/types";
import { compileModelPatterns } from "../utils/model-patterns";
import { DEFAULT_USAGE_RESERVE_PCT } from "@oh-my-pi/pi-ai/auth-storage";
import { configureProviderStoreResponses } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { configureCodexAccessPrograms } from "@oh-my-pi/pi-ai/providers/openai-codex/access-programs";
import { configureProviderMaxInFlightRequests } from "@oh-my-pi/pi-ai/stream";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { formatKeyHint } from "@oh-my-pi/pi-tui/app-keybindings";
import { AUTO_THINKING, getConfiguredThinkingLevelMetadata, getThinkingLevelMetadata } from "@oh-my-pi/pi-tui/thinking";

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_NUMBER_RECORD: Record<string, number> = {};
const EMPTY_STRING_ARRAYS_RECORD: Record<string, string[]> = {};
const EMPTY_STRING_RECORD: Record<string, string> = {};
const DEFAULT_TOOL_CALL_LOOP_EXEMPT_TOOLS: string[] = ["wait"];

/** Scope of the resume picker's current-folder list. */
export const cfgSessionWorktreeScope = register({
	id: "session.worktreeScope",
	type: "enum",
	values: ["directory", "repo"] as const,
	default: "repo",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Resume Worktree Scope",
		description:
			"Choose whether the resume picker's current folder includes sessions from other repository worktrees",
		options: [
			{ value: "directory", label: "This Directory", description: "Only sessions saved for this directory" },
			{ value: "repo", label: "Repository Worktrees", description: "Also include sessions from sibling worktrees" },
		],
	},
});

// Power assertions: macOS IOKit, Linux login1/ScreenSaver, Windows execution state.
export const cfgPowerSleepPrevention = register({
	id: "power.sleepPrevention",
	type: "enum",
	values: ["off", "idle", "display", "system"] as const,
	default: "idle",
	ui: {
		tab: "interaction",
		group: "Power",
		label: "Sleep Prevention",
		description:
			"Keep the machine awake during active agent work. Each stronger level includes the previous one; merely waiting on a background job does not keep it awake.",
		options: [
			{
				value: "off",
				label: "Off",
				description: "Do not prevent any sleep",
			},
			{
				value: "idle",
				label: "Prevent Idle Sleep",
				description: "Keep the system awake while the agent is running a turn (macOS `caffeinate -i`)",
			},
			{
				value: "display",
				label: "Prevent Display Sleep",
				description: "Also keep the display from idle-sleeping (macOS `caffeinate -i -d`)",
			},
			{
				value: "system",
				label: "Prevent System Sleep",
				description:
					"Also block all system sleep on AC and declare the user active (macOS `caffeinate -i -d -s -u`)",
			},
		],
	},
});

export const cfgPrewalkEnabled = register({
	id: "prewalk.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Enable Prewalk",
		description:
			"Start with a planning model, then switch to the execution model at the first edit or write once a to-do list exists. If the to-do tool is unavailable, no list is required. --prewalk and --no-prewalk override this for the session.",
	},
});

export const cfgPrewalkPlanner = register({
	id: "prewalk.planner",
	type: "string",
	default: "",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Planning Selector",
		description:
			"Model or role that plans at startup, /new, /prewalk and restart. Use a role alias or provider/model:effort. Leave blank to keep the current model; restart uses @default instead.",
	},
});

export const cfgPrewalkExecution = register({
	id: "prewalk.execution",
	type: "string",
	default: "@smol",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Execution Selector",
		description:
			"Model or role for configured and manual handoffs, including /prewalk and restart. Use a role alias or provider/model:effort. --prewalk-into overrides it for one session; automatic prewalk uses its own target.",
	},
});

export const cfgPrewalkPlannerFallbacks = register({
	id: "prewalk.plannerFallbacks",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Planning Fallbacks",
		description:
			"If the planning selector is unavailable, try these role aliases or provider/model:effort selectors in order.",
		editor: "json",
		ordered: true,
	},
});

export const cfgPrewalkExecutionFallbacks = register({
	id: "prewalk.executionFallbacks",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Execution Fallbacks",
		description:
			"If the execution selector is unavailable, try these role aliases or provider/model:effort selectors in order.",
		editor: "json",
		ordered: true,
	},
});

export const cfgPrewalkAuto = register({
	id: "prewalk.auto",
	type: "enum",
	values: ["off", "suggest", "on"] as const,
	default: "off",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Auto Prewalk",
		description:
			"For each new main-agent task, ask the native judge resolved through the judge role whether planning is the hard part. Suggest reports its answer; On can hand implementation to another model. Requires a native judge and works independently of Enable Prewalk.",
		options: [
			{ value: "off", label: "Off", description: "Never classify prompts for prewalk" },
			{
				value: "suggest",
				label: "Suggest",
				description: "Classify each task and report the decision without arming prewalk",
			},
			{
				value: "on",
				label: "On",
				description:
					"For confidently front-loaded tasks, arm a handoff from the active model to the auto target; the next task starts back on the planning model",
			},
		],
	},
});

export const cfgPrewalkAutoTarget = register({
	id: "prewalk.autoTarget",
	type: "string",
	default: "@smol",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Auto-prewalk target",
		description: "Model or role (default '@smol') auto-prewalk hands off to at the first edit/write.",
	},
});

function isPositiveLimit(limit: unknown): limit is number {
	return typeof limit === "number" && Number.isFinite(limit) && limit > 0;
}

/** Per-provider request limits floored to whole numbers ≥ 1; non-positive or non-numeric entries are dropped. */
export function normalizeProviderMaxInFlightRequests(value: unknown): Record<string, number> {
	const normalized: Record<string, number> = {};
	if (!isRecord(value)) return normalized;
	for (const provider in value) {
		const limit = value[provider];
		if (isPositiveLimit(limit)) normalized[provider] = Math.max(1, Math.floor(limit));
	}
	return normalized;
}

/**
 * Per-provider request limits floored to whole numbers ≥ 1.
 *
 * @throws Error naming every provider whose limit is not a positive number.
 */
export function validateProviderMaxInFlightRequests(value: unknown): Record<string, number> {
	if (isRecord(value)) {
		const invalidProviders: string[] = [];
		for (const provider in value) if (!isPositiveLimit(value[provider])) invalidProviders.push(provider);
		if (invalidProviders.length > 0) {
			throw new Error(`Provider request limits must be positive numbers: ${invalidProviders.join(", ")}`);
		}
	}
	return normalizeProviderMaxInFlightRequests(value);
}

export const cfgProvidersMaxInFlightRequests = register({
	id: "providers.maxInFlightRequests",
	type: "record",
	default: EMPTY_NUMBER_RECORD,
	validate: validateProviderMaxInFlightRequests,
	normalize: validateProviderMaxInFlightRequests,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Max In-Flight Requests",
		description: `Cap simultaneous model requests by provider ID across local ${PRODUCT_NAME} processes using this config directory. Providers not listed have no limit from this setting.`,
	},
});
effect(cfgProvidersMaxInFlightRequests, limits =>
	configureProviderMaxInFlightRequests(normalizeProviderMaxInFlightRequests(limits)),
);

export const cfgImagesDescribeForTextModels = register({
	id: "images.describeForTextModels",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Vision",
		label: "Describe Images for Text Models",
		description:
			"When an image is attached to a model without vision support, save it under local:// and inject a description from a vision-capable model instead of dropping it",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Model
// ────────────────────────────────────────────────────────────────────────

// Reasoning and prompts
export const cfgDefaultThinkingLevel = register({
	id: "defaultThinkingLevel",
	type: "enum",
	values: [...THINKING_EFFORTS, AUTO_THINKING],
	default: "high",
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Thinking Level",
		description: "Reasoning depth for thinking-capable models",
		options: [getConfiguredThinkingLevelMetadata(AUTO_THINKING), ...THINKING_EFFORTS.map(getThinkingLevelMetadata)],
	},
});

export const cfgHideThinkingBlock = register({
	id: "hideThinkingBlock",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Hide Thinking Blocks",
		description: "Hide thinking blocks in assistant responses",
	},
});

export const cfgExpandThinkingBlocks = register({
	id: "expandThinkingBlocks",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Expand Thinking Blocks",
		description: "Keep finished thinking blocks expanded instead of collapsing them when the turn ends",
		condition: "nativeRendering",
	},
});

export const cfgProseOnlyThinking = register({
	id: "proseOnlyThinking",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Prose Only Thinking",
		description: "Omit code blocks from thinking summaries and replace them with an ellipsis",
	},
});

export const cfgOmitThinking = register({
	id: "omitThinking",
	roleScoped: true,
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Omit Thinking summaries",
		description: "Instruct upstream providers to completely omit thinking summaries from responses (where supported)",
	},
});

export const cfgExternalThinking = register({
	id: "externalThinking",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "External Thinking",
		description:
			"On supported GPT, Claude and Gemini models, replace built-in reasoning with a scratchpad tool whose notes are not shown in chat. Providers have flagged this request shape as abuse, potentially leading to account-level enforcement.",
		warning: "At your own risk: providers have flagged this request shape as abuse, up to account-level enforcement",
	},
});

export const cfgModelLoopGuardEnabled = register({
	id: "model.loopGuard.enabled",
	type: "boolean",
	default: true,
	// Kill switch shared with pi-ai's stream-level guard (`utils/thinking-loop.ts`); only `1` disables.
	env: { name: "PI_NO_THINKING_LOOP_GUARD", parse: raw => (raw === "1" ? false : undefined) },
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard",
		description:
			"Watch for a model repeating itself while it is generating a reply. Use Scan Prose to include the visible answer as well as its reasoning.",
	},
});

export const cfgModelLoopGuardCheckAssistantContent = register({
	id: "model.loopGuard.checkAssistantContent",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard Scan Prose",
		description: "Also watch the visible answer for repetition when Loop Guard is on.",
	},
});

export const cfgModelLoopGuardToolCallReminder = register({
	id: "model.loopGuard.toolCallReminder",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard Tool-Call Reminder",
		description:
			"If a Gemini reasoning stream emits many consecutive planning headers without a tool call, interrupt it and remind the model to call a tool. Requires Loop Guard.",
	},
});

export const cfgModelToolCallLoopGuardEnabled = register({
	id: "model.toolCallLoopGuard.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Guard",
		description:
			"When the model repeats an identical tool call across turns, remind it to try a different approach. This also applies independently to advisor tool loops.",
	},
});

export const cfgModelToolCallLoopGuardThreshold = register({
	id: "model.toolCallLoopGuard.threshold",
	type: "number",
	default: 5,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Threshold",
		description:
			"Choose how many consecutive identical calls trigger the reminder. A lower number catches stuck calls sooner but can interrupt normal polling. The same threshold applies independently to advisor loops.",
	},
});

export const cfgModelToolCallLoopGuardExemptTools = register({
	id: "model.toolCallLoopGuard.exemptTools",
	type: "array",
	default: DEFAULT_TOOL_CALL_LOOP_EXEMPT_TOOLS,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Exempt Tools",
		description:
			"List tool names or xd:// device names used in write dispatches that can repeat without triggering the reminder. Use this for intentional polling; the same exemptions apply independently to advisor loops.",
	},
});

export const cfgInlineToolDescriptors = register({
	id: "inlineToolDescriptors",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Inline Tool Descriptors",
		description:
			"Put tool descriptions in the system prompt instead of tool schemas. Auto uses this layout for Gemini and keeps descriptions in schemas for other models.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Inline descriptors for Gemini models; keep them in tool schemas otherwise",
			},
			{ value: "on", label: "On", description: "Always inline descriptors in the system prompt" },
			{ value: "off", label: "Off", description: "Keep descriptors in provider tool schemas only" },
		],
	},
});

export const cfgIncludeModelInPrompt = register({
	id: "includeModelInPrompt",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Include Model in Prompt",
		description: "Surface the active model identifier in the system prompt so the agent knows which model it is",
	},
});

/** Template paths must not depend on the session cwd: absolute, or under the user's home via `~`. */
function isUserTemplatePath(templatePath: unknown): templatePath is string {
	if (typeof templatePath !== "string") return false;
	return templatePath.startsWith("~/") || templatePath.startsWith("~\\") || path.isAbsolute(templatePath);
}

/**
 * `systemPromptTemplates` entries, unchanged.
 *
 * @throws Error naming every blank model pattern (use SYSTEM.md / APPEND_SYSTEM.md for all models)
 * and every pattern whose template path is not absolute or `~/`-relative.
 */
export function validateSystemPromptTemplates(value: unknown): Record<string, string> {
	if (!isRecord(value)) return EMPTY_STRING_RECORD;
	const blankPatterns: string[] = [];
	const invalidPaths: string[] = [];
	for (const pattern in value) {
		if (!pattern.trim()) blankPatterns.push(JSON.stringify(pattern));
		else if (!isUserTemplatePath(value[pattern])) invalidPaths.push(pattern);
	}
	const problems: string[] = [];
	if (blankPatterns.length > 0) {
		problems.push(
			`model patterns must not be blank (use SYSTEM.md or APPEND_SYSTEM.md for every model): ${blankPatterns.join(", ")}`,
		);
	}
	if (invalidPaths.length > 0) {
		problems.push(`template paths must be absolute or start with ~/: ${invalidPaths.join(", ")}`);
	}
	if (problems.length > 0) throw new Error(`systemPromptTemplates ${problems.join("; ")}`);
	return value as Record<string, string>;
}

/**
 * Per-model system prompt: model-selector substring (case-insensitive) → Handlebars template path. Config-file only.
 * Templates should be copies of the bundled `src/prompts/system/system-prompt.md`; see docs/system-prompt-customization.md.
 */
export const cfgSystemPromptTemplates = register({
	id: "systemPromptTemplates",
	type: "record",
	default: EMPTY_STRING_RECORD,
	validate: validateSystemPromptTemplates,
	normalize: validateSystemPromptTemplates,
});

/** {@link cfgSystemPromptTemplates} compiled for `matchModelPattern`. */
export const systemPromptTemplatePatterns = cfgSystemPromptTemplates.map(templates =>
	compileModelPatterns(templates, (templatePath: string) => templatePath),
);

export const cfgIncludeWorkspaceTree = register({
	id: "includeWorkspaceTree",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Include Workspace Tree",
		description:
			"Render the workspace directory tree in the system prompt. WARNING: This can bust prompt caching across sessions when files are modified.",
	},
});

/** Whether the system prompt carries a critical rule making `edit` mandatory for file edits; off omits edit guidance. */
export const cfgEncourageEdits = register({
	id: "encourageEdits",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Encourage Edits",
		description: "Require the edit tool for file edits and forbid sed/perl/python edits",
	},
});

export const cfgSkillful = register({
	id: "skillful",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "List Skills in Prompt",
		description:
			"List available skills in the system prompt; disable to save context and toggle per-session with /skillful",
	},
});

/** Personality preset. */
export type Personality = (typeof BUILTIN_PERSONALITIES)[number];

/** Named personality definitions merge across global, project and session settings. */
export const cfgCustomPersonalities = register({
	id: "customPersonalities",
	type: "record",
	default: {} as Record<string, string>,
	validate(value) {
		if (value === undefined) return;
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error("Personalities must be a record");
		for (const [name, prompt] of Object.entries(value)) {
			if (typeof prompt !== "string") throw new Error(`Personality prompt must be text: ${name}`);
			const error = validatePersonalityDefinition({ name, prompt });
			if (error) throw new Error(`${error}: ${name}`);
		}
	},
});

export const cfgPersonality = register({
	id: "personality",
	type: "string",
	default: "default",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Personality",
		description: "Communication style rendered into the system prompt's personality block",
		options: [
			{
				value: "default",
				label: "Default",
				description: "Terse, evidence-first engineer; dense, action-oriented replies",
			},
			{
				value: "friendly",
				label: "Friendly",
				description: "Warm, encouraging collaborator focused on momentum and morale",
			},
			{
				value: "pragmatic",
				label: "Pragmatic",
				description: "Direct, efficient engineer focused on clarity and rigor",
			},
			{ value: "none", label: "None", description: "Omit the personality block entirely" },
		],
	},
});

// Sampling
export const cfgTemperature = register({
	id: "temperature",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Temperature",
		description:
			"Lower values favor more predictable wording; higher values allow more variety. -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0", label: "0", description: "Deterministic" },
			{ value: "0.2", label: "0.2", description: "Focused" },
			{ value: "0.5", label: "0.5", description: "Balanced" },
			{ value: "0.7", label: "0.7", description: "Creative" },
			{ value: "1", label: "1", description: "Maximum variety" },
		],
	},
});

export const cfgTopP = register({
	id: "topP",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Top P",
		description:
			"Keep the most likely next tokens until their combined probability reaches this fraction from 0 to 1. Lower values narrow the choices; -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.1", label: "0.1", description: "Very focused" },
			{ value: "0.3", label: "0.3", description: "Focused" },
			{ value: "0.5", label: "0.5", description: "Balanced" },
			{ value: "0.9", label: "0.9", description: "Broad" },
			{ value: "1", label: "1", description: "No nucleus filtering" },
		],
	},
});

export const cfgTopK = register({
	id: "topK",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Top K",
		description:
			"Limit each next choice to the K most likely tokens (pieces of words). Smaller values allow less variety; -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "1", label: "1", description: "Greedy top token" },
			{ value: "20", label: "20", description: "Focused" },
			{ value: "40", label: "40", description: "Balanced" },
			{ value: "100", label: "100", description: "Broad" },
		],
	},
});

export const cfgMinP = register({
	id: "minP",
	type: "number",
	roleScoped: true,
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Min P",
		description:
			"Filter out unlikely next tokens using a threshold from 0 to 1. Higher values narrow the choices; -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.01", label: "0.01", description: "Very permissive" },
			{ value: "0.05", label: "0.05", description: "Balanced" },
			{ value: "0.1", label: "0.1", description: "Strict" },
		],
	},
});

export const cfgPresencePenalty = register({
	id: "presencePenalty",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Presence Penalty",
		description:
			"Discourage tokens the model has already used. Higher values encourage different wording; 0 adds no penalty and -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0", label: "0", description: "No penalty" },
			{ value: "0.5", label: "0.5", description: "Mild novelty" },
			{ value: "1", label: "1", description: "Encourage novelty" },
			{ value: "2", label: "2", description: "Strong novelty" },
		],
	},
});

export const cfgRepetitionPenalty = register({
	id: "repetitionPenalty",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Repetition Penalty",
		description:
			"Above 1 discourages repetition; below 1 allows more of it. At 1 there is no penalty; -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.8", label: "0.8", description: "Allow repetition" },
			{ value: "1", label: "1", description: "No penalty" },
			{ value: "1.1", label: "1.1", description: "Mild penalty" },
			{ value: "1.2", label: "1.2", description: "Balanced" },
			{ value: "1.5", label: "1.5", description: "Strong penalty" },
		],
	},
});

const providerDefaultWhenNegative = (value: number): number | undefined => (value >= 0 ? value : undefined);

/** Agent sampling options; a negative sampling setting means "provider default" (`undefined`). */
export const cfgSampling = combine(
	{
		temperature: cfgTemperature,
		topP: cfgTopP,
		topK: cfgTopK,
		minP: cfgMinP,
		presencePenalty: cfgPresencePenalty,
		repetitionPenalty: cfgRepetitionPenalty,
		hideThinkingSummary: cfgOmitThinking,
	},
	values => ({
		temperature: providerDefaultWhenNegative(values.temperature),
		topP: providerDefaultWhenNegative(values.topP),
		topK: providerDefaultWhenNegative(values.topK),
		minP: providerDefaultWhenNegative(values.minP),
		presencePenalty: providerDefaultWhenNegative(values.presencePenalty),
		repetitionPenalty: providerDefaultWhenNegative(values.repetitionPenalty),
		hideThinkingSummary: values.hideThinkingSummary,
	}),
);

export const cfgTextVerbosity = register({
	id: "textVerbosity",
	roleScoped: true,
	type: "enum",
	values: ["low", "medium", "high"] as const,
	default: "low",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Text Verbosity",
		description: "OpenAI Responses and Codex response verbosity (low, medium, or high)",
		options: [
			{ value: "low", label: "Low", description: "Prefer concise responses (default)" },
			{ value: "medium", label: "Medium", description: "Balance brevity and detail" },
			{ value: "high", label: "High", description: "Prefer detailed responses" },
		],
	},
});

export const cfgTierOpenai = register({
	id: "tier.openai",
	roleScoped: true,
	type: "enum",
	values: SERVICE_TIER_OPENAI_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — OpenAI",
		description:
			"Request a processing tier for supported OpenAI or OpenAI-Codex models, including eligible OpenRouter routes. None omits service_tier. Premium priority can cost more for lower latency.",
		options: SERVICE_TIER_OPENAI_OPTIONS,
	},
});

export const cfgTierAnthropic = register({
	id: "tier.anthropic",
	roleScoped: true,
	type: "enum",
	values: SERVICE_TIER_ANTHROPIC_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Anthropic",
		description:
			'On supported direct Claude models, priority requests fast mode (speed: "fast"). It does not enable fast mode for Claude on Bedrock, Vertex or OpenRouter.',
		options: SERVICE_TIER_ANTHROPIC_OPTIONS,
	},
});

export const cfgTierGoogle = register({
	id: "tier.google",
	roleScoped: true,
	type: "enum",
	values: SERVICE_TIER_GOOGLE_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Google",
		description:
			"Request a processing tier for supported Gemini models on Google AI Studio or Vertex, including eligible OpenRouter routes. None omits serviceTier.",
		options: SERVICE_TIER_GOOGLE_OPTIONS,
	},
});

export const cfgTierSubagent = register({
	id: "tier.subagent",
	type: "enum",
	values: SERVICE_TIER_INHERIT_SETTING_VALUES,
	default: "inherit",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Subagent",
		description:
			"Choose a processing tier for task and eval workers. Inherit follows the main agent’s current tier for each provider family, including /fast.",
		options: SERVICE_TIER_INHERIT_OPTIONS,
	},
});

export const cfgTierAdvisor = register({
	id: "tier.advisor",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: SERVICE_TIER_INHERIT_SETTING_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Advisor",
		description:
			"Choose the advisor’s processing tier. Inherit follows the main agent’s current tier for that provider family; None requests standard processing.",
		options: SERVICE_TIER_INHERIT_OPTIONS,
		condition: "advisorEnabled",
	},
});

// Retries
export const cfgRetryEnabled = register({ id: "retry.enabled", type: "boolean", default: true });

export const cfgRetryMaxRetries = register({
	id: "retry.maxRetries",
	type: "number",
	default: 10,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Attempts",
		description: "Maximum retry attempts on API errors",
		options: [
			{ value: "1", label: "1 retry" },
			{ value: "2", label: "2 retries" },
			{ value: "3", label: "3 retries" },
			{ value: "5", label: "5 retries" },
			{ value: "10", label: "10 retries" },
		],
	},
});

export const cfgRetryBaseDelayMs = register({ id: "retry.baseDelayMs", type: "number", default: 500 });

export const cfgRetryMaxDelayMs = register({
	id: "retry.maxDelayMs",
	type: "number",
	default: 5 * 60 * 1000,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Max Retry Delay",
		description:
			"Maximum wait between retries, in milliseconds. If the provider asks for longer and no credential or model fallback succeeds, fail instead of waiting. 0 removes the ceiling.",
	},
});

export const cfgRetryWaitForUsageReset = register({
	id: "retry.waitForUsageReset",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Wait For Usage Reset",
		get description() {
			return `Wait for the provider’s stated quota reset instead of failing at retry.maxDelayMs. You can cancel with ${formatKeyHint("escape")}. The wait also holds subagents; leave off for unattended runs.`;
		},
	},
});

export const cfgRetryModelFallback = register({
	id: "retry.modelFallback",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Model Fallback",
		description:
			"Allow retry recovery to switch to models in retry.fallbackChains after provider errors. Independent of Auto-Promote Context",
	},
});

export const cfgRetryFallbackOn = register({
	id: "retry.fallbackOn",
	type: "enum",
	values: ["any", "usage-limit", "except-usage-limit"] as const,
	default: "any",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Fallback Trigger",
		description: "Which failed requests may switch to a configured fallback model",
		options: [
			{ value: "any", label: "Any error", description: "Every provider error may switch models" },
			{
				value: "usage-limit",
				label: "Usage limits only",
				description: "Switch only on a usage limit; retry other errors on the same model, then surface them",
			},
			{
				value: "except-usage-limit",
				label: "All but usage limits",
				description: "Wait out or surface a usage limit; switch on other errors",
			},
		],
	},
});

export const cfgRetryRateLimitWalksChain = register({
	id: "retry.rateLimitWalksChain",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Rate Limit Walks Chain",
		description:
			"On a rate limit, allow an earlier switch through retry.fallbackChains even when the failing model signed the turn’s reasoning. Off retries that model until retry.maxRetries is exhausted before reaching the chain.",
	},
});

export const cfgRetryUsageAwareFallback = register({
	id: "retry.usageAwareFallback",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Usage-Aware Fallback",
		description:
			"Use reliable coding-plan quota reports to prefer another account for the same provider, then a configured fallback model, before a hard usage limit. Ordinary configured API keys are excluded.",
	},
});

export const cfgRetryUsageReservePct = register({
	id: "retry.usageReservePct",
	type: "number",
	default: DEFAULT_USAGE_RESERVE_PCT,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Reserve Margin",
		description:
			"Treat a coding-plan model as near its limit below this remaining percentage. Unknown or unmapped usage keeps the primary model.",
		condition: "usageAwareFallbackEnabled",
		options: [
			{ value: "5", label: "5%", description: "Act only when nearly exhausted" },
			{ value: "10", label: "10%", description: "Balanced safety margin" },
			{ value: "15", label: "15%", description: "Conservative" },
			{ value: "20", label: "20%", description: "Early protection" },
			{ value: "25", label: "25%", description: "Very conservative" },
		],
	},
});

export const cfgRetryUsageReservePolicy = register({
	id: "retry.usageReservePolicy",
	type: "enum",
	values: ["confirm", "auto", "fail-closed"] as const,
	default: "confirm",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Reserve Policy",
		description: "What to do when every same-provider coding-plan account is inside the reserve margin.",
		condition: "usageAwareFallbackEnabled",
		options: [
			{
				value: "confirm",
				label: "Confirm interactively",
				description: "Keep interactive sessions on the primary until confirmed; background agents auto-fallback",
			},
			{
				value: "auto",
				label: "Auto-fallback",
				description: "Always select the next eligible configured fallback",
			},
			{
				value: "fail-closed",
				label: "Fail closed",
				description: "Do not spend reserve quota or select a fallback",
			},
		],
	},
});

export const cfgRetryFallbackChains = register({
	id: "retry.fallbackChains",
	type: "record",
	default: EMPTY_STRING_ARRAYS_RECORD,
	validate(raw) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		for (const [key, entries] of Object.entries(raw)) {
			if (isRegexSelectorPattern(key)) compileSelectorRegex(key);
			if (!Array.isArray(entries)) continue;
			for (const entry of entries) {
				if (typeof entry === "string" && isRegexSelectorPattern(entry)) compileSelectorRegex(entry);
			}
		}
	},
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Fallback Chains",
		description:
			"Configure which models to try, in order, when a request can switch to a fallback. Rules can match a role, a provider/model selector, a provider wildcard or a regex selector.",
	},
});

export const cfgRetryFallbackRevertPolicy = register({
	id: "retry.fallbackRevertPolicy",
	type: "enum",
	values: ["cooldown-expiry", "never"] as const,
	default: "cooldown-expiry",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Fallback Revert Policy",
		description: "When to return to the primary model after a fallback",
		options: [
			{
				value: "cooldown-expiry",
				label: "Cooldown expiry",
				description: "Return to the primary model after its suppression window ends",
			},
			{ value: "never", label: "Never", description: "Stay on the fallback model until manually changed" },
		],
	},
});

/** Retry/backoff and usage-aware fallback policy (`retry.*` except fallback chains/revert policy). */
export const cfgRetry = combine({
	enabled: cfgRetryEnabled,
	maxRetries: cfgRetryMaxRetries,
	baseDelayMs: cfgRetryBaseDelayMs,
	maxDelayMs: cfgRetryMaxDelayMs,
	waitForUsageReset: cfgRetryWaitForUsageReset,
	modelFallback: cfgRetryModelFallback,
	fallbackOn: cfgRetryFallbackOn,
	rateLimitWalksChain: cfgRetryRateLimitWalksChain,
	usageAwareFallback: cfgRetryUsageAwareFallback,
	usageReservePct: cfgRetryUsageReservePct,
	usageReservePolicy: cfgRetryUsageReservePolicy,
});

/** Retry/backoff policy ({@link cfgRetry}). */
export type RetrySettings = SettingValueOf<typeof cfgRetry>;

export const cfgProvidersAnthropicServerSideFallback = register({
	id: "providers.anthropic.serverSideFallback",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Anthropic Server-Side Fallback (Fable 5)",
		description:
			"Let Anthropic retry Claude Fable 5 or Mythos 5 requests blocked by its safety classifier on Claude Opus 5 server-side. Leave off if you do not want that substitution.",
	},
});

/**
 * Anthropic subscription slow mode (`off` | `auto`). Deliberately has no
 * `/settings` UI: `/slow on|off` on an Anthropic model is the only switch.
 * `auto` switches to low priority automatically when a Claude subscription
 * hits its 5-hour limit and Anthropic offers it. Wrap-up allowance tracking
 * runs either way; this only gates the low-priority lane.
 */
export const cfgProvidersAnthropicSlowMode = register({
	id: "providers.anthropic.slowMode",
	type: "enum",
	values: ["off", "auto"] as const,
	default: "off" as const,
});

// Provider selection
export const cfgProvidersOllamaCloudMaxConcurrency = register({
	id: "providers.ollama-cloud.maxConcurrency",
	type: "number",
	default: 3,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Ollama Cloud Max Concurrency",
		description:
			"Limit simultaneous Ollama Cloud model requests in this NeoPi process. Lower it to spread out bursts; requests may wait longer. Set 0 to remove this limit.",
	},
});

export const cfgProvidersWebSearchTimeoutSeconds = register({
	id: "providers.webSearchTimeoutSeconds",
	type: "number",
	default: DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Web Search Timeout",
		description: `Hard timeout for each provider's search transport before web_search advances to the next fallback, in seconds (maximum ${MAX_WEB_SEARCH_TIMEOUT_SECONDS})`,
		options: [
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "180", label: "3 minutes" },
			{ value: "300", label: "5 minutes" },
		],
	},
});

export const cfgProvidersAntigravityEndpoint = register({
	id: "providers.antigravityEndpoint",
	type: "enum",
	values: ["auto", "production", "sandbox"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Antigravity Endpoint Mode",
		description: "Endpoint routing strategy for google-antigravity providers (chat, search, image, discovery)",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Try production endpoint, fail over to sandbox on 5xx/429",
			},
			{
				value: "production",
				label: "Production Only",
				description: "Force production endpoint only",
			},
			{
				value: "sandbox",
				label: "Sandbox Only",
				description: "Force sandbox endpoint only",
			},
		],
	},
});

export const cfgProvidersFireworksTier = register({
	id: "providers.fireworksTier",
	type: "enum",
	values: ["standard", "priority"] as const,
	default: "standard",
	ui: {
		tab: "providers",
		group: "Fireworks",
		label: "Fireworks Tier",
		description:
			"Choose standard or paid priority serving for Fireworks. Priority can improve reliability at busy times and costs more per token; Fast (`-fast`) models use their own route and ignore this setting.",
		options: [
			{ value: "standard", label: "Standard", description: "Default serving path (no service_tier)" },
			{
				value: "priority",
				label: "Priority",
				description: "Priority serving path: higher reliability, premium per-token pricing",
			},
		],
	},
});

export const cfgProvidersTinyModelDevice = register({
	id: "providers.tinyModelDevice",
	type: "enum",
	values: TINY_MODEL_DEVICE_SETTING_VALUES,
	default: TINY_MODEL_DEVICE_DEFAULT,
	env: {
		name: "PI_TINY_DEVICE",
		parse: raw => TINY_MODEL_DEVICE_SETTING_VALUES.find(value => value === raw.trim().toLowerCase()),
	},
	ui: {
		tab: "providers",
		group: "Tiny Model",
		label: "Tiny Model Device",
		description:
			"Choose the backend for local tiny models used for titles and memory. Default uses CPU-only ONNX; `mlx` downloads separate weights for Apple silicon. `PI_TINY_DEVICE` overrides this setting.",
		options: TINY_MODEL_DEVICE_SETTING_OPTIONS,
	},
});

export const cfgProvidersTinyModelDtype = register({
	id: "providers.tinyModelDtype",
	type: "enum",
	values: TINY_MODEL_DTYPE_SETTING_VALUES,
	default: TINY_MODEL_DTYPE_DEFAULT,
	env: {
		name: "PI_TINY_DTYPE",
		parse: raw => TINY_MODEL_DTYPE_SETTING_VALUES.find(value => value === raw.trim().toLowerCase()),
	},
	ui: {
		tab: "providers",
		group: "Tiny Model",
		label: "Tiny Model Precision",
		description:
			"Choose the precision of local ONNX tiny models. Lower precision can be faster; higher precision can preserve more detail. MLX ignores this setting. `PI_TINY_DTYPE` overrides it.",
		options: TINY_MODEL_DTYPE_SETTING_OPTIONS,
	},
});

export const cfgProvidersAutoThinkingMaxEffort = register({
	id: "providers.autoThinkingMaxEffort",
	type: "enum",
	values: ["xhigh", "max"] as const,
	default: "xhigh",
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Auto Thinking Ceiling",
		description:
			"Highest effort the auto classifier may choose. xhigh keeps it below max; an explicit ultrathink can still reach max. Allow max for exceptional tasks if you accept higher usage on supported models.",
		condition: "autoThinkingActive",
		options: [
			{ value: "xhigh", label: "xhigh", description: "Classifier stops at xhigh (default)" },
			{ value: "max", label: "max", description: "Classifier may resolve max where the model supports it" },
		],
	},
});

export const cfgFeaturesUnexpectedStopDetection = register({
	id: "features.unexpectedStopDetection",
	type: "enum",
	values: ["none", "mechanical", "smart"] as const,
	default: "mechanical",
	ui: {
		tab: "interaction",
		group: "Agent",
		label: "Unexpected Stops",
		description:
			"Recover when the agent stops without an answer. Smart also asks the judge whether a text reply promised work it never did; that check can use an extra model request.",
		options: [
			{ value: "none", label: "None", description: "Disabled" },
			{
				value: "mechanical",
				label: "Mechanical",
				description: "Retry stops with no visible assistant message; tool calls are excluded (default)",
			},
			{
				value: "smart",
				label: "Smart",
				description: "Mechanical + small-model classification of text-only stops",
			},
		],
	},
});

export const cfgProvidersKimiApiFormat = register({
	id: "providers.kimiApiFormat",
	type: "enum",
	values: ["auto", "openai", "anthropic"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Kimi API Format",
		description: "API format for Kimi Code provider (auto follows live model metadata)",
		options: [
			{ value: "auto", label: "Auto", description: "Use the model's server-declared protocol" },
			{ value: "openai", label: "OpenAI", description: "api.kimi.com" },
			{ value: "anthropic", label: "Anthropic", description: "api.moonshot.ai" },
		],
	},
});

export const cfgProvidersOpenaiWebsockets = register({
	id: "providers.openaiWebsockets",
	type: "enum",
	values: ["auto", "off", "on"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Codex WebSockets",
		description:
			"Choose whether OpenAI Codex models use WebSockets: use model defaults, disable them, or force them on. This is separate from standard OpenAI Responses models.",
		options: [
			{ value: "auto", label: "Auto", description: "Use Codex model defaults" },
			{ value: "off", label: "Off", description: "Disable WebSockets for OpenAI Codex models" },
			{ value: "on", label: "On", description: "Force websockets for OpenAI Codex models" },
		],
	},
});

export const cfgProvidersOpenaiResponsesWebsockets = register({
	id: "providers.openaiResponsesWebsockets",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Responses WebSockets",
		description:
			"Allow catalog-supported standard Responses models to use WebSockets. A model or request that disables WebSockets still takes precedence.",
	},
});

export const cfgProvidersOpenaiLiveSteering = register({
	id: "providers.openaiLiveSteering",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Live Steering",
		description:
			"Deliver messages typed while a GPT-6 response streams into that response over the Codex WebSocket, instead of waiting for the next tool boundary",
	},
});

export const cfgProvidersMuseCodeStoreResponses = register({
	id: "providers.muse-code.storeResponses",
	type: "boolean",
	default: false,
	env: "PI_MUSE_STORE_RESPONSES",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Muse Code Stored Responses",
		description:
			"Store Muse Code results on Meta's servers so a turn whose connection drops is recovered instead of re-run. Stored runs keep prompts and outputs on Meta's side.",
	},
});
// Process-wide too, so side requests that call `completeSimple`/`streamSimple`
// directly (titles, commit messages, memories) follow the setting.
effect(cfgProvidersMuseCodeStoreResponses, enabled => configureProviderStoreResponses({ "muse-code": enabled }));

export const cfgProvidersOpenaiCodexDaybreak = register({
	id: "providers.openai-codex.daybreak",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Codex Daybreak Blue",
		description:
			"Automatically request Daybreak Blue for eligible ChatGPT accounts. OpenAI may use content from Daybreak Blue sessions to improve its models. Turning this off does not exclude dedicated `gpt-daybreak-blue-*` models, which may still run as Daybreak sessions.",
	},
});
// Sessions pass their own value per request; this process-wide default covers
// callers without a session stream function (titles, commit messages, memories).
effect(cfgProvidersOpenaiCodexDaybreak, enabled => configureCodexAccessPrograms(enabled));

export const cfgProvidersCacheRetention = register({
	id: "providers.cacheRetention",
	type: "enum",
	values: ["auto", "short", "long", "none"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Prompt Cache Retention",
		description:
			"Choose prompt-cache retention for compatible providers. Longer retention can reduce repeated work but may cost more to write. Auto uses provider defaults; `PI_CACHE_RETENTION` still applies. Off disables prompt caching and cache-affinity routing.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description:
					"Provider default — Anthropic OAuth subscriber sessions default to 1h, API keys use 5m; PI_CACHE_RETENTION still applies",
			},
			{
				value: "short",
				label: "Short (5m)",
				description: "Cheapest cache writes; pair with cache warming to keep short entries alive while idle",
			},
			{
				value: "long",
				label: "Long (1h+)",
				description:
					"Longer TTL where supported (Anthropic/Bedrock 1h, OpenAI GPT-5.6+ Responses 12h); pricier writes, only warmed during active runs",
			},
			{ value: "none", label: "Off", description: "Disable prompt caching and cache-affinity routing" },
		],
	},
});

export const cfgProvidersCacheWarming = register({
	id: "providers.cacheWarming",
	type: "enum",
	values: ["off", "streaming", "idle"] as const,
	default: "idle",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Warming",
		description:
			"Make extra requests to refresh the last prompt-cache entry when expected savings justify the cost. Choose active runs only, also idle periods, or Off. Idle warming applies to five-minute entries; longer entries are warmed only during active runs.",
		options: [
			{ value: "off", label: "Off", description: "Disable cache warming" },
			{
				value: "streaming",
				label: "Streaming",
				description: "Protect expensive prefixes during long tool executions; stops when the agent settles",
			},
			{
				value: "idle",
				label: "Idle",
				description:
					"Also refresh 5-minute entries between runs while the expected savings stay above the cost floor",
			},
		],
	},
});

export const cfgProvidersCacheWarmingStrategy = register({
	id: "providers.cacheWarmingStrategy",
	type: "enum",
	values: ["auto", "keepalive", "compact"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Warming Strategy",
		description:
			"Choose how to handle a long tool call: Auto refreshes while worthwhile, then compacts an eligible large prompt or lets the cache expire; Keep Alive never compacts; Compact can compact at the first decision once the threshold is reached.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description:
					"Refresh while the refresh spend stays within the cheaper buy-out, then compact large prompts or let the entry expire",
			},
			{ value: "keepalive", label: "Keep Alive", description: "Never compact; refresh until it stops paying" },
			{
				value: "compact",
				label: "Compact",
				description: "Compact at the first decision once the prompt reaches the bridge-compaction threshold",
			},
		],
	},
});

export const cfgProvidersCacheWarmingCompactPercent = register({
	id: "providers.cacheWarmingCompactPercent",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Bridge Compaction Percent",
		description:
			"Minimum percentage of the model’s context window before a long wait may trigger bridge compaction. The lower of this and the token threshold applies.",
		options: [
			{ value: "40", label: "40%" },
			{ value: "50", label: "50%" },
			{ value: "60", label: "60%" },
			{ value: "70", label: "70%" },
			{ value: "80", label: "80%" },
		],
	},
});

export const cfgProvidersCacheWarmingCompactTokens = register({
	id: "providers.cacheWarmingCompactTokens",
	type: "number",
	default: 150_000,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Bridge Compaction Tokens",
		description:
			"Minimum prompt size in tokens before a long wait may trigger bridge compaction. The lower of this and the percentage threshold applies.",
		options: [
			{ value: "50000", label: "50K tokens" },
			{ value: "100000", label: "100K tokens" },
			{ value: "150000", label: "150K tokens" },
			{ value: "200000", label: "200K tokens" },
			{ value: "300000", label: "300K tokens" },
		],
	},
});

export const cfgProvidersStreamFirstEventTimeoutSeconds = register({
	id: "providers.streamFirstEventTimeoutSeconds",
	type: "number",
	default: -1,
	ui: {
		tab: "providers",
		group: "Timeouts",
		label: "Stream First Event Timeout",
		description:
			"Seconds to wait for the first model stream event; -1 uses provider/env defaults, 0 disables the watchdog",
		options: [
			{ value: "-1", label: "Auto", description: "Use provider defaults and PI_* timeout env vars" },
			{ value: "0", label: "Off", description: "Disable first-event timeout" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
		],
	},
});

export const cfgProvidersStreamIdleTimeoutSeconds = register({
	id: "providers.streamIdleTimeoutSeconds",
	type: "number",
	default: -1,
	ui: {
		tab: "providers",
		group: "Timeouts",
		label: "Stream Idle Timeout",
		description:
			"Seconds a model stream may stay silent between events; -1 uses provider/env defaults, 0 disables the watchdog",
		options: [
			{ value: "-1", label: "Auto", description: "Use provider defaults and PI_* timeout env vars" },
			{ value: "0", label: "Off", description: "Disable idle timeout" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
		],
	},
});

export const cfgProvidersOpenrouterVariant = register({
	id: "providers.openrouterVariant",
	type: "enum",
	values: ["default", "nitro", "floor", "online", "exacto"] as const,
	default: "default",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenRouter Routing",
		description:
			"Default routing-variant suffix appended to OpenRouter model IDs (overridden when the selector already names a variant)",
		options: [
			{ value: "default", label: "Default", description: "No suffix; use OpenRouter's default routing" },
			{ value: "nitro", label: ":nitro", description: "Prioritize throughput / lowest latency" },
			{ value: "floor", label: ":floor", description: "Prioritize cheapest available provider" },
			{ value: "online", label: ":online", description: "Enable OpenRouter's web-search plugin" },
			{
				value: "exacto",
				label: ":exacto",
				description: "Cherry-picked high-quality providers (only defined for select models)",
			},
		],
	},
});

export const cfgProvidersFetch = register({
	id: "providers.fetch",
	type: "enum",
	values: ["auto", "native", "trafilatura", "lynx", "parallel", "firecrawl", "jina"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Fetch Provider",
		description: "Reader backend priority for the fetch/read URL tool",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Priority: native > trafilatura > lynx > parallel > firecrawl > jina",
			},
			{ value: "native", label: "Native", description: "In-process HTML→Markdown converter (always available)" },
			{ value: "trafilatura", label: "Trafilatura", description: "Auto-installs via uv/pip" },
			{ value: "lynx", label: "Lynx", description: "Requires lynx system package" },
			{ value: "parallel", label: "Parallel", description: "Requires PARALLEL_API_KEY" },
			{ value: "firecrawl", label: "Firecrawl", description: "Requires FIRECRAWL_API_KEY" },
			{ value: "jina", label: "Jina", description: "Uses r.jina.ai reader (JINA_API_KEY optional)" },
		],
	},
});

/**
 * Whether `web_search` and the URL reader may use third-party services the user
 * holds no credential for. Off, they stick to configured services; a per-request
 * `omp q --model` selector still runs.
 */
export const cfgProvidersWebKeyless = register({
	id: "providers.webKeyless",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Keyless Web Services",
		description:
			"Allow search and URL reads to use third-party services without your own credentials. Off uses configured services only; an explicit `omp q --model` selector still runs.",
	},
});

/** A saved-reset window with its own auto-redeem consent. */
export type ResetWindow = "5h" | "weekly" | "fable";

function resetWindowSetting<const Id extends string>(id: Id, label: string, description: string) {
	return register({
		id,
		globalOnly: true,
		type: "enum",
		values: ["unset", "yes", "no"] as const,
		default: "unset" as const,
		ui: {
			tab: "providers",
			group: "Services",
			label,
			description: `${description} Global settings only. Unset asks before spending; Yes spends eligible credits without asking; No never spends.`,
			options: [
				{ value: "unset", label: "Unset", description: "Ask before spending; never spend without a prompt." },
				{ value: "yes", label: "Yes", description: "Spend eligible saved resets without asking." },
				{ value: "no", label: "No", description: "Never spend saved resets for this window." },
			],
		},
	});
}

// Codex saved rate-limit resets (auto-redeem)
export const cfgCodexResetsAutoRedeem5h = resetWindowSetting(
	"codexResets.autoRedeem5h",
	"Codex Auto-Redeem Saved Resets (5h)",
	"Allow spending saved Codex resets on five-hour-only blocks and expiring credits whose fullest chat window is five hours.",
);

export const cfgCodexResetsAutoRedeemWeekly = resetWindowSetting(
	"codexResets.autoRedeemWeekly",
	"Codex Auto-Redeem Saved Resets (Weekly)",
	"Allow spending saved Codex resets on weekly blocks and expiring credits whose fullest chat window is weekly. A block known only from a short 429 wait needs both Codex windows enabled.",
);

export const cfgCodexResetsMinBlockedMinutes = register({
	id: "codexResets.minBlockedMinutes",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Auto-Redeem Min Block",
		description:
			"Only consider spending a saved Codex reset for a block if normal access is at least this many minutes away. Raise this to save credits instead of skipping shorter waits. The separate expiring-credit policy is unaffected.",
	},
});

export const cfgCodexResetsKeepCredits = register({
	id: "codexResets.keepCredits",
	type: "number",
	default: 0,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Auto-Redeem Reserve",
		description:
			"Keep this many saved Codex resets when spending to clear a block. Set 0 to let NeoPi use the last eligible credit. The separate expiring-credit policy can disregard this reserve.",
	},
});

export const cfgCodexResetsSalvageHorizonHours = register({
	id: "codexResets.salvageHorizonHours",
	type: "number",
	default: 12,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Reset Salvage Horizon",
		description:
			"Start considering an eligible Codex reset this many hours before it expires when either chat window is at least 25% used. Set 0 to skip early use; credits in their final five minutes may still be considered regardless of usage or reserve. Window consent still applies.",
	},
});

/** Codex saved-reset auto-redeem policy (`codexResets.*`). */
export const cfgCodexResets = combine({
	autoRedeem5h: cfgCodexResetsAutoRedeem5h,
	autoRedeemWeekly: cfgCodexResetsAutoRedeemWeekly,
	minBlockedMinutes: cfgCodexResetsMinBlockedMinutes,
	keepCredits: cfgCodexResetsKeepCredits,
	salvageHorizonHours: cfgCodexResetsSalvageHorizonHours,
});

/** Whether automatic reset redemption asks first, spends, or remains disabled. */
export type ResetAutoRedeemMode = SettingValueOf<typeof cfgCodexResetsAutoRedeem5h>;

// Claude Cedar/Juniper/Fable rate-limit resets (independent auto-redeem consent)
export const cfgClaudeResetsAutoRedeem5h = resetWindowSetting(
	"claudeResets.autoRedeem5h",
	"Claude Auto-Redeem Saved Resets (5h)",
	"Allow spending Claude Cedar or Juniper resets on five-hour-only blocks and expiring grants whose fullest covered limit is five hours.",
);

export const cfgClaudeResetsAutoRedeemWeekly = resetWindowSetting(
	"claudeResets.autoRedeemWeekly",
	"Claude Auto-Redeem Saved Resets (Weekly)",
	"Allow spending Claude Cedar resets on weekly or model-specific blocks and expiring grants whose fullest covered limit is weekly.",
);

export const cfgClaudeResetsAutoRedeemFable = resetWindowSetting(
	"claudeResets.autoRedeemFable",
	"Claude Auto-Redeem Fable Resets",
	"Allow spending Claude Fable launch resets, which restore Fable weekly usage and the five-hour window. Only this setting controls these resets.",
);

export const cfgClaudeResetsMinBlockedMinutes = register({
	id: "claudeResets.minBlockedMinutes",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Auto-Redeem Min Block",
		description:
			"Consider spending a saved Claude reset for a block only if normal access is still at least this many minutes away. Raise this to save credits on shorter waits. A five-hour-only reset cannot clear a weekly or model-specific block.",
	},
});

export const cfgClaudeResetsKeepCredits = register({
	id: "claudeResets.keepCredits",
	type: "number",
	default: 0,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Auto-Redeem Reserve",
		description:
			"Keep at least this many saved Claude resets. Set 0 to let NeoPi use the last eligible credit. This reserve does not protect eligible credits in their final five minutes of expiry salvage; it still applies when clearing a block.",
	},
});

export const cfgClaudeResetsSalvageHorizonHours = register({
	id: "claudeResets.salvageHorizonHours",
	type: "number",
	default: 12,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Reset Salvage Horizon",
		description:
			"Start considering the server-selected eligible Cedar reset this many hours before expiry when its covered windows have meaningful usage. 0 skips early use. Eligible Cedar or Juniper credits may still be considered in their last five minutes regardless of usage or reserve; consent and provider limits still apply.",
	},
});

/** Claude reset auto-redeem policy (`claudeResets.*`), independent of {@link cfgCodexResets}. */
export const cfgClaudeResets = combine({
	autoRedeem5h: cfgClaudeResetsAutoRedeem5h,
	autoRedeemWeekly: cfgClaudeResetsAutoRedeemWeekly,
	autoRedeemFable: cfgClaudeResetsAutoRedeemFable,
	minBlockedMinutes: cfgClaudeResetsMinBlockedMinutes,
	keepCredits: cfgClaudeResetsKeepCredits,
	salvageHorizonHours: cfgClaudeResetsSalvageHorizonHours,
});

/** Each provider's saved-reset window settings: the only keys a consent answer is saved to. */
export const resetWindowSettings: Record<
	"openai-codex" | "anthropic",
	Partial<Record<ResetWindow, Setting<ResetAutoRedeemMode>>>
> = {
	"openai-codex": { "5h": cfgCodexResetsAutoRedeem5h, weekly: cfgCodexResetsAutoRedeemWeekly },
	anthropic: {
		"5h": cfgClaudeResetsAutoRedeem5h,
		weekly: cfgClaudeResetsAutoRedeemWeekly,
		fable: cfgClaudeResetsAutoRedeemFable,
	},
};

/** Each saved-reset window's consent; a window a provider lacks reads as `no`. */
export type ResetWindowModes = Partial<Record<ResetWindow, ResetAutoRedeemMode>>;

/** The current consent of every saved-reset window `provider` has. */
export function resetWindowModes(provider: "openai-codex" | "anthropic", scope: ScopeLike): ResetWindowModes {
	const modes: ResetWindowModes = {};
	for (const [window, setting] of Object.entries(resetWindowSettings[provider])) {
		modes[window as ResetWindow] = setting.get(scope);
	}
	return modes;
}

export const cfgProviderAppendOnlyContext = register({
	id: "provider.appendOnlyContext",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Append-Only Context",
		description:
			"Keep the start of repeated requests stable so compatible providers can reuse cached prompts. Auto enables this for known compatible providers.",
		options: [
			{ value: "auto", label: "Auto", description: "Enable for known prefix-cache providers (recommended)" },
			{ value: "on", label: "On", description: "Always enable append-only context" },
			{ value: "off", label: "Off", description: "Disable append-only context" },
		],
	},
});

export const cfgThinkingBudgetsMinimal = register({ id: "thinkingBudgets.minimal", type: "number", default: 1024 });

export const cfgThinkingBudgetsLow = register({ id: "thinkingBudgets.low", type: "number", default: 2048 });

export const cfgThinkingBudgetsMedium = register({ id: "thinkingBudgets.medium", type: "number", default: 8192 });

export const cfgThinkingBudgetsHigh = register({ id: "thinkingBudgets.high", type: "number", default: 16384 });

export const cfgThinkingBudgetsXhigh = register({ id: "thinkingBudgets.xhigh", type: "number", default: 32768 });

export const cfgThinkingBudgetsMax = register({ id: "thinkingBudgets.max", type: "number", default: 32768 });

/** Token budget per thinking level (`thinkingBudgets.*`) on transports that accept reasoning token budgets. */
export const cfgThinkingBudgets = combine({
	minimal: cfgThinkingBudgetsMinimal,
	low: cfgThinkingBudgetsLow,
	medium: cfgThinkingBudgetsMedium,
	high: cfgThinkingBudgetsHigh,
	xhigh: cfgThinkingBudgetsXhigh,
	max: cfgThinkingBudgetsMax,
});

/** Rejects a cost threshold that is not a positive USD amount. */
function validateCostThreshold(id: string): (raw: unknown) => void {
	return raw => {
		if (raw === undefined || raw === null || (typeof raw === "number" && Number.isFinite(raw) && raw > 0)) return;
		throw new Error(`Invalid ${id}: expected a positive USD amount, got ${Bun.inspect(raw)}.`);
	};
}

/** Session-tree spend (USD) at which omp warns once; `--warn-cost` overrides it for one run. */
export const cfgSessionWarnCost = register({
	id: "session.warnCost",
	type: "number",
	default: undefined,
	validate: validateCostThreshold("session.warnCost"),
});

/** Session-tree spend (USD) at which omp stops sending model requests; `--max-cost` overrides it for one run. */
export const cfgSessionMaxCost = register({
	id: "session.maxCost",
	type: "number",
	default: undefined,
	validate: validateCostThreshold("session.maxCost"),
});
