import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { GatewayPoolDecision, GatewayPoolOptions, GatewayPoolReason, GatewayResetPlan } from "../auth/rank";
import type { StoredAuthCredential } from "../auth/types";
import type { Api, Model } from "../types";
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

interface SelectionReceipt {
	ownerJson: string;
	memberId: string | null;
	member: { model: string; capacityClass: number | null; reason: string };
}

function memberReason(reason: GatewayPoolReason): string {
	switch (reason) {
		case "capacity_class":
			return "Plan capacity";
		case "renewable_allowance":
		case "usage_reserve":
		case "short_window_health":
		case "fresh_quota":
		case "expiring_reset_credit":
		case "reset_urgency":
			return "Quota and reset policy";
		case "thread_affinity":
			return "Thread affinity";
		case "keyless":
			return "No account needed";
		case "no_eligible_account":
			return "No account was selected";
		default:
			return "Account routing policy";
	}
}

/** A recent, bounded journal. Only the admitted bearer generation can read a member receipt. */
export class AuthGatewaySelectionHistory {
	readonly #results = new LRUCache<string, SelectionReceipt>({
		max: 512,
		maxSize: 4 * 1024 * 1024,
		sizeCalculation: entry => Buffer.byteLength(entry.ownerJson) + 256,
	});

	record(id: string, memberId: string | null, decision: AuthGatewaySelection, listedModel: string | undefined): void {
		this.#results.set(id, {
			ownerJson: JSON.stringify({ requestId: id, ...decision, model: listedModel ?? "unlisted" }),
			memberId,
			member: {
				model: listedModel ?? "unlisted",
				capacityClass: decision.selected?.capacityClass ?? null,
				reason: memberReason(decision.reason),
			},
		});
	}

	forOwner(id: string): string | undefined {
		return this.#results.get(id)?.ownerJson;
	}

	forMember(id: string, memberId: string): SelectionReceipt["member"] | undefined {
		const receipt = this.#results.peek(id);
		return receipt?.memberId === memberId ? receipt.member : undefined;
	}
}
