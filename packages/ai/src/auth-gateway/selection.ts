import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { NO_AUTH_SENTINEL, type ResolvedApiKey } from "../auth-retry";
import type { GatewayPoolDecision, GatewayPoolOptions, GatewayResetPlan } from "../auth/rank";
import type { StoredAuthCredential } from "../auth/types";
import type { Api, Model } from "../types";
import { hashAuthGatewayToken } from "./clients";
import type { AuthGatewayDrainForecast } from "./drain";

/** The host owns consent and the account-scoped executor. No request can supply either. */
export interface AuthGatewaySelectionPolicy {
	planReset?: (
		model: Model<Api>,
		...args: Parameters<NonNullable<GatewayPoolOptions["planReset"]>>
	) => GatewayResetPlan | undefined;
	redeemReset?: (
		model: Model<Api>,
		row: StoredAuthCredential,
		plan: GatewayResetPlan,
		signal: AbortSignal,
	) => Promise<"redeemed" | "not_redeemed">;
}

export interface AuthGatewaySelection extends GatewayPoolDecision {
	forecasts: {
		credentialId: number;
		limitId: string;
		observedAt: number | null;
		forecast: AuthGatewayDrainForecast;
	}[];
	resetAttempt?: { credentialId: number; outcome: "redeemed" | "not_redeemed" };
}

export interface AuthGatewaySelectionAttempt {
	number: number;
	at: number;
	/** Null when the transport did not provide verifiable evidence of its authentication. */
	selection: AuthGatewaySelection | null;
}

export interface AuthGatewaySelectionReceipt {
	requestId: string;
	model: string;
	outcome: "pending" | "succeeded" | "refused" | "error" | "aborted";
	attempts: AuthGatewaySelectionAttempt[];
	resetAttempt?: AuthGatewaySelection["resetAttempt"];
}

interface SelectionReceipt {
	owner: AuthGatewaySelectionReceipt;
	ownerJson: string;
	memberId: string | null;
}

const MAX_ATTEMPTS = 16;
const MAX_DECISION_BYTES = 32 * 1024;
const MAX_STAGED = 32;

/** Recent, bounded owner attempt history; a member projection never reads an account comparison. */
export class AuthGatewaySelectionHistory {
	readonly #results = new LRUCache<string, SelectionReceipt>({
		max: 512,
		maxSize: 4 * 1024 * 1024,
		sizeCalculation: entry => 2 * Buffer.byteLength(entry.ownerJson) + 256,
	});

	update(
		id: string,
		memberId: string | null,
		model: string,
		apply: (receipt: AuthGatewaySelectionReceipt) => void,
		create = true,
	): void {
		const previous = this.#results.peek(id);
		if (!previous && !create) return;
		const owner = previous?.owner ?? { requestId: id, model, outcome: "pending", attempts: [] };
		apply(owner);
		this.#results.set(id, { owner, ownerJson: JSON.stringify(owner), memberId });
	}

	forOwner(id: string): string | undefined {
		return this.#results.get(id)?.ownerJson;
	}

	forMember(
		id: string,
		memberId: string,
	):
		| { model: string; capacityClass: number | null; outcome: AuthGatewaySelectionReceipt["outcome"]; reason: string }
		| undefined {
		const receipt = this.#results.peek(id);
		if (receipt?.memberId !== memberId || receipt.owner.attempts.length === 0) return undefined;
		const selected = receipt.owner.attempts.at(-1)?.selection?.selected;
		return {
			model: receipt.owner.model,
			capacityClass: selected?.capacityClass ?? null,
			outcome: receipt.owner.outcome,
			reason: selected ? "Request routed to an account" : "No account could be attributed",
		};
	}
}

interface StagedDecision {
	accountId: string | undefined;
	orgId: string | undefined;
	decision: AuthGatewaySelection;
}

/** Local to one admitted request. Selection is staged, not recorded, until a concrete transport send. */
export class AuthGatewayRequestSelection {
	readonly #staged = new Map<string, StagedDecision | null>();

	constructor(
		readonly history: AuthGatewaySelectionHistory,
		readonly id: string,
		readonly memberId: string | null,
	) {}

	stage(resolved: ResolvedApiKey, decision: AuthGatewaySelection): void {
		const key = hashAuthGatewayToken(resolved.oauthAccess ?? resolved.apiKey);
		const previous = this.#staged.get(key);
		const { accountId, orgId } = resolved.oauthIdentity ?? {};
		if (previous !== undefined) {
			if (
				previous &&
				(previous.accountId !== accountId ||
					previous.orgId !== orgId ||
					previous.decision.selected?.credentialId !== decision.selected?.credentialId)
			)
				this.#staged.set(key, null);
			return;
		}
		if (this.#staged.size < MAX_STAGED && Buffer.byteLength(JSON.stringify(decision)) <= MAX_DECISION_BYTES) {
			this.#staged.set(key, { accountId, orgId, decision });
		}
	}

	inherit(previous: string, next: ResolvedApiKey): void {
		const staged = this.#staged.get(hashAuthGatewayToken(previous));
		if (staged && staged.decision.selected?.credentialId === next.credentialId) this.stage(next, staged.decision);
	}

	attempt(number: number, wire: RequestInit["headers"], listedModel: string | undefined): void {
		if (this.#staged.size === 0) return;
		const model = listedModel ?? "unlisted";
		const selected = wire && this.#match(wire);
		const selection = selected ? { ...selected.decision, model } : null;
		this.history.update(this.id, this.memberId, model, receipt => {
			// Retain the first actual attempt and the most recent tail, including on concurrent sends.
			if (receipt.attempts.length === MAX_ATTEMPTS) receipt.attempts.splice(1, 1);
			receipt.attempts.push({ number, at: Date.now(), selection });
		});
	}

	reset(attempt: NonNullable<AuthGatewaySelection["resetAttempt"]>, listedModel: string | undefined): void {
		this.history.update(this.id, this.memberId, listedModel ?? "unlisted", receipt => {
			receipt.resetAttempt = attempt;
		});
	}

	finish(outcome: AuthGatewaySelectionReceipt["outcome"], listedModel: string | undefined): void {
		this.history.update(
			this.id,
			this.memberId,
			listedModel ?? "unlisted",
			receipt => {
				receipt.outcome = outcome;
			},
			false,
		);
	}

	#match(wire: NonNullable<RequestInit["headers"]>): StagedDecision | null | undefined {
		const headers = new Headers(wire);
		if (
			headers.has("cookie") ||
			headers.has("proxy-authorization") ||
			headers.has("anthropic-user-profile-id") ||
			headers.has("openai-organization") ||
			headers.has("openai-project")
		)
			return undefined;
		const keys = ["x-api-key", "api-key", "x-goog-api-key"].flatMap(name => headers.get(name) ?? []);
		const authorization = headers.get("authorization");
		if (keys.length > 1 || (keys.length && authorization !== null)) return undefined;
		const material =
			authorization === null ? (keys[0] ?? NO_AUTH_SENTINEL) : /^Bearer ([^\s,]+)$/i.exec(authorization)?.[1];
		if (!material || material.includes(",")) return undefined;
		const staged = this.#staged.get(hashAuthGatewayToken(material));
		const accountId = headers.get("chatgpt-account-id");
		const orgId = headers.get("anthropic-organization-id");
		if (
			!staged ||
			(accountId !== null && accountId !== staged.accountId) ||
			(orgId !== null && orgId !== staged.orgId)
		)
			return undefined;
		return staged;
	}
}
