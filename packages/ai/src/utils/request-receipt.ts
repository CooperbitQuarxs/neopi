import { AsyncLocalStorage } from "node:async_hooks";
import type { AssistantMessage } from "../types";

export interface ObservedProviderAttempt {
	readonly credential: string;
	readonly order: number;
	readonly at: number;
	readonly refusal?: boolean;
	readonly message: Pick<
		AssistantMessage,
		"api" | "model" | "stopReason" | "stopDetails" | "errorId" | "errorStatus" | "errorMessage"
	>;
}

export interface ProviderObservation {
	settled(attempt: ObservedProviderAttempt): void;
	abandoned(attempt: ObservedProviderAttempt): void;
}
export interface ProviderSendReceipt {
	sent: boolean;
	refusal?: boolean;
	opaqueWireAuth?: boolean;
	/** An override made the selected credential or route unprovable. */
	unattributable?: boolean;
}
export const providerSendScope = new AsyncLocalStorage<ProviderSendReceipt>();
export const providerObservationScope = new AsyncLocalStorage<ProviderObservation>();
/** Counts real inference transport attempts without retaining account or wire metadata. */
export const providerTransportAttemptScope = new AsyncLocalStorage<() => void>();
/** Optional HTTP evidence for owner diagnostics. Never carries headers or the response body. */
export const providerTransportResponseScope = new AsyncLocalStorage<(status: number) => void>();

/** For an owner probe, pin the final HTTP credential, not just the provisioned model input. */
export const providerWirePinScope = new AsyncLocalStorage<{
	bearer?: string;
	refuse(reason?: "unsupported_credential_format"): never;
}>();
let order = 0;

export function stampProviderSettlement(): { order: number; at: number } {
	return { order: ++order, at: Date.now() };
}
