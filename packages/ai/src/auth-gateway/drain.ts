import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { MeterObservation } from "../auth/meter-observation";
import type { CredentialBinding } from "../auth/types";
import { resolveUsedFraction, type UsageLimit, type UsageReport } from "../usage";
import { claudeCoupledWeeklyMeter, claudeRankingStrategy } from "../usage/claude";
import { codexRankingStrategy } from "../usage/openai-codex";

export const AUTH_GATEWAY_DRAIN_SAMPLE_INTERVAL_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const RESET_JITTER_MS = 60_000;
const HISTORY_LIMIT = 64;
const MODEL_LIMIT = 128;
const SHARE_LIMIT = 512;
const SERIES_LIMIT = 256;
const WINDOWS_PER_SERIES = 32;
const UNBOUND_LIMIT = 1024;
const LEDGER_LIMIT = 4096;
const LEDGER_AGE_MS = 24 * HOUR_MS;
const SERIES_AGE_MS = 30 * LEDGER_AGE_MS;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const CALIBRATED_STEPS = 10;
const CALIBRATION_AGE_MS = 6 * HOUR_MS;
const EPSILON = 1e-9;
const GATEWAY_CLIENT = "";

const Tokens = type({
	input: "number >= 0",
	output: "number >= 0",
	cacheRead: "number >= 0",
	cacheWrite: "number >= 0",
});
type Tokens = typeof Tokens.infer;
const CostDisposition = type("'catalog-estimated' | 'unknown'");
type CostDisposition = typeof CostDisposition.infer;

/** One settled request. A request without a verified generation does not enter the ledger. */
export interface AuthGatewayDrainUsage {
	client: string | undefined;
	provider: string;
	model: string;
	readonly binding: CredentialBinding | undefined;
	at?: number;
	tokens: Tokens;
	costUsd: number;
	/** Absent for older callers; positive finite cost implies a catalog estimate. */
	costDisposition?: CostDisposition;
}

export interface AuthGatewayDrainRecorder {
	record(usage: AuthGatewayDrainUsage): void;
	observe(observation: MeterObservation): void;
	/** Prevent readings during an unsettled turn from being classified as outside usage. */
	trackTurn?(provider: string): () => void;
}

export type AuthGatewayDrainCalibration = "uncalibrated" | "learning" | "calibrated";

export interface AuthGatewayDrainClientShare {
	client: string | null;
	attributedPct: number;
	uncertaintyPct: number;
	estimatedUsd: number;
	requests: number;
}

export interface AuthGatewayDrainModelRate {
	model: string;
	state: AuthGatewayDrainCalibration;
	ratePctPerUsd: number | undefined;
	ratePctPerMillionTokens?: number;
	relativeError: number;
	samples: number;
}

const Reading = type({ at: "number", usedPct: "number >= 0", "resetsAt?": "number" });
type Reading = typeof Reading.infer;
const ModelTotals = type({
	model: "string",
	tokens: Tokens,
	requests: "number.integer >= 0",
	estimatedUsd: "number >= 0 | null",
	unknownCostRequests: "number.integer >= 0",
	costDisposition: "'catalog-estimated' | 'unknown' | 'mixed'",
});
export type AuthGatewayDrainIntervalModel = typeof ModelTotals.infer;
const Observation = type({
	at: "number",
	source: "'headers' | 'report'",
	state: "'fresh' | 'stale' | 'external' | 'calibration'",
	"reason?": "'binding' | 'cached' | 'age' | 'incomplete-ledger' | 'unbound-traffic'",
	"resetsAt?": "number",
	"usedPct?": "number >= 0",
	"deltaPct?": "number",
	"elapsedMs?": "number > 0",
	"reset?": "'scheduled' | 'partial' | 'model-coupled' | 'unknown'",
	"resetAdjustmentPct?": "number >= 0",
	"attributedPct?": "number >= 0",
	"externalPct?": "number >= 0",
	"models?": ModelTotals.array().atMostLength(MODEL_LIMIT),
});
export type AuthGatewayDrainObservation = typeof Observation.infer;

export type AuthGatewayDrainForecast =
	| { state: "unknown"; reason: "stale" | "no-evidence" | "no-reset" }
	| {
			state: "estimated";
			ratePctPerHour: number;
			resetAt: number;
			usedPctBeforeReset: { low: number; high: number };
			models: { model: string; ratePctPerHour: number }[];
	  };

export interface AuthGatewayDrainWindowReport {
	limitId: string;
	label: string;
	modelId: string | undefined;
	resetsAt: number | undefined;
	usedPct: number | undefined;
	readingAt: number | undefined;
	lastSampleAt: number;
	granularityPct: number;
	cycleStartedAt: number | undefined;
	unmeasuredPct: number;
	clients: AuthGatewayDrainClientShare[];
	externalPct: number;
	externalUncertaintyPct: number;
	carriedPct: number;
	/** Unassigned reductions, in this window's units, since the cycle began. */
	resetAdjustmentPct: number;
	models: AuthGatewayDrainModelRate[];
	/** Read-only bounded history; header samples never consume settled usage. */
	observations: AuthGatewayDrainObservation[];
	forecast: AuthGatewayDrainForecast;
}

export interface AuthGatewayDrainAccountReport {
	account: string;
	provider: string;
	credentialIds: number[];
	windows: AuthGatewayDrainWindowReport[];
}

export interface AuthGatewayDrainReport {
	measureOnly: true;
	accounts: AuthGatewayDrainAccountReport[];
}

