import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { logger } from "@oh-my-pi/pi-utils";
import { fingerprintCredential } from "../auth/credential-binding";
import type { Api, Model, Usage } from "../types";
import { deterministicUuid } from "../utils/deterministic-id";
import { pollVideo } from "../video";
import type { VideoJob } from "../video/types";
import { type AuthGatewayActivity, AuthGatewayActivityRequest } from "./activity";
import { type AuthGatewayClientScope, hashAuthGatewayToken } from "./clients";
import {
	type AuthGatewayRouteOptions,
	type GatewayResolvedApiKey,
	buildGatewayApiKeyResolver,
	recordGatewayUsage,
	resolveGatewayApiKey,
	resolvePinnedGatewayApiKey,
} from "./dispatch";
import { resolveClientIdentity } from "./http";
import type { AuthGatewaySpendLedger } from "./spend";
import type { GatewayTrackedVideo, GatewayVideoBinding } from "./video-store";

const POLL_INTERVAL_MS = 5_000;
const VIDEO_REQUEST_TIMEOUT_MS = 30_000;
const BACKGROUND_ROUTE = "/v1/videos/:id (settlement)";

export function videoSessionId(model: Model<Api>): string {
	return deterministicUuid(`video\0${model.provider}/${model.id}`);
}

/** Capture the previously admitted credential, not whatever a later lookup would select. */
export function bindVideoCredential(
	opts: AuthGatewayRouteOptions,
	model: Model<Api>,
	key: GatewayResolvedApiKey,
): GatewayVideoBinding | undefined {
	if (key.credentialPin) return { credentialId: key.credentialPin.id, fingerprint: key.credentialPin.fingerprint };
	if (key.credentialId === undefined) {
		return { credentialId: null, fingerprint: hashAuthGatewayToken(key.apiKey) };
	}
	const row = opts.storage.credentials.list(model.provider).find(row => row.id === key.credentialId);
	if (!row || (row.credential.type === "oauth" && row.credential.access !== (key.oauthAccess ?? key.apiKey)))
		return undefined;
	const fingerprint = fingerprintCredential(row, key.apiKey);
	return fingerprint === undefined ? undefined : { credentialId: key.credentialId, fingerprint };
}

/** Submit and poll without rotating away from the job's bound upstream account. */
export function videoCallOptions(
	opts: AuthGatewayRouteOptions,
	model: Model<Api>,
	key: GatewayResolvedApiKey,
	signal: AbortSignal,
	peer: string,
) {
	return {
		apiKey: key.credentialPin
			? buildGatewayApiKeyResolver(opts, model, videoSessionId(model), key, signal, "video", peer)
			: key.apiKey,
		fetch: opts.fetch,
		signal,
	};
}

/** Reconstruct poll transport from the accepted submission, not current admission policy. */
function recordedVideoModel(job: GatewayTrackedVideo): Model<Api> {
	return {
		...buildModel({
			api: "openrouter-video",
			provider: job.provider,
			id: job.modelId,
			name: job.modelId,
			baseUrl: job.baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		}),
		baseUrl: job.baseUrl,
	};
}

export class AuthGatewayVideoTracker {
	readonly #controller = new AbortController();
	readonly #submissions = new Set<Promise<VideoJob>>();
	#acceptingSubmissions = true;
	readonly #settling = new Map<string, Promise<void>>();
	#activeMembers: ReadonlySet<string> | undefined;
	#timer: NodeJS.Timeout | undefined;
	#sweep: Promise<void> | undefined;

	constructor(
		readonly host: AuthGatewayRouteOptions,
		readonly activity: AuthGatewayActivity,
		readonly ledger: AuthGatewaySpendLedger,
		readonly interval = POLL_INTERVAL_MS,
	) {}

	get jobs() {
		return this.activity.videoJobs;
	}

