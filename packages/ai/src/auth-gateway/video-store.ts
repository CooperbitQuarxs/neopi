import type { Database } from "bun:sqlite";
import type { AuthGatewayPriceDisposition } from "./clients";

/** A job can outlive its public reference. Only unverifiable polls have a retry cutoff. */
const REFERENCE_LIFETIME_MS = 86_400_000;
const UNAVAILABLE_GRACE_MS = 86_400_000;
const MAX_JOBS_PER_KEY = 64;
const MAX_JOBS = 4096;
const BATCH_SIZE = 16;

export interface GatewayVideoBinding {
	credentialId: number | null;
	fingerprint: string;
}

export interface GatewayVideoSubmission extends GatewayVideoBinding {
	principal: string;
	memberId: string | null;
	keyName: string | null;
	capName: string | null;
	requestId: string;
	provider: string;
	modelId: string;
	listedModel: string | null;
	priceDisposition: AuthGatewayPriceDisposition;
	baseUrl: string;
}

export interface GatewayTrackedVideo extends GatewayVideoSubmission {
	id: string;
	upstreamId: string;
	expiresAt: number;
	state: "polling" | "debit" | "done" | "unreconciled";
	billedUsd: number | null;
	observedAt: number | null;
}

type VideoIssue = "acknowledgment_unknown" | "credential_unavailable" | "poll_failed";

/** Server-held ownership and the recoverable outbox of deferred debits. Contains no bearer tokens. */
export class AuthGatewayVideoStore {
	constructor(readonly db: Database) {
		db.run(`CREATE TABLE IF NOT EXISTS gateway_video_jobs (
			id TEXT PRIMARY KEY, principal TEXT NOT NULL, memberId TEXT, keyName TEXT, capName TEXT, requestId TEXT NOT NULL,
			provider TEXT NOT NULL, modelId TEXT NOT NULL, listedModel TEXT, priceDisposition TEXT NOT NULL,
			baseUrl TEXT NOT NULL, credentialId INTEGER, fingerprint TEXT NOT NULL,
			upstreamId TEXT, expiresAt INTEGER NOT NULL, dueAt INTEGER NOT NULL, at INTEGER NOT NULL,
			state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','polling','debit','done','unreconciled')),
			issue TEXT, billedUsd REAL, observedAt INTEGER
		) STRICT`);
		db.run("CREATE INDEX IF NOT EXISTS gateway_video_due ON gateway_video_jobs (state, dueAt)");
		db.run("CREATE INDEX IF NOT EXISTS gateway_video_principal ON gateway_video_jobs (principal)");
		db.run(
			"CREATE UNIQUE INDEX IF NOT EXISTS gateway_video_upstream ON gateway_video_jobs (provider, baseUrl, fingerprint, upstreamId)",
		);
		db.run("CREATE INDEX IF NOT EXISTS gateway_video_cap ON gateway_video_jobs (capName, state)");
	}

	/** A process that died during submission cannot prove the POST was rejected. */
	recoverSubmissions(): void {
		this.db.run(
			"UPDATE gateway_video_jobs SET state = 'unreconciled', issue = 'acknowledgment_unknown' WHERE state = 'dispatched'",
		);
		this.db.run("DELETE FROM gateway_video_jobs WHERE state = 'reserved'");
	}

	reserve(job: GatewayVideoSubmission, now: number): string | undefined {
		const id = crypto.randomUUID();
		const result = this.db
			.query(`INSERT INTO gateway_video_jobs
			(id, principal, memberId, keyName, capName, requestId, provider, modelId, listedModel, priceDisposition,
			 baseUrl, credentialId, fingerprint, expiresAt, dueAt, at, state)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved'
			WHERE (SELECT count(*) FROM gateway_video_jobs) < ?
			AND (SELECT count(*) FROM gateway_video_jobs WHERE principal = ?) < ?`)
			.run(
				id,
				job.principal,
				job.memberId,
				job.keyName,
				job.capName,
				job.requestId,
				job.provider,
				job.modelId,
				job.listedModel,
				job.priceDisposition,
				job.baseUrl,
				job.credentialId,
				job.fingerprint,
				now + REFERENCE_LIFETIME_MS,
				now,
				now,
				MAX_JOBS,
				job.principal,
				MAX_JOBS_PER_KEY,
			);
		return result.changes > 0 ? id : undefined;
	}

	dispatch(id: string): void {
		this.db.query("UPDATE gateway_video_jobs SET state = 'dispatched' WHERE id = ? AND state = 'reserved'").run(id);
	}

