/**
 * Measure-only account drain attribution for the auth gateway.
 *
 * Subscription accounts report usage as percentages of rolling or fixed
 * windows (5-hour, weekly, sometimes per model), not per request. This module
 * estimates how much of each window's observed percentage each gateway client
 * drained. It never refuses, delays or alters a request; nothing in the router
 * reads it.
 *
 * ## Inputs
 *
 * - **Ledger.** {@link AuthGatewayDrainMeter.record} receives every settled
 *   request: client, model, the stored credential row it ran on and its
 *   estimated dollar cost. Requests on credentials without a row id (env and
 *   runtime keys) cannot be placed on an account and are not ledgered.
 * - **Samples.** On an interval the meter reads usage reports (in `serve`,
 *   `storage.usage.reports()`), keyed to accounts by the reports'
 *   `metadata.credentialId` / `metadata.credentialIds`. Every limit whose used
 *   fraction resolves is one account window. A reading is new only when the
 *   report's `fetchedAt` advanced; requests settled at or before `fetchedAt`
 *   belong to the interval it closes, later ones wait for the next reading, so
 *   a cached or lagging report never splits traffic from the drain it caused.
 *
 * ## Attribution per interval
 *
 * Each interval ends at a new reading; its observed delta `O` is the rise in
 * used percent (never negative; a dip within reading granularity is ignored).
 * Each request's weight is its estimated dollar cost (a nominal $1 per million
 * tokens when the model is unpriced; per-model rates absorb the unit). A window
 * scoped to one model (`scope.modelId`) only sees that model's requests.
 *
 * - **Rates.** Single-model intervals (exactly one model's traffic, nothing
 *   else carried) are calibration samples `(O, W)` for that model. Its drain
 *   rate, percent per estimated dollar, is the pooled ratio `ΣO / ΣW` after
 *   dropping samples clearly above the pooled prediction (`O > g + 2·r·W`,
 *   external traffic only ever adds drain). Pooling telescopes coarse
 *   readings: a run of 0, 0, 0, 1 ticks still yields the right mean rate. The
 *   interval being attributed joins its own model's rate, so a tick is never
 *   explained by a rate that has not yet seen it; the model's calibration
 *   state and error come from earlier samples only. A model whose samples have
 *   not risen by one reading step `g` has no rate; when another model in the
 *   window has one it borrows their pooled rate as a cost-proportional prior.
 * - **Predicted mode** (every model in the interval has a rate). Predicted
 *   proxy drain `D = Σ weight · rate`. When `O ≥ D` each client gets its
 *   predicted share and `O − D` goes to `external`, never to clients. When
 *   `O < D` `O` is split by predicted share and the unobserved prediction
 *   carries into the next interval instead of going negative. Requests are
 *   aligned to readings by `fetchedAt`, so only rounding can hide predicted
 *   drain: the carry is capped at one reading step.
 * - **Proportional mode** (some model has no rate yet). `O` is split by
 *   weight. Zero deltas keep the weight pending, so coarse integer readings
 *   spread each tick over all traffic since the previous one instead of
 *   attributing zero forever. With no proxy traffic at all `O` is `external`.
 *
 * ## Resets
 *
 * A reading below the previous one by more than half a step, or a reset time
 * that moved later by more than half the window, starts a new cycle: carried
 * predictions and the old cycle's totals are dropped. When the previous reset
 * time falls inside the interval, requests after it are attributed against the
 * new reading from zero; otherwise the new reading is the cycle's unmeasured
 * baseline.
 *
 * ## Uncertainty
 *
 * Each attributed amount adds `amount · e` to its client's uncertainty, where
 * `e = √Σ e_m²` over the models in the interval and `e_m` is 1 for an
 * uncalibrated model (or a borrowed prior) and `1/√k` for a model calibrated
 * over `k` reading steps; mixed-model intervals therefore always carry more
 * than either model alone. Rate error is systematic, so it accumulates
 * linearly. The reported uncertainty adds the client's share of one reading
 * step and its carried, not-yet-observed prediction. `external` carries the
 * clients' summed systematic uncertainty plus one step.
 *
 * ## Persistence
 *
 * Window cycles, carried predictions, calibration samples and the pending
 * ledger persist to a JSON file the caller names, rewritten after each sample
 * behind a temporary file and rename. A missing, unreadable or corrupt file
 * restarts measurement with a logged warning and is overwritten by the next
 * sample; it never affects requests.
 */