	submit(run: (signal: AbortSignal) => Promise<VideoJob>): Promise<VideoJob> | undefined {
		if (!this.#acceptingSubmissions) return undefined;
		const task = run(AbortSignal.timeout(VIDEO_REQUEST_TIMEOUT_MS));
		this.#submissions.add(task);
		const remove = () => this.#submissions.delete(task);
		void task.then(remove, remove);
		return task;
	}

	async drainSubmissions(): Promise<void> {
		this.#acceptingSubmissions = false;
		await Promise.allSettled(this.#submissions);
	}

	start(track?: (task: Promise<void>) => void): void {
		this.jobs.recoverSubmissions();
		this.#timer = setInterval(() => {
			if (this.#sweep) return;
			const sweep = this.#run()
				.catch(() => logger.warn("auth-gateway video reconciliation could not complete"))
				.finally(() => {
					this.#sweep = undefined;
				});
			this.#sweep = sweep;
			track?.(sweep);
		}, this.interval);
		this.#timer.unref();
	}

	stop(): Promise<void> | undefined {
		clearInterval(this.#timer);
		this.#controller.abort();
		return this.#sweep;
	}

	setActiveMembers(members: ReadonlySet<string>): void {
		this.#activeMembers = members;
		this.#pruneMemberSpend();
	}

	resolveModel(job: GatewayTrackedVideo, resolve = this.host.resolveModel): Model<Api> | undefined {
		const model = resolve(`${job.provider}/${job.modelId}`);
		return model?.api === "openrouter-video" &&
			model.provider === job.provider &&
			model.id === job.modelId &&
			model.baseUrl === job.baseUrl
			? model
			: undefined;
	}

	async credential(
		job: GatewayTrackedVideo,
		model: Model<Api>,
		signal: AbortSignal,
		client?: AuthGatewayClientScope,
	): Promise<GatewayResolvedApiKey | undefined> {
		if (job.credentialId !== null) {
			await this.host.storage.credentials.revalidate();
			if (
				client &&
				!client.allowsCredential(
					model.provider,
					this.host.storage.credentials.list(model.provider).find(row => row.id === job.credentialId),
				)
			)
				return undefined;
			return resolvePinnedGatewayApiKey(this.host.storage, model, videoSessionId(model), signal, {
				id: job.credentialId,
				fingerprint: job.fingerprint,
			});
		}
		if (client && !client.allowsCredential(model.provider, undefined)) return undefined;
		const key = await resolveGatewayApiKey(this.host, model, videoSessionId(model), signal, "video-reconciliation");
		return "status" in key || key.credentialId !== undefined || hashAuthGatewayToken(key.apiKey) !== job.fingerprint
			? undefined
			: key;
	}

	async observe(
		job: GatewayTrackedVideo,
		result: VideoJob,
		model: Model<Api>,
		trace?: AuthGatewayActivityRequest,
	): Promise<void> {
		if (job.state === "done") return;
		if (
			result.status === "pending" ||
			result.status === "queued" ||
			result.status === "in_progress" ||
			result.status === "processing"
		)
			return;
		const billedUsd = result.usage?.billedUsd;
		if (billedUsd !== undefined) {
			const observedAt = Date.now();
			if (this.jobs.stage(job.id, billedUsd, observedAt)) {
				await this.#reconcile({ ...job, state: "debit", billedUsd, observedAt }, model, trace);
			}
		} else if ((job.state === "polling" || job.state === "unreconciled") && this.jobs.finish(job.id, job.state)) {
			this.#pruneMemberSpend();
		}
	}

	async #run(): Promise<void> {
		const now = Date.now();
		this.jobs.expire(now);
		this.ledger.expireDelayed(now, this.jobs.pendingDebits());
		for (const job of this.jobs.ready(now)) {
			if (this.#controller.signal.aborted) return;
			this.jobs.postpone(job.id, Date.now() + this.interval);
			try {
				const model = recordedVideoModel(job);
				if (job.state === "debit") {
					await this.#reconcile(job, model);
					continue;
				}
				const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(VIDEO_REQUEST_TIMEOUT_MS)]);
				const key = this.host.excludeProviders?.has(job.provider)
					? undefined
					: await this.credential(job, model, signal);
				if (this.#controller.signal.aborted) break;
				if (!key) {
					this.jobs.pollIssue(job, "credential_unavailable", Date.now());
					continue;
				}
				const trace = this.#trace(job);
				const options = videoCallOptions(this.host, model, key, signal, "video-reconciliation");
				options.fetch = trace.wrapFetch(options.fetch ?? fetch);
				const result = await pollVideo(model, job.upstreamId, options);
				this.jobs.pollIssue(job, null, Date.now());
				await this.observe(job, result, model, trace);
			} catch {
				if (!this.#controller.signal.aborted) {
					this.jobs.pollIssue(job, "poll_failed", Date.now());
					logger.warn("auth-gateway video settlement remains pending");
				}
			}
		}
		this.#pruneMemberSpend();
	}

	#trace(job: GatewayTrackedVideo): AuthGatewayActivityRequest {
		const trace = new AuthGatewayActivityRequest(this.activity, BACKGROUND_ROUTE, job.memberId, job.keyName);
		trace.selectRecordedModel(job.provider, job.listedModel, job.priceDisposition);
		return trace;
	}

	async #reconcile(
		job: GatewayTrackedVideo,
		model: Model<Api>,
		requestTrace?: AuthGatewayActivityRequest,
	): Promise<void> {
		const existing = this.#settling.get(job.id);
		if (existing) return existing;
		const billedUsd = job.billedUsd;
		const at = job.observedAt;
		if (billedUsd === null || at === null) throw new Error("Invalid staged video settlement");
		const charge = { estimatedInputUsd: 0, estimatedOutputUsd: 0, billedUsd };
		const pending = (async () => {
			await this.ledger.settleDelayed(job, job.capName ?? undefined, job.memberId ?? undefined, charge, at);
			if (!this.jobs.finish(job.id, "debit")) return;
			const trace = requestTrace ?? this.#trace(job);
			const usage: Usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				billedUsd,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: billedUsd },
			};
			trace.bill(billedUsd);
			if (trace.route === BACKGROUND_ROUTE) trace.finish(200);
			recordGatewayUsage(
				{ storage: this.host.storage, drain: this.host.drain },
				model,
				resolveClientIdentity(new Headers()),
				usage,
				{
					at,
					credentialId: job.credentialId ?? undefined,
					clientName: job.keyName ?? undefined,
				},
			);
			this.#pruneMemberSpend();
		})().finally(() => this.#settling.delete(job.id));
		this.#settling.set(job.id, pending);
		return pending;
	}

	#pruneMemberSpend(): void {
		if (this.#activeMembers)
			this.ledger.trackMembers(new Set([...this.#activeMembers, ...this.jobs.pendingMembers()]));
	}
}