	accept(id: string, upstreamId: string, dueAt: number): void {
		this.db
			.query(
				"UPDATE gateway_video_jobs SET upstreamId = ?, dueAt = ?, state = 'polling' WHERE id = ? AND state = 'dispatched'",
			)
			.run(upstreamId, dueAt, id);
	}

	endSubmission(id: string, confirmedRejected: boolean): void {
		if (confirmedRejected) {
			this.db.query("DELETE FROM gateway_video_jobs WHERE id = ? AND state IN ('reserved','dispatched')").run(id);
			return;
		}
		this.db.query("DELETE FROM gateway_video_jobs WHERE id = ? AND state = 'reserved'").run(id);
		this.db
			.query(
				"UPDATE gateway_video_jobs SET state = 'unreconciled', issue = 'acknowledgment_unknown' WHERE id = ? AND state = 'dispatched'",
			)
			.run(id);
	}

	lookup(id: string, principal: string, now: number): GatewayTrackedVideo | undefined {
		return (
			this.db
				.query<GatewayTrackedVideo, [string, string, number]>(`SELECT * FROM gateway_video_jobs
			WHERE id = ? AND principal = ? AND expiresAt > ? AND upstreamId IS NOT NULL`)
				.get(id, principal, now) ?? undefined
		);
	}

	ready(now: number): GatewayTrackedVideo[] {
		return this.db
			.query<GatewayTrackedVideo, [number, number]>(`SELECT * FROM gateway_video_jobs
			WHERE state IN ('polling', 'debit') AND dueAt <= ? ORDER BY dueAt LIMIT ?`)
			.all(now, BATCH_SIZE);
	}

	stage(id: string, billedUsd: number, observedAt: number): boolean {
		return (
			this.db
				.query(`UPDATE gateway_video_jobs SET billedUsd = ?, observedAt = ?, state = 'debit', issue = NULL
			WHERE id = ? AND state IN ('polling','unreconciled')`)
				.run(billedUsd, observedAt, id).changes > 0
		);
	}

	finish(id: string, state: "polling" | "debit" | "unreconciled"): boolean {
		return (
			this.db
				.query("UPDATE gateway_video_jobs SET state = 'done', issue = NULL WHERE id = ? AND state = ?")
				.run(id, state).changes > 0
		);
	}

	postpone(id: string, dueAt: number): void {
		this.db.query("UPDATE gateway_video_jobs SET dueAt = ? WHERE id = ?").run(dueAt, id);
	}

	pollIssue(job: GatewayTrackedVideo, issue: Exclude<VideoIssue, "acknowledgment_unknown"> | null, now: number): void {
		const state = issue && now >= job.expiresAt + UNAVAILABLE_GRACE_MS ? "unreconciled" : "polling";
		this.db
			.query("UPDATE gateway_video_jobs SET issue = ?, state = ? WHERE id = ? AND state = 'polling'")
			.run(issue, state, job.id);
	}

	unreconciled({ requestId, model, key }: { requestId?: string; model?: string; key?: string }) {
		return this.db
			.query<
				{ requestId: string; at: number; key: string | null; model: string | null; reason: VideoIssue },
				[string | null, string | null, string | null]
			>(`SELECT requestId, at, keyName AS key, listedModel AS model, issue AS reason
			FROM gateway_video_jobs WHERE issue IS NOT NULL AND (?1 IS NULL OR requestId = ?1)
			AND (?2 IS NULL OR listedModel = ?2) AND (?3 IS NULL OR keyName = ?3) ORDER BY rowid DESC LIMIT 50`)
			.all(requestId ?? null, model ?? null, key ?? null);
	}

	pendingMembers(): string[] {
		return this.db
			.query<{ memberId: string }, []>(`SELECT DISTINCT memberId FROM gateway_video_jobs
			WHERE memberId IS NOT NULL AND state IN ('reserved','dispatched','polling','debit')`)
			.all()
			.map(row => row.memberId);
	}

	pendingDebits(): Set<string> {
		return new Set(
			this.db
				.query<{ id: string }, []>("SELECT id FROM gateway_video_jobs WHERE state = 'debit'")
				.all()
				.map(row => row.id),
		);
	}

	/** A restarted gateway must not admit on stale spend while a known debit is pending. */
	blocksCap(name: string): boolean {
		return (
			this.db.query("SELECT 1 FROM gateway_video_jobs WHERE capName = ? AND state = 'debit' LIMIT 1").get(name) !==
			null
		);
	}

	expire(now: number): void {
		this.db.query("DELETE FROM gateway_video_jobs WHERE expiresAt <= ? AND state = 'done'").run(now);
	}
}