import * as fs from "node:fs/promises";
import { isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { resolveUsedFraction, type UsageLimit, type UsageReport } from "../usage";

/** How often `serve` samples usage reports; the broker caches each account's report for about this long. */
export const AUTH_GATEWAY_DRAIN_SAMPLE_INTERVAL_MS = 5 * 60_000;

/** Weight of one token of an unpriced model, so it still has a per-model rate. */
const NOMINAL_USD_PER_TOKEN = 1e-6;
/** Providers mostly report whole percents; finer readings narrow this. */
const DEFAULT_GRANULARITY_PCT = 1;
const MIN_GRANULARITY_PCT = 0.01;
/** Reset-time drift tolerated before a later reset time counts as a new cycle. */
const RESET_JITTER_MS = 60_000;
const CALIBRATION_SAMPLES_RETAINED = 64;
/** Reading steps a model's pooled samples must span to count as calibrated. */
const CALIBRATED_STEPS = 10;
const PENDING_MAX_AGE_MS = 86_400_000;
const PENDING_PER_CREDENTIAL = 4096;
const MAX_PRIVATE_SCOPES = 4096;
const WINDOW_RETENTION_MS = 30 * 86_400_000;
const WEIGHT_EPSILON = 1e-12;
const DRAIN_FILE_VERSION = 1;
/** Ledger key of the gateway bearer; scoped client names are never empty. */
const GATEWAY_CLIENT = "";
const OWNER_PROBE_CLIENT = "\0owner-probe";
export const UNLISTED_PROBE_MODEL_LABEL = "<unlisted-probe>";

/** Internal match key for identities that must not be used as usage labels. */
export function authGatewayDrainMatchKey(value: string): string {
	// JSON encoding preserves exact string identity, including lone surrogates.
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

/** One settled gateway request, as {@link recordGatewayUsage} hands it to the drain recorder. */
export interface AuthGatewayDrainUsage {
	/** Scoped client name; `undefined` for the gateway bearer. */
	client: string | undefined;
	source?: "owner_probe";
	provider: string;
	model: string;
	/** Internal match key for a redacted model label; never used in drain reports. */
	modelScopeKey?: string;
	/** Stored credential row the request ran on; without one the request cannot be placed on an account. */
	credentialId: number | undefined;
	/** Settlement time in epoch ms; defaults to the meter's clock. */
	at?: number;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Estimated dollar cost. */
	costUsd: number;
}

/** Receives settled requests; must never throw or block. */
export interface AuthGatewayDrainRecorder {
	record(usage: AuthGatewayDrainUsage): void;
}

/** How far a model's drain rate in one window has been learned. */
export type AuthGatewayDrainCalibration = "uncalibrated" | "learning" | "calibrated";

/** One client's attributed share of a window's current cycle. */
export interface AuthGatewayDrainClientShare {
	/** Scoped client name; `null` for the gateway bearer. */
	client: string | null;
	source?: "owner_probe";
	/** Percentage points of the window attributed to this client this cycle. */
	attributedPct: number;
	/** ± percentage points. */
	uncertaintyPct: number;
	/** Estimated dollar cost of the client's requests on this window this cycle. */
	estimatedUsd: number;
	requests: number;
}

/** One model's learned drain rate in one window. */
export interface AuthGatewayDrainModelRate {
	model: string;
	state: AuthGatewayDrainCalibration;
	/** Percentage points per estimated dollar; absent while uncalibrated. */
	ratePctPerUsd: number | undefined;
	/** Relative error of the rate (1 while uncalibrated). */
	relativeError: number;
	samples: number;
}

/** One account window's measurement. */
export interface AuthGatewayDrainWindowReport {
	limitId: string;
	label: string;
	/** Set when the window counts only this model's traffic. */
	modelId: string | undefined;
	resetsAt: number | undefined;
	/** Latest observed used percent. */
	usedPct: number | undefined;
	/** `fetchedAt` of the latest reading. */
	readingAt: number | undefined;
	/** When the meter last sampled this window. */
	lastSampleAt: number;
	granularityPct: number;
	cycleStartedAt: number | undefined;
	/** Used percent already present when this cycle's measurement began. */
	unmeasuredPct: number;
	clients: AuthGatewayDrainClientShare[];
	externalPct: number;
	externalUncertaintyPct: number;
	/** Predicted proxy drain not yet seen in readings. */
	carriedPct: number;
	models: AuthGatewayDrainModelRate[];
}

export interface AuthGatewayDrainAccountReport {
	account: string;
	provider: string;
	credentialIds: number[];
	windows: AuthGatewayDrainWindowReport[];
}

/** {@link AuthGatewayDrainMeter.report}: estimates only; nothing enforces them. */
export interface AuthGatewayDrainReport {
	measureOnly: true;
	accounts: AuthGatewayDrainAccountReport[];
}

export interface AuthGatewayDrainMeterOptions {
	/** Reads current usage reports; `serve` passes `() => storage.usage.reports()`. */
	sample: () => Promise<readonly UsageReport[] | null>;
	now?: () => number;
	intervalMs?: number;
	/** File the meter persists to; omitted keeps state in memory. */
	path?: string;
	/** Prior contents of {@link path}, as {@link AuthGatewayDrainMeter.open} read them. */
	persisted?: string;
}

interface Reading {
	at: number;
	usedPct: number;
	resetsAt: number | undefined;
}

interface PendingRequest {
	client: string;
	model: string;
	modelScopeKey?: string;
	weight: number;
	costUsd: number;
	at: number;
}

interface PoolShare {
	client: string;
	model: string;
	weight: number;
}

interface ClientCycle {
	pct: number;
	systematic: number;
	weight: number;
	costUsd: number;
	requests: number;
}

/** A calibration sample: observed delta and the model's weight in that interval. */
type CalibrationSample = [observedPct: number, weight: number];

interface WindowState {
	account: string;
	provider: string;
	credentialIds: number[];
	limitId: string;
	/** Stable quota window identity after redaction. */
	limitKey?: string;
	label: string;
	modelId: string | undefined;
	durationMs: number | undefined;
	last: Reading | undefined;
	sampledAt: number;
	granularity: number;
	cycleStartedAt: number | undefined;
	baselinePct: number;
	externalPct: number;
	clients: Map<string, ClientCycle>;
	pool: Map<string, PoolShare>;
	calibration: Map<string, CalibrationSample[]>;
}

interface ModelRate {
	rate: number | undefined;
	relErr: number;
	state: AuthGatewayDrainCalibration;
	samples: number;
	/** Trimmed pooled sums, for sibling priors. */
	sumO: number;
	sumW: number;
}

interface DrainState {
	windows: Map<string, WindowState>;
	pending: Map<number, PendingRequest[]>;
	accountReadingAt: Map<string, number>;
	/** Null means no further scope is safe to label, after exceeding the digest cap. */
	privateScopes: Set<string> | null;
}

/** Samples account windows and attributes their drain to gateway clients; see the module doc. */
export class AuthGatewayDrainMeter implements AuthGatewayDrainRecorder {
	readonly #sample: () => Promise<readonly UsageReport[] | null>;
	readonly #now: () => number;
	readonly #intervalMs: number;
	readonly #path: string | undefined;
	#windows = new Map<string, WindowState>();
	#pending = new Map<number, PendingRequest[]>();
	#accountReadingAt = new Map<string, number>();
	#privateScopes: Set<string> | null = new Set();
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
				const state = parseDrainFile(options.persisted);
				this.#windows = state.windows;
				this.#pending = state.pending;
				this.#accountReadingAt = state.accountReadingAt;
				this.#privateScopes = state.privateScopes;
			} catch (error) {
				logger.warn("auth-gateway drain state unreadable; measurement restarts", {
					path: options.path,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** A meter persisting to `path`, resuming from it when it holds valid state. Never throws. */
	static async open(options: Omit<AuthGatewayDrainMeterOptions, "persisted"> & { path: string }) {
		let persisted: string | undefined;
		try {
			persisted = await Bun.file(options.path).text();
		} catch (error) {
			if (!isEnoent(error)) {
				logger.warn("auth-gateway drain state unreadable; measurement restarts", {
					path: options.path,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return new AuthGatewayDrainMeter({ ...options, persisted });
	}

	record(usage: AuthGatewayDrainUsage): void {
		if (usage.credentialId === undefined) return;
		const scopeKey = usage.modelScopeKey;
		if (scopeKey !== undefined && this.#privateScopes && !this.#privateScopes.has(scopeKey)) {
			if (this.#privateScopes.size < MAX_PRIVATE_SCOPES) this.#privateScopes.add(scopeKey);
			else this.#privateScopes = null;
			// An existing quota window can carry the selector before the probe settles.
			for (const win of this.#windows.values()) {
				if (
					win.limitKey === undefined &&
					win.modelId !== undefined &&
					(this.#privateScopes === null || authGatewayDrainMatchKey(win.modelId) === scopeKey)
				) {
					redactWindowModel(win, win.modelId, authGatewayDrainMatchKey(win.limitId));
				}
			}
		}
		const { input, output, cacheRead, cacheWrite } = usage.tokens;
		const costUsd = Number.isFinite(usage.costUsd) && usage.costUsd > 0 ? usage.costUsd : 0;
		const weight = costUsd > 0 ? costUsd : (input + output + cacheRead + cacheWrite) * NOMINAL_USD_PER_TOKEN;
		if (!(weight > 0) || !Number.isFinite(weight)) return;
		let list = this.#pending.get(usage.credentialId);
		if (!list) {
			list = [];
			this.#pending.set(usage.credentialId, list);
		}
		list.push({
			client: usage.source === "owner_probe" ? OWNER_PROBE_CLIENT : (usage.client ?? GATEWAY_CLIENT),
			model: usage.model,
			...(usage.modelScopeKey !== undefined && { modelScopeKey: usage.modelScopeKey }),
			weight,
			costUsd,
			at: usage.at ?? this.#now(),
		});
		if (list.length > PENDING_PER_CREDENTIAL) list.splice(0, list.length - PENDING_PER_CREDENTIAL);
	}

	/** Sample now and every interval after; the timer never keeps the process alive. */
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

	/** Stop sampling and write the final state. */
	async close(): Promise<void> {
		this.stop();
		await this.#sampling;
		this.#save();
		while (this.#writing) await this.#writing;
	}

	/** Take one sample; concurrent calls share it. A failed sample is logged and skipped. */
	sampleNow(): Promise<void> {
		this.#sampling ??= this.#sampleOnce().finally(() => {
			this.#sampling = undefined;
		});
		return this.#sampling;
	}

	async #sampleOnce(): Promise<void> {
		try {
			const reports = await this.#sample();
			if (reports) this.#ingest(reports);
		} catch (error) {
			logger.warn("auth-gateway drain sample failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#ingest(reports: readonly UsageReport[]): void {
		const now = this.#now();
		for (const report of reports) {
			const ids = reportCredentialIds(report);
			if (ids.length === 0) continue;
			const account = `${report.provider}:${ids.join("+")}`;
			const readingAt = report.fetchedAt;
			const previous = this.#accountReadingAt.get(account);
			if (previous !== undefined && readingAt <= previous) continue;
			this.#accountReadingAt.set(account, readingAt);
			const requests = this.#takePending(ids, readingAt);
			for (const limit of report.limits) {
				const fraction = resolveUsedFraction(limit);
				if (fraction === undefined || !Number.isFinite(fraction)) continue;
				const modelId = limit.scope.modelId;
				const scopeKey =
					modelId !== undefined && (this.#privateScopes === null || this.#privateScopes.size > 0)
						? authGatewayDrainMatchKey(modelId)
						: undefined;
				const privateModel =
					scopeKey !== undefined && (this.#privateScopes === null || this.#privateScopes.has(scopeKey));
				const win = this.#window(account, report.provider, ids, limit, privateModel);
				win.sampledAt = now;
				const scoped =
					modelId === undefined
						? requests
						: requests.filter(request =>
								request.modelScopeKey === undefined
									? request.model === modelId
									: request.modelScopeKey === scopeKey,
							);
				observe(win, { at: readingAt, usedPct: fraction * 100, resetsAt: limit.window?.resetsAt }, scoped);
			}
		}
		this.#prune(now);
		this.#save();
	}

	#takePending(ids: readonly number[], until: number): PendingRequest[] {
		const requests: PendingRequest[] = [];
		for (const id of ids) {
			const list = this.#pending.get(id);
			if (!list) continue;
			const later: PendingRequest[] = [];
			for (const request of list) {
				(request.at <= until ? requests : later).push(request);
			}
			if (later.length > 0) this.#pending.set(id, later);
			else this.#pending.delete(id);
		}
		return requests;
	}

	#window(account: string, provider: string, ids: number[], limit: UsageLimit, privateModel: boolean): WindowState {
		const modelId = limit.scope.modelId;
		const limitKey = modelId === undefined ? limit.id : authGatewayDrainMatchKey(limit.id);
		const key = `${account}\0${modelId === undefined ? "all" : "model"}\0${limitKey}`;
		let win = this.#windows.get(key);
		if (!win) {
			win = {
				account,
				provider,
				credentialIds: ids,
				limitId: limit.id,
				label: limit.label,
				modelId: limit.scope.modelId,
				durationMs: limit.window?.durationMs,
				last: undefined,
				sampledAt: 0,
				granularity: DEFAULT_GRANULARITY_PCT,
				cycleStartedAt: undefined,
				baselinePct: 0,
				externalPct: 0,
				clients: new Map(),
				pool: new Map(),
				calibration: new Map(),
			};
			this.#windows.set(key, win);
		}
		if (modelId !== undefined && privateModel) {
			if (win.limitKey === undefined) redactWindowModel(win, modelId, limitKey);
		} else if (win.limitKey === undefined) {
			win.label = limit.label;
		}
		win.durationMs = limit.window?.durationMs ?? win.durationMs;
		return win;
	}

	#prune(now: number): void {
		for (const [key, win] of this.#windows) {
			if (win.sampledAt < now - WINDOW_RETENTION_MS) this.#windows.delete(key);
		}
		const live = new Set([...this.#windows.values()].map(win => win.account));
		for (const account of this.#accountReadingAt.keys()) {
			if (!live.has(account)) this.#accountReadingAt.delete(account);
		}
		for (const [id, list] of this.#pending) {
			const fresh = list.filter(request => request.at >= now - PENDING_MAX_AGE_MS);
			if (fresh.length > 0) this.#pending.set(id, fresh);
			else this.#pending.delete(id);
		}
	}

	report(): AuthGatewayDrainReport {
		const accounts = new Map<string, AuthGatewayDrainAccountReport>();
		const windows = [...this.#windows.values()].sort((a, b) => {
			const left = a.account === b.account ? a.limitId : a.account;
			const right = a.account === b.account ? b.limitId : b.account;
			return left < right ? -1 : left > right ? 1 : 0;
		});
		for (const win of windows) {
			let account = accounts.get(win.account);
			if (!account) {
				account = {
					account: win.account,
					provider: win.provider,
					credentialIds: [...win.credentialIds],
					windows: [],
				};
				accounts.set(win.account, account);
			}
			account.windows.push(windowReport(win));
		}
		return { measureOnly: true, accounts: [...accounts.values()] };
	}

	#save(): void {
		if (this.#path === undefined) return;
		this.#writeText = JSON.stringify(
			serializeDrainState({
				windows: this.#windows,
				pending: this.#pending,
				accountReadingAt: this.#accountReadingAt,
				privateScopes: this.#privateScopes,
			}),
		);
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

/** Provider quota IDs and labels may echo their model scope. */
function redactWindowModel(win: WindowState, modelId: string, limitKey: string): void {
	win.limitKey = limitKey;
	if (modelId) win.limitId = win.limitId.replaceAll(modelId, UNLISTED_PROBE_MODEL_LABEL);
	win.label = UNLISTED_PROBE_MODEL_LABEL;
	win.modelId = UNLISTED_PROBE_MODEL_LABEL;
}

/** Every stored credential row a report covers; merged same-account reports list several. */
function reportCredentialIds(report: UsageReport): number[] {
	const ids = new Set<number>();
	const many = report.metadata?.credentialIds;
	if (Array.isArray(many)) {
		for (const id of many) if (Number.isSafeInteger(id)) ids.add(id as number);
	}
	const one = report.metadata?.credentialId;
	if (Number.isSafeInteger(one)) ids.add(one as number);
	return [...ids].sort((a, b) => a - b);
}

/** Close the interval ending at `cur`; see the module doc. */
function observe(win: WindowState, cur: Reading, requests: readonly PendingRequest[]): void {
	const prev = win.last;
	if (!prev) {
		win.last = cur;
		win.cycleStartedAt = cur.at;
		win.baselinePct = cur.usedPct;
		return;
	}
	// A fractional reading means the provider reports finer than whole percents.
	const step = Math.abs(cur.usedPct - prev.usedPct);
	if (step > 1e-9 && Math.abs(cur.usedPct - Math.round(cur.usedPct)) >= 1e-6) {
		win.granularity = Math.max(MIN_GRANULARITY_PCT, Math.min(win.granularity, step));
	}
	const dropped = cur.usedPct < prev.usedPct - win.granularity / 2;
	const jumped =
		prev.resetsAt !== undefined &&
		cur.resetsAt !== undefined &&
		cur.resetsAt - prev.resetsAt > Math.max(RESET_JITTER_MS, (win.durationMs ?? 0) / 2);
	if (dropped || jumped) {
		const boundary =
			prev.resetsAt !== undefined && prev.resetsAt > prev.at && prev.resetsAt <= cur.at ? prev.resetsAt : undefined;
		win.clients.clear();
		win.pool.clear();
		win.externalPct = 0;
		win.last = cur;
		if (boundary === undefined) {
			win.cycleStartedAt = cur.at;
			win.baselinePct = cur.usedPct;
			return;
		}
		win.cycleStartedAt = boundary;
		win.baselinePct = 0;
		attribute(
			win,
			Math.max(0, cur.usedPct),
			requests.filter(request => request.at > boundary),
		);
		return;
	}
	win.last = { ...cur, usedPct: Math.max(prev.usedPct, cur.usedPct) };
	attribute(win, Math.max(0, cur.usedPct - prev.usedPct), requests);
}

function attribute(win: WindowState, observed: number, requests: readonly PendingRequest[]): void {
	const priorModels = new Set<string>();
	for (const share of win.pool.values()) priorModels.add(share.model);
	const fresh = new Map<string, number>();
	for (const request of requests) {
		const key = `${request.client}\0${request.model}`;
		const share = win.pool.get(key);
		if (share) share.weight += request.weight;
		else win.pool.set(key, { client: request.client, model: request.model, weight: request.weight });
		fresh.set(request.model, (fresh.get(request.model) ?? 0) + request.weight);
		const client = clientCycle(win, request.client);
		client.weight += request.weight;
		client.costUsd += request.costUsd;
		client.requests++;
	}
	const sample = calibrationSample(priorModels, fresh, observed);

	if (win.pool.size === 0) {
		win.externalPct += observed;
		recordSample(win, sample);
		return;
	}
	const rates = poolRates(win, sample);
	let relErrSq = 0;
	for (const rate of rates.values()) relErrSq += rate.relErr ** 2;
	const relErr = Math.sqrt(relErrSq);

	if ([...rates.values()].every(rate => rate.rate !== undefined)) {
		let demand = 0;
		for (const share of win.pool.values()) demand += share.weight * (rates.get(share.model)?.rate ?? 0);
		if (demand > 0) {
			const attributed = Math.min(observed, demand);
			const fraction = attributed / demand;
			for (const share of win.pool.values()) {
				credit(win, share.client, share.weight * (rates.get(share.model)?.rate ?? 0) * fraction, relErr);
				share.weight *= 1 - fraction;
			}
			win.externalPct += observed - attributed;
			// Only rounding can hide predicted drain: carry at most one reading step.
			const carried = demand - attributed;
			const scale = carried > win.granularity ? win.granularity / carried : 1;
			for (const [key, share] of win.pool) {
				share.weight *= scale;
				if (share.weight <= WEIGHT_EPSILON) win.pool.delete(key);
			}
			recordSample(win, sample);
			return;
		}
	}

	if (observed > 0) {
		let total = 0;
		for (const share of win.pool.values()) total += share.weight;
		for (const share of win.pool.values()) credit(win, share.client, (observed * share.weight) / total, relErr);
		win.pool.clear();
	}
	recordSample(win, sample);
}

/** A single-model interval's calibration sample, or `undefined` when traffic was mixed or absent. */
function calibrationSample(
	priorModels: ReadonlySet<string>,
	fresh: ReadonlyMap<string, number>,
	observed: number,
): { model: string; sample: CalibrationSample } | undefined {
	if (fresh.size !== 1) return undefined;
	const [[model, weight]] = fresh;
	for (const prior of priorModels) if (prior !== model) return undefined;
	return { model, sample: [observed, weight] };
}

function recordSample(win: WindowState, entry: { model: string; sample: CalibrationSample } | undefined): void {
	if (!entry) return;
	let samples = win.calibration.get(entry.model);
	if (!samples) {
		samples = [];
		win.calibration.set(entry.model, samples);
	}
	samples.push(entry.sample);
	if (samples.length > CALIBRATION_SAMPLES_RETAINED) samples.splice(0, samples.length - CALIBRATION_SAMPLES_RETAINED);
}

function clientCycle(win: WindowState, client: string): ClientCycle {
	let entry = win.clients.get(client);
	if (!entry) {
		entry = { pct: 0, systematic: 0, weight: 0, costUsd: 0, requests: 0 };
		win.clients.set(client, entry);
	}
	return entry;
}

function credit(win: WindowState, client: string, pct: number, relErr: number): void {
	const entry = clientCycle(win, client);
	entry.pct += pct;
	entry.systematic += pct * relErr;
}

/** Pooled `ΣO / ΣW` after dropping samples clearly above it; no rate until the samples rose one reading step. */
function pooledRate(
	samples: readonly CalibrationSample[],
	granularity: number,
): { rate: number | undefined; steps: number; sumO: number; sumW: number } {
	let sumO = 0;
	let sumW = 0;
	for (const [o, w] of samples) {
		sumO += o;
		sumW += w;
	}
	if (sumW <= 0) return { rate: undefined, steps: 0, sumO: 0, sumW: 0 };
	const pooled = sumO / sumW;
	let trimmedO = 0;
	let trimmedW = 0;
	for (const [o, w] of samples) {
		if (o > granularity + 2 * pooled * w) continue;
		trimmedO += o;
		trimmedW += w;
	}
	if (trimmedW <= 0) {
		trimmedO = sumO;
		trimmedW = sumW;
	}
	const steps = trimmedO / granularity;
	return { rate: steps < 1 ? undefined : trimmedO / trimmedW, steps, sumO: trimmedO, sumW: trimmedW };
}

/**
 * One model's rate in `win`. `current`, the interval being attributed, joins the
 * rate so a tick is never explained by a rate that has not seen it yet; the
 * calibration state and relative error come from earlier samples only, since an
 * interval cannot vouch for its own split.
 */
function learnedRate(win: WindowState, model: string, current?: CalibrationSample): ModelRate {
	const history = win.calibration.get(model) ?? [];
	const learned = pooledRate(history, win.granularity);
	const withCurrent = current ? pooledRate([...history, current], win.granularity) : learned;
	if (withCurrent.rate === undefined) {
		return { rate: undefined, relErr: 1, state: "uncalibrated", samples: history.length, sumO: 0, sumW: 0 };
	}
	const calibrated = learned.rate !== undefined;
	return {
		rate: withCurrent.rate,
		relErr: calibrated ? Math.min(1, 1 / Math.sqrt(learned.steps)) : 1,
		state: !calibrated ? "uncalibrated" : learned.steps >= CALIBRATED_STEPS ? "calibrated" : "learning",
		samples: history.length,
		sumO: withCurrent.sumO,
		sumW: withCurrent.sumW,
	};
}

/**
 * Rates for every model in the pool. A model without one borrows the pooled
 * rate of the window's other models (the cost-proportional prior) at full
 * relative error; with none learned it stays without a rate.
 */
function poolRates(win: WindowState, current?: { model: string; sample: CalibrationSample }): Map<string, ModelRate> {
	const rateOf = (model: string): ModelRate =>
		learnedRate(win, model, current?.model === model ? current.sample : undefined);
	const rates = new Map<string, ModelRate>();
	for (const share of win.pool.values()) {
		if (!rates.has(share.model)) rates.set(share.model, rateOf(share.model));
	}
	let priorO = 0;
	let priorW = 0;
	for (const model of win.calibration.keys()) {
		const rate = rates.get(model) ?? rateOf(model);
		if (rate.rate === undefined) continue;
		priorO += rate.sumO;
		priorW += rate.sumW;
	}
	if (priorW > 0) {
		for (const [model, rate] of rates) {
			if (rate.rate === undefined) rates.set(model, { ...rate, rate: priorO / priorW, relErr: 1 });
		}
	}
	return rates;
}

function windowReport(win: WindowState): AuthGatewayDrainWindowReport {
	const rates = poolRates(win);
	const carriedBy = new Map<string, number>();
	let carriedPct = 0;
	for (const share of win.pool.values()) {
		const rate = rates.get(share.model)?.rate;
		if (rate === undefined) continue;
		const carried = share.weight * rate;
		carriedBy.set(share.client, (carriedBy.get(share.client) ?? 0) + carried);
		carriedPct += carried;
	}
	let totalWeight = 0;
	let systematic = 0;
	for (const entry of win.clients.values()) {
		totalWeight += entry.weight;
		systematic += entry.systematic;
	}
	const clients: AuthGatewayDrainClientShare[] = [];
	for (const [client, entry] of win.clients) {
		const share = totalWeight > 0 ? entry.weight / totalWeight : 0;
		clients.push({
			client: client === GATEWAY_CLIENT || client === OWNER_PROBE_CLIENT ? null : client,
			...(client === OWNER_PROBE_CLIENT ? { source: "owner_probe" as const } : {}),
			attributedPct: entry.pct,
			uncertaintyPct: entry.systematic + win.granularity * share + (carriedBy.get(client) ?? 0),
			estimatedUsd: entry.costUsd,
			requests: entry.requests,
		});
	}
	clients.sort((a, b) => b.attributedPct - a.attributedPct);
	const models = new Set([...win.calibration.keys(), ...rates.keys()]);
	return {
		limitId: win.limitId,
		label: win.label,
		modelId: win.modelId,
		resetsAt: win.last?.resetsAt,
		usedPct: win.last?.usedPct,
		readingAt: win.last?.at,
		lastSampleAt: win.sampledAt,
		granularityPct: win.granularity,
		cycleStartedAt: win.cycleStartedAt,
		unmeasuredPct: win.baselinePct,
		clients,
		externalPct: win.externalPct,
		externalUncertaintyPct: systematic + win.granularity,
		carriedPct,
		models: [...models].sort().map(model => {
			const rate = learnedRate(win, model);
			return {
				model,
				state: rate.state,
				ratePctPerUsd: rate.rate,
				relativeError: rate.relErr,
				samples: rate.samples,
			};
		}),
	};
}

// ─── Persistence ─────────────────────────────────────────────────────────────

function serializeDrainState(state: DrainState): unknown {
	return {
		version: DRAIN_FILE_VERSION,
		windows: [...state.windows.values()].map(win => ({
			account: win.account,
			provider: win.provider,
			credentialIds: win.credentialIds,
			limitId: win.limitId,
			limitKey: win.limitKey,
			label: win.label,
			modelId: win.modelId ?? null,
			durationMs: win.durationMs ?? null,
			last: win.last ? { at: win.last.at, usedPct: win.last.usedPct, resetsAt: win.last.resetsAt ?? null } : null,
			sampledAt: win.sampledAt,
			granularityPct: win.granularity,
			cycleStartedAt: win.cycleStartedAt ?? null,
			baselinePct: win.baselinePct,
			externalPct: win.externalPct,
			clients: [...win.clients].map(([client, entry]) => ({ client, ...entry })),
			pool: [...win.pool.values()],
			calibration: [...win.calibration].map(([model, samples]) => ({ model, samples })),
		})),
		pending: [...state.pending].map(([credentialId, requests]) => ({ credentialId, requests })),
		accountReadingAt: [...state.accountReadingAt].map(([account, at]) => ({ account, at })),
		privateScopes: state.privateScopes === null ? null : [...state.privateScopes],
	};
}

function fail(field: string, expected: string): never {
	throw new Error(`${field} is not ${expected}`);
}

function num(value: unknown, field: string): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fail(field, "a finite number");
}

function amount(value: unknown, field: string): number {
	const parsed = num(value, field);
	return parsed >= 0 ? parsed : fail(field, "non-negative");
}

function optionalNum(value: unknown, field: string): number | undefined {
	return value === null || value === undefined ? undefined : num(value, field);
}

function str(value: unknown, field: string): string {
	return typeof value === "string" ? value : fail(field, "a string");
}

function optionalStr(value: unknown, field: string): string | undefined {
	return value === null || value === undefined ? undefined : str(value, field);
}

function list(value: unknown, field: string): unknown[] {
	return Array.isArray(value) ? value : fail(field, "an array");
}

function obj(value: unknown, field: string): Record<string, unknown> {
	return isRecord(value) ? value : fail(field, "an object");
}

function parseDrainFile(text: string): DrainState {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("not valid JSON");
	}
	const root = obj(value, "file");
	if (root.version !== DRAIN_FILE_VERSION) fail("version", String(DRAIN_FILE_VERSION));
	const windows = new Map<string, WindowState>();
	list(root.windows, "windows").forEach((raw, index) => {
		const at = `windows[${index}]`;
		const entry = obj(raw, at);
		const last = entry.last === null ? undefined : obj(entry.last, `${at}.last`);
		const win: WindowState = {
			account: str(entry.account, `${at}.account`),
			provider: str(entry.provider, `${at}.provider`),
			credentialIds: list(entry.credentialIds, `${at}.credentialIds`).map((id, i) =>
				Number.isSafeInteger(id) ? (id as number) : fail(`${at}.credentialIds[${i}]`, "an integer"),
			),
			limitId: str(entry.limitId, `${at}.limitId`),
			limitKey: optionalStr(entry.limitKey, `${at}.limitKey`),
			label: str(entry.label, `${at}.label`),
			modelId: optionalStr(entry.modelId, `${at}.modelId`),
			durationMs: optionalNum(entry.durationMs, `${at}.durationMs`),
			last: last && {
				at: num(last.at, `${at}.last.at`),
				usedPct: num(last.usedPct, `${at}.last.usedPct`),
				resetsAt: optionalNum(last.resetsAt, `${at}.last.resetsAt`),
			},
			sampledAt: num(entry.sampledAt, `${at}.sampledAt`),
			granularity: Math.max(MIN_GRANULARITY_PCT, amount(entry.granularityPct, `${at}.granularityPct`)),
			cycleStartedAt: optionalNum(entry.cycleStartedAt, `${at}.cycleStartedAt`),
			baselinePct: num(entry.baselinePct, `${at}.baselinePct`),
			externalPct: amount(entry.externalPct, `${at}.externalPct`),
			clients: new Map(),
			pool: new Map(),
			calibration: new Map(),
		};
		list(entry.clients, `${at}.clients`).forEach((rawClient, i) => {
			const field = `${at}.clients[${i}]`;
			const client = obj(rawClient, field);
			win.clients.set(str(client.client, `${field}.client`), {
				pct: amount(client.pct, `${field}.pct`),
				systematic: amount(client.systematic, `${field}.systematic`),
				weight: amount(client.weight, `${field}.weight`),
				costUsd: amount(client.costUsd, `${field}.costUsd`),
				requests: amount(client.requests, `${field}.requests`),
			});
		});
		list(entry.pool, `${at}.pool`).forEach((rawShare, i) => {
			const field = `${at}.pool[${i}]`;
			const share = obj(rawShare, field);
			const client = str(share.client, `${field}.client`);
			const model = str(share.model, `${field}.model`);
			win.pool.set(`${client}\0${model}`, { client, model, weight: amount(share.weight, `${field}.weight`) });
		});
		list(entry.calibration, `${at}.calibration`).forEach((rawModel, i) => {
			const field = `${at}.calibration[${i}]`;
			const model = obj(rawModel, field);
			const samples = list(model.samples, `${field}.samples`).map((rawSample, j): CalibrationSample => {
				const pair = list(rawSample, `${field}.samples[${j}]`);
				return [amount(pair[0], `${field}.samples[${j}][0]`), amount(pair[1], `${field}.samples[${j}][1]`)];
			});
			win.calibration.set(str(model.model, `${field}.model`), samples);
		});
		const limitKey =
			win.limitKey ?? (win.modelId === undefined ? win.limitId : authGatewayDrainMatchKey(win.limitId));
		windows.set(`${win.account}\0${win.modelId === undefined ? "all" : "model"}\0${limitKey}`, win);
	});
	const pending = new Map<number, PendingRequest[]>();
	list(root.pending, "pending").forEach((raw, index) => {
		const at = `pending[${index}]`;
		const entry = obj(raw, at);
		const id = Number.isSafeInteger(entry.credentialId)
			? (entry.credentialId as number)
			: fail(`${at}.credentialId`, "an integer");
		pending.set(
			id,
			list(entry.requests, `${at}.requests`).map((rawRequest, i) => {
				const field = `${at}.requests[${i}]`;
				const request = obj(rawRequest, field);
				return {
					client: str(request.client, `${field}.client`),
					model: str(request.model, `${field}.model`),
					modelScopeKey: optionalStr(request.modelScopeKey, `${field}.modelScopeKey`),
					weight: amount(request.weight, `${field}.weight`),
					costUsd: amount(request.costUsd, `${field}.costUsd`),
					at: num(request.at, `${field}.at`),
				};
			}),
		);
	});
	const accountReadingAt = new Map<string, number>();
	list(root.accountReadingAt, "accountReadingAt").forEach((raw, index) => {
		const entry = obj(raw, `accountReadingAt[${index}]`);
		accountReadingAt.set(
			str(entry.account, `accountReadingAt[${index}].account`),
			num(entry.at, `accountReadingAt[${index}].at`),
		);
	});
	const scopeKeys = root.privateScopes === null ? null : list(root.privateScopes ?? [], "privateScopes");
	const privateScopes =
		scopeKeys === null || scopeKeys.length > MAX_PRIVATE_SCOPES
			? null
			: new Set(scopeKeys.map((key, i) => str(key, `privateScopes[${i}]`)));
	if (privateScopes === null) {
		for (const win of windows.values()) {
			if (win.limitKey === undefined && win.modelId !== undefined) {
				redactWindowModel(win, win.modelId, authGatewayDrainMatchKey(win.limitId));
			}
		}
	}
	return { windows, pending, accountReadingAt, privateScopes };
}