export interface AuthGatewayDrainMeterOptions {
	sample: () => Promise<readonly MeterObservation[] | null>;
	now?: () => number;
	intervalMs?: number;
	path?: string;
	persisted?: string;
}

const LedgerEntry = type({
	client: "string",
	model: "string",
	at: "number",
	tokens: Tokens,
	costUsd: "number >= 0 | null",
});
type LedgerEntry = typeof LedgerEntry.infer;
const Share = type({ client: "string", model: "string", weight: "number >= 0" });
type Share = typeof Share.infer;
const Credit = type({
	client: "string",
	model: "string",
	pct: "number >= 0",
	systematic: "number >= 0",
	weight: "number >= 0",
	costUsd: "number >= 0",
	requests: "number.integer >= 0",
});
type Credit = typeof Credit.infer;
const CalibrationSample = type({
	at: "number",
	pct: "number >= 0",
	weight: "number > 0",
	costUsd: "number >= 0 | null",
});
type CalibrationSample = typeof CalibrationSample.infer;
const ModelCalibration = type({
	model: "string",
	samples: CalibrationSample.array().atMostLength(HISTORY_LIMIT),
});
type ModelCalibration = typeof ModelCalibration.infer;
const WindowFile = type({
	limitId: "string",
	label: "string",
	"modelId?": "string",
	"last?": Reading,
	"header?": Reading,
	sampledAt: "number",
	granularity: "0.01 <= number <= 1",
	"cycleStartedAt?": "number",
	baselinePct: "number >= 0",
	externalPct: "number >= 0",
	resetAdjustmentPct: "number >= 0",
	"staleAt?": "number",
	credits: Credit.array().atMostLength(SHARE_LIMIT),
	pool: Share.array().atMostLength(SHARE_LIMIT),
	calibration: ModelCalibration.array().atMostLength(MODEL_LIMIT),
	observations: Observation.array().atMostLength(HISTORY_LIMIT),
});
type WindowFile = typeof WindowFile.infer;
interface WindowState extends Omit<WindowFile, "credits" | "pool" | "calibration"> {
	credits: Map<string, Credit>;
	pool: Map<string, Share>;
	calibration: Map<string, ModelCalibration>;
}
const Binding = type({ provider: "string", credentialId: "number.integer", fingerprint: "string" });
const SeriesFile = type({
	binding: Binding,
	activeAt: "number",
	touchedAt: "number",
	"ledgerTruncatedAt?": "number",
	ledger: LedgerEntry.array().atMostLength(LEDGER_LIMIT),
	windows: WindowFile.array().atMostLength(WINDOWS_PER_SERIES),
});
type SeriesFile = typeof SeriesFile.infer;
interface Series extends Omit<SeriesFile, "windows"> {
	windows: Map<string, WindowState>;
}
// Version 1 keyed data by row id alone. It cannot be attached to a verified generation.
const UnboundTraffic = type({
	provider: "string",
	times: type("number").array().atMostLength(UNBOUND_LIMIT),
	"truncatedAt?": "number",
});
type UnboundTraffic = typeof UnboundTraffic.infer;
const DrainFile = type({
	version: "2",
	series: SeriesFile.array().atMostLength(SERIES_LIMIT),
	unbound: UnboundTraffic.array().atMostLength(SERIES_LIMIT),
	"unboundOverflowAt?": "number",
});

function seriesId(binding: CredentialBinding): string {
	return JSON.stringify([binding.provider, binding.credentialId, binding.fingerprint]);
}

function clientModelKey(credit: Pick<Credit, "client" | "model">): string {
	return JSON.stringify([credit.client, credit.model]);
}

