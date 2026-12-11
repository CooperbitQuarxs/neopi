/** Chronicler settings, in settings-panel order. */
import { register } from "../config/registry";
import { DEFAULT_RECALL_BRANCH_FLOORS } from "./recall-policy";

export * from "./capture-settings";
export * from "./backfill-settings";

function numberSetting(id: string, value: number, label: string, description: string, min = 1, max?: number) {
	return register({
		id,
		type: "number",
		default: value,
		validate(raw) {
			if (raw === undefined) return;
			if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || (max !== undefined && raw > max)) {
				throw new Error(`${id} must be a finite number >= ${min}${max === undefined ? "" : ` and <= ${max}`}`);
			}
		},
		ui: {
			tab: "chronicler",
			group: "Chronicler",
			label,
			description,
			options: [{ value: String(value), label: `${value} (default)` }],
			customInput: true,
		},
	});
}

export const cfgChroniclerEnabled = register({
	id: "chronicler.enabled",
	type: "boolean",
	allowAsk: true,
	default: false,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Chronicler capture",
		description:
			"Have the @chronicler model continuously save noteworthy parts of the session as attributed records. Ask requests consent for each session. This is independent of Memory Backend; both may be on.",
	},
});
export const cfgChroniclerNotices = register({
	id: "chronicler.notices",
	type: "boolean",
	default: true,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Tell the primary agent",
		description:
			"Tell the main agent when Chronicler capture changes state, such as when you pause or resume it. This does not control capture itself.",
	},
});
export const cfgChroniclerRecallEnabled = register({
	id: "chronicler.recall.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Chronicler recall tool",
		description:
			"Let top-level sessions use chronicle_recall to search the view built on demand by npi chronicle index. Nothing is injected at session start; subagents need an explicit tool grant.",
	},
});
export const cfgChroniclerIndexDir = register({
	id: "chronicler.index.dir",
	type: "string",
	default: undefined,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Index directory",
		description:
			"Where to write the derived Chronicle index. Empty uses the chronicle folder under the agent directory; this is not the original session record.",
	},
});
export const cfgChroniclerIndexTimezone = register({
	id: "chronicler.index.timezone",
	type: "string",
	default: undefined,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Index timezone",
		description:
			"IANA time zone used to group records by date, such as America/Montevideo. Empty uses the system time zone.",
	},
});
export const cfgChroniclerIndexSummaryTokens = numberSetting(
	"chronicler.index.summaryTokens",
	500,
	"Summary target tokens",
	"Target length of each index summary in tokens. More room allows more detail.",
	50,
);
export const cfgChroniclerIndexHopTokens = numberSetting(
	"chronicler.index.hopTokens",
	1000,
	"Traversal hop tokens",
	"Maximum routing or ranking tokens per traversal step through the time index.",
	200,
);
export const cfgChroniclerIndexTerminalAtoms = numberSetting(
	"chronicler.index.terminalAtoms",
	8,
	"Atoms per terminal bucket",
	"How many records a terminal time period may contain before the index divides it into smaller periods.",
);
export const cfgChroniclerIndexLeadTokens = numberSetting(
	"chronicler.index.leadTokens",
	120,
	"Atom lead tokens",
	"Token budget for each record’s leading description in terminal time periods.",
	20,
);
export const cfgChroniclerIndexShortNames = register({
	id: "chronicler.index.shortNames",
	type: "boolean",
	default: false,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Short index filenames",
		description:
			"Leave title slugs out of generated record filenames in the index. Useful on filesystems with restrictive names.",
	},
});
export const cfgChroniclerIndexConcurrency = numberSetting(
	"chronicler.index.concurrency",
	4,
	"Index summary concurrency",
	"How many model requests may run at the same time during explicit indexing. More parallel requests can use more resources.",
);
export const cfgChroniclerIndexTitleChars = numberSetting(
	"chronicler.index.titleChars",
	160,
	"Routing title characters",
	"Maximum title characters included in a record’s routing text.",
);
export const cfgChroniclerIndexSlugChars = numberSetting(
	"chronicler.index.slugChars",
	60,
	"Index filename slug characters",
	"Maximum title slug characters in a generated record filename in the index.",
);
export const cfgChroniclerIndexOverviewShare = numberSetting(
	"chronicler.index.overviewShare",
	0.3,
	"Summary overview share",
	"Share of the summary target reserved for describing the whole period rather than its children.",
	0,
	1,
);
export const cfgChroniclerIndexOverviewHopShare = numberSetting(
	"chronicler.index.overviewHopShare",
	1 / 3,
	"Overview hop share",
	"Largest share of one traversal step’s token budget available for the period overview.",
	0,
	1,
);
export const cfgChroniclerIndexOverviewMinTokens = numberSetting(
	"chronicler.index.overviewMinTokens",
	40,
	"Minimum overview tokens",
	"Minimum tokens to reserve for a period overview, subject to the traversal step’s ceiling.",
);
export const cfgChroniclerIndexSummaryWordsPerToken = numberSetting(
	"chronicler.index.summaryWordsPerToken",
	0.7,
	"Summary words per target token",
	"Words per token used to turn index length targets into word limits for the summarizing model.",
	0.01,
);
export const cfgChroniclerIndexSummaryMinWords = numberSetting(
	"chronicler.index.summaryMinWords",
	8,
	"Minimum summary words",
	"Smallest word limit requested for a period overview or child description.",
);
export const cfgChroniclerRecallBeam = numberSetting(
	"chronicler.recall.beam",
	2,
	"Recall beam width",
	"How many promising paths the search keeps per expansion, including the best. More paths can retain alternatives but require more searching.",
);
export const cfgChroniclerRecallResults = numberSetting(
	"chronicler.recall.results",
	5,
	"Recall result limit",
	"Default maximum number of original Chronicle records returned by one search.",
);
export const cfgChroniclerRecallRanker = register({
	id: "chronicler.recall.ranker",
	type: "enum",
	values: ["model", "lexical", "judge"] as const,
	default: "model",
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Recall ranker",
		description:
			"Rank matches with the chronicler-recall model, judge-role probabilities (including Jev), or lexical coverage. Unavailable ranking falls back to lexical.",
	},
});
export const cfgChroniclerRecallBranchFloor = register({
	id: "chronicler.recall.branchFloor",
	type: "record",
	default: DEFAULT_RECALL_BRANCH_FLOORS,
	validate(raw) {
		if (raw === undefined) return;
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
			throw new Error("chronicler.recall.branchFloor must map temporal levels to probabilities");
		}
		for (const [level, value] of Object.entries(raw)) {
			if (
				!Object.hasOwn(DEFAULT_RECALL_BRANCH_FLOORS, level) ||
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				value < 0 ||
				value > 1
			) {
				throw new Error(
					"chronicler.recall.branchFloor values must be probabilities from 0 to 1 for known temporal levels",
				);
			}
		}
	},
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Recall branch floors",
		description:
			'Minimum judge score by time level for exploring a branch. Enter a JSON object such as {"day": 0.3}, with probabilities from 0 to 1; unspecified levels inherit. Higher floors can prune relevant branches; defaults are uncalibrated.',
		warning:
			"Higher floors can prune relevant branches before their atoms are checked. The defaults are uncalibrated.",
	},
});
export const cfgChroniclerRecallNeighborhoodMinutes = numberSetting(
	"chronicler.recall.neighborhoodMinutes",
	90,
	"Recall neighborhood minutes",
	"Minutes around an anchor or confident match to consider for adjacent events and neighbors.",
);
export const cfgChroniclerRecallDropRatio = numberSetting(
	"chronicler.recall.dropRatio",
	0.5,
	"Recall relevance drop ratio",
	"On an uncertain search path, mark it collapsed if the best narrower match falls below this share of its parent’s score.",
	0,
	1,
);
export const cfgChroniclerRecallConfidence = numberSetting(
	"chronicler.recall.confidence",
	0.6,
	"Recall confidence threshold",
	"Minimum absolute score before a matching record is treated as confident.",
	0,
	1,
);
export const cfgChroniclerRecallAtomMin = numberSetting(
	"chronicler.recall.atomMin",
	0.25,
	"Recall minimum atom score",
	"Lowest score for a record to qualify as a descent result or a temporal hint anchor.",
	0,
	1,
);
export const cfgChroniclerRecallTieMargin = numberSetting(
	"chronicler.recall.tieMargin",
	0.1,
	"Recall tie margin",
	"Treat scores this close as a near tie, keep alternatives and report ambiguity.",
	0,
	1,
);
export const cfgChroniclerRecallFrontierFactor = numberSetting(
	"chronicler.recall.frontierFactor",
	4,
	"Recall frontier multiplier",
	"Maximum retained search paths, expressed as a multiple of the beam width.",
);
export const cfgChroniclerRecallMaxHops = numberSetting(
	"chronicler.recall.maxHops",
	32,
	"Recall maximum hops",
	"Most time-index entries to explore in each search, whether searching by question or by a nearby-event hint.",
);
export const cfgChroniclerRecallEvidenceChars = numberSetting(
	"chronicler.recall.evidenceChars",
	12000,
	"Recall evidence characters",
	"Maximum characters of original record text returned per match.",
);
export const cfgChroniclerRecallMaxNeighbors = numberSetting(
	"chronicler.recall.maxNeighbors",
	6,
	"Recall neighbor limit",
	"Maximum links to nearby records returned with each confident or adjacent result. Zero omits the links.",
	0,
);
export const cfgChroniclerRecallCandidatePeriods = numberSetting(
	"chronicler.recall.candidatePeriods",
	5,
	"Recall candidate period limit",
	"Most time periods to suggest when a search needs narrowing or is ambiguous.",
);
export const cfgChroniclerRecallQueryShare = numberSetting(
	"chronicler.recall.queryShare",
	0.25,
	"Recall query hop share",
	"Largest share of each ranking step’s token budget to spend on the search question or hint, leaving room for records.",
	0.01,
	0.9,
);
export const cfgChroniclerRecallLabelShare = numberSetting(
	"chronicler.recall.labelShare",
	0.5,
	"Recall candidate label share",
	"Largest share of each candidate’s text budget to spend on its label rather than its contents.",
	0.01,
	0.9,
);
export const cfgChroniclerRecallAdjacentShare = numberSetting(
	"chronicler.recall.adjacentShare",
	0.5,
	"Recall adjacent result share",
	"Share of result slots initially reserved for records near a matched hint anchor.",
	0,
	1,
);
export const cfgChroniclerRecallConcurrency = numberSetting(
	"chronicler.recall.concurrency",
	2,
	"Recall ranking concurrency",
	"Maximum number of simultaneous ranking requests shared by the query and hint searches.",
);
export const cfgChroniclerRecallTraceLimit = numberSetting(
	"chronicler.recall.traceLimit",
	24,
	"Recall tool trace steps",
	"Maximum search steps shown in the recall tool’s trace. Zero hides the trace steps, not the search.",
	0,
);
export const cfgChroniclerRecallCliTraceLimit = numberSetting(
	"chronicler.recall.cliTraceLimit",
	200,
	"Recall CLI trace steps",
	"Maximum trace steps shown by npi chronicle recall. Zero hides the trace steps.",
	0,
);
export const cfgChroniclerRecallTraceCandidates = numberSetting(
	"chronicler.recall.traceCandidates",
	8,
	"Recall trace candidate limit",
	"Maximum ranked alternatives shown for each reported search step.",
);
export const cfgChroniclerIndexDiagnosticLimit = numberSetting(
	"chronicler.index.diagnosticLimit",
	50,
	"Index diagnostic display limit",
	"Limit pending periods and canonical-record diagnostics shown in the text index report. Derived-view diagnostics and JSON output remain complete.",
);
export const cfgChroniclerIndexSummaryResponseMinTokens = numberSetting(
	"chronicler.index.summaryResponseMinTokens",
	512,
	"Minimum summary response tokens",
	"Minimum output-token allowance for a request to write an index summary.",
);
export const cfgChroniclerIndexSummaryResponseMultiplier = numberSetting(
	"chronicler.index.summaryResponseMultiplier",
	2,
	"Summary response budget multiplier",
	"Scale the overview and child-description token ceilings by this amount when allowing space for the model’s reply.",
	0.01,
);
export const cfgChroniclerIndexSummaryResponsePaddingTokens = numberSetting(
	"chronicler.index.summaryResponsePaddingTokens",
	256,
	"Summary response padding tokens",
	"Extra output tokens to allow after scaling the summary budget.",
	0,
);
export const cfgChroniclerRecallResponseMinTokens = numberSetting(
	"chronicler.recall.responseMinTokens",
	256,
	"Minimum ranking response tokens",
	"Smallest output-token allowance when a model ranks Chronicle matches.",
);
export const cfgChroniclerRecallResponseTokensPerCandidate = numberSetting(
	"chronicler.recall.responseTokensPerCandidate",
	24,
	"Ranking response tokens per candidate",
	"Output tokens to allow per item sent to the ranking model, before adding extra room.",
);
export const cfgChroniclerRecallResponsePaddingTokens = numberSetting(
	"chronicler.recall.responsePaddingTokens",
	64,
	"Ranking response padding tokens",
	"Extra output tokens to allow beyond the per-item ranking budget.",
	0,
);
