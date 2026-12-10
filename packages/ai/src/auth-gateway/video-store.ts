import type { Database } from "bun:sqlite";

/** A reference can be used for 24 hours. Pending work is not discarded merely because its reference expired. */
const REFERENCE_LIFETIME_MS = 86_400_000;
const MAX_JOBS_PER_KEY = 64;
const MAX_JOBS = 4096;
const BATCH_SIZE = 16;

export interface GatewayVideoBinding {
	credentialId: number | null;
	fingerprint: string;
}

export interface GatewayVideoSubmission extends GatewayVideoBinding {
	memberId: string | null;
	keyName: string | null;
	capName: string | null;
	provider: string;
	modelId: string;
	baseUrlHash: string;
}

export interface GatewayTrackedVideo extends GatewayVideoSubmission {
	id: string;
	upstreamId: string;
	expiresAt: number;
	state: "polling" | "debit" | "done";
	billedUsd: number | null;
	observedAt: number | null;
}

/** Server-held ownership and the recoverable outbox of deferred debits. Contains no bearer tokens. */
export class AuthGatewayVideoStore {
	constructor(readonly db: Database) {
		db.run(`CREATE TABLE IF NOT EXISTS gateway_video_jobs (
			id TEXT PRIMARY KEY, memberId TEXT, keyName TEXT, capName TEXT,
			provider TEXT NOT NULL, modelId TEXT NOT NULL, baseUrlHash TEXT NOT NULL,
			credentialId INTEGER, fingerprint TEXT NOT NULL,
			upstreamId TEXT, expiresAt INTEGER NOT NULL, dueAt INTEGER NOT NULL,
			state TEXT NOT NULL CHECK(state IN ('submitting','polling','debit','done')),
			billedUsd REAL, observedAt INTEGER
		) STRICT`);
		db.run("CREATE INDEX IF NOT EXISTS gateway_video_due ON gateway_video_jobs (state, dueAt)");
		db.run("CREATE INDEX IF NOT EXISTS gateway_video_member ON gateway_video_jobs (memberId)");
		db.run(
			"CREATE UNIQUE INDEX IF NOT EXISTS gateway_video_upstream ON gateway_video_jobs (provider, baseUrlHash, fingerprint, upstreamId)",
		);
		db.run("CREATE INDEX IF NOT EXISTS gateway_video_cap ON gateway_video_jobs (capName, state)");
	}

	reserve(job: GatewayVideoSubmission, now: number): string | undefined {
		const id = crypto.randomUUID();
		const result = this.db
			.query(`INSERT INTO gateway_video_jobs
			(id, memberId, keyName, capName, provider, modelId, baseUrlHash, credentialId, fingerprint, expiresAt, dueAt, state)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitting'
			WHERE (SELECT count(*) FROM gateway_video_jobs) < ?
			AND (SELECT count(*) FROM gateway_video_jobs WHERE memberId IS ?) < ?`)
			.run(
				id,
				job.memberId,
				job.keyName,
				job.capName,
				job.provider,
				job.modelId,
				job.baseUrlHash,
				job.credentialId,
				job.fingerprint,
				now + REFERENCE_LIFETIME_MS,
				now,
				MAX_JOBS,
				job.memberId,
				MAX_JOBS_PER_KEY,
			);
		return result.changes > 0 ? id : undefined;
	}

	accept(id: string, upstreamId: string, dueAt: number): void {
		this.db
			.query(
				"UPDATE gateway_video_jobs SET upstreamId = ?, dueAt = ?, state = 'polling' WHERE id = ? AND state = 'submitting'",
			)
			.run(upstreamId, dueAt, id);
	}

	abandon(id: string): void {
		this.db.query("DELETE FROM gateway_video_jobs WHERE id = ? AND state = 'submitting'").run(id);
	}

	lookup(id: string, memberId: string | null, now: number): GatewayTrackedVideo | undefined {
		return (
			this.db
				.query<GatewayTrackedVideo, [string, string | null, number]>(`SELECT * FROM gateway_video_jobs
			WHERE id = ? AND memberId IS ? AND expiresAt > ? AND state != 'submitting'`)
				.get(id, memberId, now) ?? undefined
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
				.query(`UPDATE gateway_video_jobs SET billedUsd = ?, observedAt = ?, state = 'debit'
			WHERE id = ? AND state = 'polling'`)
				.run(billedUsd, observedAt, id).changes > 0
		);
	}

	finish(id: string, state: "polling" | "debit"): boolean {
		return (
			this.db.query("UPDATE gateway_video_jobs SET state = 'done' WHERE id = ? AND state = ?").run(id, state)
				.changes > 0
		);
	}

	postpone(id: string, dueAt: number): void {
		this.db.query("UPDATE gateway_video_jobs SET dueAt = ? WHERE id = ?").run(dueAt, id);
	}

	pendingMembers(): string[] {
		return this.db
			.query<{ memberId: string }, []>(`SELECT DISTINCT memberId FROM gateway_video_jobs
			WHERE memberId IS NOT NULL AND state != 'done'`)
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
		this.db.query("DELETE FROM gateway_video_jobs WHERE expiresAt <= ? AND state IN ('submitting','done')").run(now);
	}
}