function tokenCount(tokens: Tokens): number {
	return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

/** Measure only; no result from this ledger feeds request routing or enforcement. */
export class AuthGatewayDrainMeter implements AuthGatewayDrainRecorder {
	readonly #sample: AuthGatewayDrainMeterOptions["sample"];
	readonly #now: () => number;
	readonly #intervalMs: number;
	readonly #path: string | undefined;
	readonly #series = new Map<string, Series>();
	readonly #unbound = new Map<string, UnboundTraffic>();
	readonly #inFlight = new Map<string, number>();
	#inFlightOverflow = 0;
	#unboundOverflowAt: number | undefined;
	#timer: NodeJS.Timeout | undefined;
	#sampling: Promise<void> | undefined;
	#writeText: string | undefined;
	#writing: Promise<void> | undefined;

	constructor(options: AuthGatewayDrainMeterOptions) {
		this.#sample = options.sample;
		this.#now = options.now ?? Date.now;
		this.#intervalMs = options.intervalMs ?? AUTH_GATEWAY_DRAIN_SAMPLE_INTERVAL_MS;
		this.#path = options.path;
		if (options.persisted !== undefined) {
			try {
				if (options.persisted.length > MAX_FILE_BYTES) throw new Error("file too large");
				const state = DrainFile.assert(JSON.parse(options.persisted));
				for (const entry of state.unbound) this.#unbound.set(entry.provider, entry);
				this.#unboundOverflowAt = state.unboundOverflowAt;
				for (const entry of state.series) {
					const windows = new Map<string, WindowState>();
					for (const win of entry.windows) {
						windows.set(win.limitId, {
							...win,
							credits: new Map(win.credits.map(credit => [clientModelKey(credit), credit])),
							pool: new Map(win.pool.map(share => [clientModelKey(share), share])),
							calibration: new Map(win.calibration.map(model => [model.model, model])),
						});
					}
					this.#series.set(seriesId(entry.binding), { ...entry, windows });
				}
				this.#prune(this.#now());
			} catch {
				// Schema diagnostics can include private generation material. Do not log the values.
				logger.warn("auth-gateway drain state unreadable; measurement restarts", { path: options.path });
			}
		}
	}

	static async open(options: Omit<AuthGatewayDrainMeterOptions, "persisted"> & { path: string }) {
		let persisted: string | undefined;
		try {
			const file = Bun.file(options.path);
			if ((await file.stat()).size > MAX_FILE_BYTES) throw new Error("file too large");
			persisted = await file.text();
		} catch (error) {
			if (!isEnoent(error))
				logger.warn("auth-gateway drain state unreadable; measurement restarts", { path: options.path });
		}
		return new AuthGatewayDrainMeter({ ...options, persisted });
	}

	#getSeries(binding: CredentialBinding, at: number): Series {
		const key = seriesId(binding);
		let series = this.#series.get(key);
		if (!series) {
			if (this.#series.size >= SERIES_LIMIT) {
				let oldest: [string, Series] | undefined;
				for (const entry of this.#series) if (!oldest || entry[1].touchedAt < oldest[1].touchedAt) oldest = entry;
				if (oldest) this.#series.delete(oldest[0]);
			}
			series = { binding: { ...binding }, activeAt: 0, touchedAt: at, ledger: [], windows: new Map() };
			this.#series.set(key, series);
		}
		series.touchedAt = Math.max(series.touchedAt, at);
		return series;
	}

	trackTurn(provider: string): () => void {
		const active = this.#inFlight.get(provider);
		if (active === undefined && this.#inFlight.size >= SERIES_LIMIT) {
			this.#inFlightOverflow++;
			return () => {
				this.#inFlightOverflow--;
			};
		}
		this.#inFlight.set(provider, (active ?? 0) + 1);
		return () => {
			const remaining = (this.#inFlight.get(provider) ?? 1) - 1;
			if (remaining > 0) this.#inFlight.set(provider, remaining);
			else this.#inFlight.delete(provider);
		};
	}

	record(usage: AuthGatewayDrainUsage): void {
		const { binding } = usage;
		const at = usage.at ?? this.#now();
		if (!Number.isFinite(at)) return;
		if (!binding || binding.provider !== usage.provider) {
			let traffic = this.#unbound.get(usage.provider);
			if (!traffic) {
				if (this.#unbound.size >= SERIES_LIMIT) {
					this.#unboundOverflowAt = Math.max(this.#unboundOverflowAt ?? 0, at);
					return;
				}
				traffic = { provider: usage.provider, times: [] };
				this.#unbound.set(usage.provider, traffic);
			}
			traffic.times.push(at);
			if (traffic.times.length > UNBOUND_LIMIT)
				traffic.truncatedAt = Math.max(traffic.truncatedAt ?? 0, traffic.times.shift()!);
			return;
		}
		const tokens = Tokens(usage.tokens);
		if (tokens instanceof type.errors || !Number.isFinite(tokenCount(tokens))) return;
		const known =
			usage.costDisposition === "catalog-estimated" || (usage.costDisposition === undefined && usage.costUsd > 0);
		const costUsd = known && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : null;
		if (tokenCount(tokens) === 0 && !costUsd) return;
		const series = this.#getSeries(binding, at);
		series.ledger.push({
			client: usage.client ?? GATEWAY_CLIENT,
			model: usage.model,
			at,
			tokens: { ...tokens },
			costUsd,
		});
		if (series.ledger.length > LEDGER_LIMIT) {
			const [lost] = series.ledger.splice(0, 1);
			series.ledgerTruncatedAt = Math.max(series.ledgerTruncatedAt ?? 0, lost.at);
		}
	}

	observe({ binding, source, at, report }: MeterObservation): void {
		if (!Number.isFinite(at)) return;
		if (!report || report.provider !== binding.provider) {
			const series = this.#series.get(seriesId(binding));
			if (!series) return;
			for (const win of series.windows.values()) {
				appendObservation(win, { at, source, state: "stale", reason: "binding" });
				if (at >= (win.last?.at ?? 0)) win.staleAt = Math.max(win.staleAt ?? 0, at);
			}
			return;
		}

		const now = this.#now();
		const readingAt = source === "report" ? report.fetchedAt : at;
		if (!Number.isFinite(readingAt) || readingAt > at) return;
		const series = this.#getSeries(binding, at);
		series.activeAt = Math.max(series.activeAt, readingAt);
		// Determine coupled resets against the old readings before modifying any window.
		const readings = new Map<UsageLimit, Reading>();
		const coupled = new Map<string, UsageLimit[]>();
		for (const limit of report.limits) {
			const fraction = resolveUsedFraction(limit);
			if (fraction === undefined || !Number.isFinite(fraction * 100) || fraction < 0) continue;
			const reset = limit.window?.resetsAt;
			const cur: Reading = { at: readingAt, usedPct: fraction * 100 };
			if (reset !== undefined && Number.isFinite(reset)) cur.resetsAt = reset;
			readings.set(limit, cur);
			const win = series.windows.get(limit.id);
			if (source !== "report" || !win?.last || readingAt <= win.last.at) continue;
			if (cur.usedPct > win.granularity / 2 || cur.usedPct >= win.last.usedPct - win.granularity / 2) continue;
			const parent = claudeCoupledWeeklyMeter(limit);
			if (!parent) continue;
			const peers = coupled.get(parent);
			if (peers) peers.push(limit);
			else coupled.set(parent, [limit]);
		}
		const unbound = this.#unbound.get(binding.provider);
		const scopedByModel = new Map<string, ReadonlySet<UsageLimit>>();
		const applies = (model: string, limit: UsageLimit): boolean => {
			if (limit.scope.modelId !== undefined) return limit.scope.modelId === model;
			let limits = scopedByModel.get(model);
			if (!limits) {
				limits = new Set(measurementLimits(report, model));
				scopedByModel.set(model, limits);
			}
			return limits.has(limit);
		};
		for (const [limit, cur] of readings) {
			const win = getWindow(series, limit);
			if (!win) continue;
			if (source === "headers") {
				if (cur.at < (win.header?.at ?? 0)) continue;
				win.header = cur;
				appendObservation(win, { ...cur, source, state: "fresh" });
				continue;
			}
			const prev = win.last;
			if ((prev && cur.at <= prev.at) || (win.staleAt !== undefined && cur.at <= win.staleAt)) {
				appendObservation(win, { at, source, state: "stale", reason: "cached", usedPct: cur.usedPct });
				continue;
			}
			const stale = now - cur.at > this.#intervalMs * 3;
			if (stale) {
				win.staleAt = Math.max(win.staleAt ?? 0, cur.at);
				appendObservation(win, { at: now, source, state: "stale", reason: "age", usedPct: cur.usedPct });
				continue;
			}
			win.sampledAt = now;
			const requests = prev
				? series.ledger.filter(
						request => request.at > prev.at && request.at <= cur.at && applies(request.model, limit),
					)
				: [];
			const siblings = coupled.get(limit.id);
			const affected = siblings && ((model: string) => siblings.some(sibling => applies(model, sibling)));
			const unboundTraffic =
				prev &&
				((unbound?.truncatedAt ?? 0) > prev.at ||
					(this.#unboundOverflowAt ?? 0) > prev.at ||
					unbound?.times.some(time => time > prev.at && time <= cur.at));
			const unknownReason = unboundTraffic
				? "unbound-traffic"
				: prev &&
					  ((series.ledgerTruncatedAt ?? 0) > prev.at ||
							this.#inFlight.has(binding.provider) ||
							this.#inFlightOverflow > 0)
					? "incomplete-ledger"
					: undefined;
			observeReport(win, cur, requests, affected, claudeCoupledWeeklyMeter(limit) !== undefined, unknownReason);
		}
	}

	start(): void {
		if (this.#timer) return;
		void this.sampleNow();
		this.#timer = setInterval(() => void this.sampleNow(), this.#intervalMs);
		this.#timer.unref();
	}

	stop(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	async close(): Promise<void> {
		this.stop();
		await this.#sampling;
		this.#save();
		while (this.#writing) await this.#writing;
	}

	sampleNow(): Promise<void> {
		this.#sampling ??= this.#sampleOnce().finally(() => {
			this.#sampling = undefined;
		});
		return this.#sampling;
	}

	async #sampleOnce(): Promise<void> {
		try {
			const observations = await this.#sample();
			if (observations) for (const observation of observations) this.observe(observation);
		} catch {
			logger.warn("auth-gateway drain sample failed");
		}
		this.#prune(this.#now());
		this.#save();
	}

	#prune(now: number): void {
		for (const [provider, traffic] of this.#unbound) {
			traffic.times = traffic.times.filter(at => {
				if (at >= now - LEDGER_AGE_MS) return true;
				traffic.truncatedAt = Math.max(traffic.truncatedAt ?? 0, at);
				return false;
			});
			if (traffic.times.length === 0 && (traffic.truncatedAt ?? 0) < now - SERIES_AGE_MS)
				this.#unbound.delete(provider);
		}
		for (const [key, series] of this.#series) {
			if (series.touchedAt < now - SERIES_AGE_MS) {
				this.#series.delete(key);
				continue;
			}
			series.ledger = series.ledger.filter(request => {
				if (request.at >= now - LEDGER_AGE_MS) return true;
				series.ledgerTruncatedAt = Math.max(series.ledgerTruncatedAt ?? 0, request.at);
				return false;
			});
			for (const [id, win] of series.windows) {
				if (Math.max(win.sampledAt, win.header?.at ?? 0) < now - SERIES_AGE_MS) series.windows.delete(id);
			}
		}
	}

	report(): AuthGatewayDrainReport {
		const now = this.#now();
		const active = new Map<string, Series>();
		for (const series of this.#series.values()) {
			if (series.windows.size === 0) continue;
			const id = `${series.binding.provider}:${series.binding.credentialId}`;
			const last = active.get(id);
			if (!last || series.activeAt >= last.activeAt) active.set(id, series);
		}
		return {
			measureOnly: true,
			accounts: [...active]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([account, series]) => ({
					account,
					provider: series.binding.provider,
					credentialIds: [series.binding.credentialId],
					windows: [...series.windows.values()]
						.sort((a, b) => a.limitId.localeCompare(b.limitId))
						.map(win => windowReport(win, now, this.#intervalMs * 3)),
				})),
		};
	}

	#save(): void {
		if (this.#path === undefined) return;
		// Keep newest generations when the disk budget is reached; never save a partial series.
		const unbound = JSON.stringify([...this.#unbound.values()]);
		const entries: string[] = [];
		let bytes = Buffer.byteLength(unbound) + 128;
		for (const series of [...this.#series.values()].sort((a, b) => b.touchedAt - a.touchedAt)) {
			const text = JSON.stringify({
				...series,
				windows: [...series.windows.values()].map(win => ({
					...win,
					credits: [...win.credits.values()],
					pool: [...win.pool.values()],
					calibration: [...win.calibration.values()],
				})),
			});
			bytes += Buffer.byteLength(text) + 1;
			if (bytes > MAX_FILE_BYTES) break;
			entries.push(text);
		}
		const overflow = this.#unboundOverflowAt === undefined ? "" : `,"unboundOverflowAt":${this.#unboundOverflowAt}`;
		this.#writeText = `{"version":2,"series":[${entries.join(",")}],"unbound":${unbound}${overflow}}`;
		this.#writing ??= this.#writeLoop(this.#path);
	}

	async #writeLoop(filePath: string): Promise<void> {
		const tempPath = `${filePath}.${process.pid}.tmp`;
		while (this.#writeText !== undefined) {
			const text = this.#writeText;
			this.#writeText = undefined;
			try {
				await Bun.write(tempPath, text, { mode: 0o600 });
				await fs.rename(tempPath, filePath);
			} catch (error) {
				logger.warn("auth-gateway drain state write failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.#writing = undefined;
	}
}

function measurementLimits(report: UsageReport, modelId: string): UsageLimit[] {
	if (report.provider === "anthropic") {
		const applicable = claudeRankingStrategy.scopeLimitsForReserve?.(report, { modelId }) ?? [];
		const included = new Set(applicable);
		// Older/synthetic normalized account-wide rows may omit `shared`.
		return report.limits.filter(
			limit => included.has(limit) || (limit.scope.tier === undefined && limit.scope.shared !== false),
		);
	}
	if (report.provider === "openai-codex") return codexRankingStrategy.scopeLimits?.(report, { modelId }) ?? [];
	return report.limits.filter(limit => limit.scope.tier === undefined && limit.scope.shared !== false);
}

function getWindow(series: Series, limit: UsageLimit): WindowState | undefined {
	let win = series.windows.get(limit.id);
	if (!win) {
		if (series.windows.size >= WINDOWS_PER_SERIES) return undefined;
		win = {
			limitId: limit.id,
			label: limit.label,
			modelId: limit.scope.modelId,
			sampledAt: 0,
			granularity: 1,
			baselinePct: 0,
			externalPct: 0,
			resetAdjustmentPct: 0,
			credits: new Map(),
			pool: new Map(),
			calibration: new Map(),
			observations: [],
		};
		series.windows.set(limit.id, win);
	}
	win.label = limit.label;
	return win;
}

function appendObservation(win: WindowState, observation: AuthGatewayDrainObservation): void {
	// Keep report evidence independently bounded so bursts of response headers cannot evict it.
	const limit = observation.source === "headers" ? HISTORY_LIMIT / 4 : (HISTORY_LIMIT * 3) / 4;
	let count = 0;
	for (let i = win.observations.length - 1; i >= 0; i--) {
		if (win.observations[i].source === observation.source && ++count >= limit) win.observations.splice(i, 1);
	}
	win.observations.push(observation);
}

function resetKind(win: WindowState, cur: Reading): AuthGatewayDrainObservation["reset"] {
	const prev = win.last;
	if (!prev) return undefined;
	const boundary = prev.resetsAt;
	const dropped = cur.usedPct < prev.usedPct - win.granularity / 2;
	const advanced = boundary !== undefined && cur.resetsAt !== undefined && cur.resetsAt - boundary > RESET_JITTER_MS;
	if (boundary !== undefined && boundary > prev.at && boundary <= cur.at && (advanced || dropped)) return "scheduled";
	if (!dropped) return advanced ? "unknown" : undefined;
	return boundary !== undefined && cur.resetsAt !== undefined && Math.abs(cur.resetsAt - boundary) <= RESET_JITTER_MS
		? "partial"
		: "unknown";
}

function intervalModels(requests: readonly LedgerEntry[]): AuthGatewayDrainIntervalModel[] {
	const models = new Map<string, AuthGatewayDrainIntervalModel>();
	for (const { model, tokens, costUsd } of requests) {
		let entry = models.get(model);
		if (!entry) {
			if (models.size >= MODEL_LIMIT) continue;
			entry = {
				model,
				requests: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				estimatedUsd: null,
				unknownCostRequests: 0,
				costDisposition: "unknown",
			};
			models.set(model, entry);
		}
		entry.requests++;
		entry.tokens.input += tokens.input;
		entry.tokens.output += tokens.output;
		entry.tokens.cacheRead += tokens.cacheRead;
		entry.tokens.cacheWrite += tokens.cacheWrite;
		if (costUsd === null) entry.unknownCostRequests++;
		else entry.estimatedUsd = (entry.estimatedUsd ?? 0) + costUsd;
		entry.costDisposition =
			entry.estimatedUsd === null ? "unknown" : entry.unknownCostRequests > 0 ? "mixed" : "catalog-estimated";
	}
	return [...models.values()];
}

function observeReport(
	win: WindowState,
	cur: Reading,
	requests: readonly LedgerEntry[],
	affected: ((model: string) => boolean) | undefined,
	isCoupledChild: boolean,
	unknownReason: "unbound-traffic" | "incomplete-ledger" | undefined,
): void {
	const prev = win.last;
	const reading: AuthGatewayDrainObservation = { ...cur, source: "report", state: "fresh" };
	win.staleAt = undefined;
	if (!prev) {
		win.last = cur;
		win.cycleStartedAt = cur.at;
		win.baselinePct = cur.usedPct;
		appendObservation(win, reading);
		return;
	}
	const delta = cur.usedPct - prev.usedPct;
	reading.deltaPct = delta;
	reading.elapsedMs = cur.at - prev.at;
	if (Math.abs(delta) > EPSILON && Math.abs(cur.usedPct - Math.round(cur.usedPct)) >= 1e-6) {
		win.granularity = Math.max(0.01, Math.min(win.granularity, Math.abs(delta)));
	}
	let reset = resetKind(win, cur);
	win.last = cur;
	if (affected && delta < -win.granularity / 2 && reset !== "scheduled") reset = "model-coupled";
	if (isCoupledChild && reset && reset !== "scheduled" && cur.usedPct < win.granularity / 2) reset = "model-coupled";
	if (unknownReason && reset !== undefined && reset !== "scheduled") reset = "unknown";
	if (unknownReason || reset === "unknown") win.staleAt = cur.at;
	if (unknownReason) {
		reading.state = "stale";
		reading.reason = unknownReason;
	}
	if (reset) {
		reading.reset = reset;
		if (reset === "scheduled" || (reset === "model-coupled" && isCoupledChild)) {
			win.credits.clear();
			win.pool.clear();
			win.externalPct = 0;
			win.resetAdjustmentPct = 0;
			const boundary = reset === "scheduled" ? prev.resetsAt : undefined;
			win.cycleStartedAt = boundary ?? cur.at;
			win.baselinePct = boundary === undefined ? cur.usedPct : 0;
			const after = boundary === undefined ? requests : requests.filter(request => request.at > boundary);
			reading.models = intervalModels(after);
			if (boundary !== undefined && !unknownReason) {
				Object.assign(reading, attribute(win, cur.usedPct, after, cur.at, false));
			} else if (boundary !== undefined) {
				win.baselinePct = cur.usedPct;
				addRequestCredits(win, after);
			}
		} else {
			// A scoped reset is not a whole shared cycle reset. Keep unrelated contributions,
			// debiting only supported contributions in the *shared meter's own units*.
			const drop = Math.max(0, -delta);
			if (reset === "model-coupled" && affected && !unknownReason) {
				let eligible = 0;
				for (const credit of win.credits.values()) if (affected(credit.model)) eligible += credit.pct;
				const debit = Math.min(eligible, drop);
				for (const credit of win.credits.values())
					if (eligible > 0 && affected(credit.model)) {
						credit.pct *= 1 - debit / eligible;
						credit.systematic *= 1 - debit / eligible;
					}
				for (const [key, share] of win.pool) if (affected(share.model)) win.pool.delete(key);
				reading.resetAdjustmentPct = Math.max(0, drop - debit - EPSILON);
			} else {
				// Which clients were credited is not known. Keep the history and show the
				// unexplained adjustment instead of converting a credit into negative drain.
				win.pool.clear();
				reading.resetAdjustmentPct = drop;
			}
			win.resetAdjustmentPct += reading.resetAdjustmentPct;
			reading.models = intervalModels(requests);
			addRequestCredits(win, requests);
		}
		appendObservation(win, reading);
		return;
	}
	if (delta < 0) win.last = { ...cur, usedPct: prev.usedPct };
	reading.models = intervalModels(requests);
	if (unknownReason) {
		win.pool.clear();
		win.baselinePct += Math.max(0, delta);
		addRequestCredits(win, requests);
	} else {
		Object.assign(reading, attribute(win, Math.max(0, delta), requests, cur.at, true));
	}
	appendObservation(win, reading);
}

function addRequestCredits(win: WindowState, requests: readonly LedgerEntry[]): void {
	for (const request of requests) {
		const credit = creditFor(win, request.client, request.model);
		if (!credit) continue;
		credit.weight += tokenCount(request.tokens) / 1e6;
		credit.costUsd += request.costUsd ?? 0;
		credit.requests++;
	}
}

function creditFor(win: WindowState, client: string, model: string): Credit | undefined {
	const key = clientModelKey({ client, model });
	let credit = win.credits.get(key);
	if (!credit && win.credits.size < SHARE_LIMIT) {
		credit = { client, model, pct: 0, systematic: 0, weight: 0, costUsd: 0, requests: 0 };
		win.credits.set(key, credit);
	}
	return credit;
}

interface Rate {
	rate: number | undefined;
	ratePerUsd: number | undefined;
	relativeError: number;
	steps: number;
	samples: number;
}

function learnedRate(win: WindowState, model: string, now: number, sample?: CalibrationSample): Rate {
	const history = win.calibration.get(model)?.samples ?? [];
	let points = sample?.pct ?? 0;
	let weight = sample?.weight ?? 0;
	let cost = sample?.costUsd ?? 0;
	let pricedPoints = sample?.costUsd ? sample.pct : 0;
	let samples = 0;
	for (const entry of history) {
		if (entry.at < now - CALIBRATION_AGE_MS) continue;
		points += entry.pct;
		weight += entry.weight;
		if (entry.costUsd) {
			pricedPoints += entry.pct;
			cost += entry.costUsd;
		}
		samples++;
	}
	const steps = points / win.granularity;
	return {
		rate: steps + EPSILON >= 1 && weight > 0 ? points / weight : undefined,
		ratePerUsd: pricedPoints + EPSILON >= win.granularity && cost > 0 ? pricedPoints / cost : undefined,
		relativeError: steps >= 1 ? 1 / Math.sqrt(steps) : 1,
		steps,
		samples,
	};
}

function recordCalibration(win: WindowState, model: string, sample: CalibrationSample): void {
	let entry = win.calibration.get(model);
	if (!entry) {
		if (win.calibration.size >= MODEL_LIMIT) return;
		entry = { model, samples: [] };
		win.calibration.set(model, entry);
	}
	entry.samples.push(sample);
	if (entry.samples.length > HISTORY_LIMIT) entry.samples.shift();
}

function attribute(
	win: WindowState,
	observed: number,
	requests: readonly LedgerEntry[],
	at: number,
	calibrate: boolean,
): Pick<AuthGatewayDrainObservation, "state" | "reason" | "attributedPct" | "externalPct"> {
	const fresh = new Map<string, { weight: number; costUsd: number | null }>();
	const priorModels = new Set<string>();
	for (const share of win.pool.values()) priorModels.add(share.model);
	let truncated = false;
	for (const request of requests) {
		const { client, model, costUsd } = request;
		const weight = tokenCount(request.tokens) / 1e6;
		const credit = creditFor(win, client, model);
		if (credit) {
			credit.weight += weight;
			credit.costUsd += costUsd ?? 0;
			credit.requests++;
		} else {
			truncated = true;
		}
		if (weight <= 0) continue;
		const aggregate = fresh.get(model);
		if (aggregate) {
			aggregate.weight += weight;
			aggregate.costUsd = aggregate.costUsd === null || costUsd === null ? null : aggregate.costUsd + costUsd;
		} else if (fresh.size < MODEL_LIMIT) fresh.set(model, { weight, costUsd });
		else truncated = true;
		const pooledKey = JSON.stringify([client, model]);
		const pending = win.pool.get(pooledKey);
		if (pending) pending.weight += weight;
		else if (win.pool.size < SHARE_LIMIT) win.pool.set(pooledKey, { client, model, weight });
		else truncated = true;
	}
	if (truncated) {
		win.staleAt = at;
		win.pool.clear();
		win.baselinePct += observed;
		return { state: "stale", reason: "incomplete-ledger" };
	}
	if (win.pool.size === 0) {
		win.externalPct += observed;
		return { state: observed > EPSILON ? "external" : "fresh", attributedPct: 0, externalPct: observed };
	}

	let sample: CalibrationSample | undefined;
	let sampleKey: string | undefined;
	if (calibrate && fresh.size === 1) {
		const [[model, only]] = fresh;
		if (priorModels.size === 0 || (priorModels.size === 1 && priorModels.has(model))) {
			const past = learnedRate(win, model, at);
			let pooledWeight = 0;
			for (const share of win.pool.values()) pooledWeight += share.weight;
			// A large rise next to an independently learned rate cannot train that rate.
			if (past.rate === undefined || observed <= win.granularity + 2 * past.rate * pooledWeight + EPSILON) {
				sample = { at, pct: observed, ...only };
				sampleKey = model;
			}
		}
	}
	const rates = new Map<string, Rate>();
	let demand = 0;
	let totalWeight = 0;
	for (const share of win.pool.values()) {
		let rate = rates.get(share.model);
		if (!rate) {
			const past = learnedRate(win, share.model, at);
			rate =
				share.model === sampleKey
					? { ...learnedRate(win, share.model, at, sample), relativeError: past.relativeError }
					: past;
			rates.set(share.model, rate);
		}
		demand += share.weight * (rate.rate ?? 0);
		totalWeight += share.weight;
	}
	const relativeError = Math.sqrt([...rates.values()].reduce((sum, rate) => sum + rate.relativeError ** 2, 0));
	const allKnown = [...rates.values()].every(rate => rate.rate !== undefined);
	// There is no defensible weight split between unrelated models without rates.
	const proportional = rates.size === 1 && demand <= EPSILON && observed > 0;
	const attributed = proportional ? observed : Math.min(observed, demand);
	const fraction = demand > EPSILON ? attributed / demand : 0;
	const carry = Math.max(0, demand - attributed);
	const scale = carry > win.granularity ? win.granularity / carry : 1;
	for (const [key, share] of win.pool) {
		const rate = rates.get(share.model)?.rate;
		const pct = proportional ? (attributed * share.weight) / totalWeight : share.weight * (rate ?? 0) * fraction;
		const credit = creditFor(win, share.client, share.model);
		if (credit) {
			credit.pct += pct;
			credit.systematic += pct * relativeError;
		}
		if (proportional || (rate === undefined && observed > 0)) win.pool.delete(key);
		else if (rate !== undefined) {
			share.weight *= (1 - fraction) * scale;
			if (share.weight <= EPSILON) win.pool.delete(key);
		}
	}
	const remainder = Math.max(0, observed - attributed);
	const external = allKnown ? remainder : 0;
	win.externalPct += external;
	win.baselinePct += remainder - external;
	if (sample && sampleKey !== undefined) recordCalibration(win, sampleKey, sample);
	return {
		state: external > EPSILON ? "external" : sample ? "calibration" : "fresh",
		attributedPct: attributed,
		externalPct: external,
	};
}

function forecast(win: WindowState, now: number, freshnessMs: number): AuthGatewayDrainForecast {
	const last = win.last;
	if (!last || now - last.at > freshnessMs || win.staleAt !== undefined) return { state: "unknown", reason: "stale" };
	if (last.resetsAt === undefined || last.resetsAt <= now) return { state: "unknown", reason: "no-reset" };
	let seen = 0;
	let elapsed = 0;
	const totals = new Map<string, number>();
	for (let i = win.observations.length - 1; i >= 0; i--) {
		const interval = win.observations[i];
		if (interval.source !== "report" || interval.elapsedMs === undefined) continue;
		if (interval.state === "stale" && elapsed === 0) return { state: "unknown", reason: "stale" };
		if (
			interval.at - interval.elapsedMs < now - HOUR_MS ||
			interval.reset ||
			interval.state === "external" ||
			interval.state === "stale"
		)
			break;
		elapsed += interval.elapsedMs;
		seen += Math.max(0, interval.deltaPct ?? 0);
		for (const model of interval.models ?? []) {
			const weight = tokenCount(model.tokens) / 1e6;
			totals.set(model.model, (totals.get(model.model) ?? 0) + weight);
		}
	}
	if (elapsed <= 0 || seen + EPSILON < 2 * win.granularity || totals.size === 0)
		return { state: "unknown", reason: "no-evidence" };
	let demand = 0;
	let error = win.granularity;
	const models: { model: string; ratePctPerHour: number }[] = [];
	for (const [model, weight] of totals) {
		if (weight <= 0) continue;
		const rate = learnedRate(win, model, now);
		if (rate.rate === undefined || rate.samples < 2) return { state: "unknown", reason: "no-evidence" };
		const predicted = rate.rate * weight;
		demand += predicted;
		error += predicted * rate.relativeError;
		models.push({ model, ratePctPerHour: (predicted * HOUR_MS) / elapsed });
	}
	if (demand <= 0 || Math.abs(demand - seen) > error) return { state: "unknown", reason: "no-evidence" };
	const remaining = (last.resetsAt - last.at) / elapsed;
	const bounded = (pct: number) => Math.min(Math.max(0, pct), Math.max(100, last.usedPct));
	return {
		state: "estimated",
		ratePctPerHour: (demand * HOUR_MS) / elapsed,
		resetAt: last.resetsAt,
		models,
		usedPctBeforeReset: {
			low: bounded(last.usedPct - win.granularity + Math.max(0, demand - error) * remaining),
			high: bounded(last.usedPct + win.granularity + (demand + error) * remaining),
		},
	};
}

function windowReport(win: WindowState, now: number, freshnessMs: number): AuthGatewayDrainWindowReport {
	let carriedPct = 0;
	const carriedBy = new Map<string, number>();
	const models = new Set(win.calibration.keys());
	for (const share of win.pool.values()) {
		models.add(share.model);
		const carried = share.weight * (learnedRate(win, share.model, now).rate ?? 0);
		carriedPct += carried;
		carriedBy.set(share.client, (carriedBy.get(share.client) ?? 0) + carried);
	}
	const clients = new Map<string, AuthGatewayDrainClientShare>();
	let totalWeight = 0;
	let systematic = 0;
	for (const credit of win.credits.values()) {
		models.add(credit.model);
		totalWeight += credit.weight;
		systematic += credit.systematic;
	}
	for (const credit of win.credits.values()) {
		let entry = clients.get(credit.client);
		if (!entry) {
			entry = {
				client: credit.client === GATEWAY_CLIENT ? null : credit.client,
				attributedPct: 0,
				uncertaintyPct: carriedBy.get(credit.client) ?? 0,
				estimatedUsd: 0,
				requests: 0,
			};
			clients.set(credit.client, entry);
		}
		entry.attributedPct += credit.pct;
		entry.uncertaintyPct +=
			credit.systematic + (totalWeight > 0 ? (win.granularity * credit.weight) / totalWeight : 0);
		entry.estimatedUsd += credit.costUsd;
		entry.requests += credit.requests;
	}
	const latest = win.last ?? win.header;
	return {
		limitId: win.limitId,
		label: win.label,
		modelId: win.modelId,
		resetsAt: latest?.resetsAt,
		usedPct: latest?.usedPct,
		readingAt: latest?.at,
		lastSampleAt: win.sampledAt || win.header?.at || 0,
		granularityPct: win.granularity,
		cycleStartedAt: win.cycleStartedAt,
		unmeasuredPct: win.baselinePct,
		clients: [...clients.values()].sort((a, b) => b.attributedPct - a.attributedPct),
		externalPct: win.externalPct,
		externalUncertaintyPct: systematic + win.granularity,
		carriedPct,
		resetAdjustmentPct: win.resetAdjustmentPct,
		models: [...models].sort().map(model => {
			const rate = learnedRate(win, model, now);
			const state =
				rate.rate === undefined
					? "uncalibrated"
					: rate.steps >= CALIBRATED_STEPS - EPSILON
						? "calibrated"
						: "learning";
			return {
				model,
				state,
				ratePctPerUsd: rate.ratePerUsd,
				ratePctPerMillionTokens: rate.rate,
				relativeError: rate.relativeError,
				samples: rate.samples,
			};
		}),
		observations: structuredClone(win.observations),
		forecast: forecast(win, now, freshnessMs),
	};
}
