import { hasProviderTlsTrust, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { coworkFetch } from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import type { Api, FetchImpl, Model } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import {
	providerSendScope,
	providerTransportAttemptScope,
	providerTransportResponseScope,
	providerWirePinScope,
} from "./request-receipt";

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: true };

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * per-provider proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
 *
 * `beforeDispatch` runs for every HTTP attempt, including retries, before
 * dispatch bookkeeping; a thrown refusal prevents that attempt.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	if (given?.[TRANSPORT_FETCH]) return given;
	const base =
		given ?? (model.provider === "anthropic" && model.api === "anthropic-messages" ? coworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);

	const fetch: TransportFetch = async (input, init) => {
		beforeDispatch?.();
		if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		if (!hasProviderTlsTrust(init)) {
			const extraCa = resolveExtraCa();
			if (extraCa) init = withExtraCaInit(init, extraCa);
		}
		if (proxyUrl) init = withProxyInit(input, init, proxyUrl);
		const pin = providerWirePinScope.getStore();
		if (pin) {
			const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			const authorization = headers.get("authorization");
			const apiKey = headers.get("api-key");
			const xApiKey = headers.get("x-api-key");
			const matched =
				Number(authorization === `Bearer ${pin.bearer}` && pin.bearer !== undefined) +
				Number(apiKey === pin.bearer) +
				Number(xApiKey === pin.bearer);
			const credentialCount = Number(authorization !== null) + Number(apiKey !== null) + Number(xApiKey !== null);
			if (
				!pin.bearer ||
				matched !== 1 ||
				credentialCount !== 1 ||
				headers.has("proxy-authorization") ||
				headers.has("cookie") ||
				headers.has("x-goog-api-key")
			) {
				pin.refuse();
			}
			init = { ...init, credentials: "omit", redirect: "manual" };
		}
		const dispatch = () => {
			const receipt = providerSendScope.getStore();
			const post = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
			if (post && !(init?.signal ?? (input instanceof Request ? input.signal : undefined))?.aborted) {
				providerTransportAttemptScope.getStore()?.();
			}
			if (receipt && post) {
				receipt.sent = true;
				try {
					const actual = new URL(input instanceof Request ? input.url : input);
					const expected = new URL(model.baseUrl);
					const prefix = expected.pathname.replace(/\/+$/, "");
					if (
						actual.origin !== expected.origin ||
						(actual.pathname !== prefix && !actual.pathname.startsWith(`${prefix}/`))
					) {
						receipt.unattributable = true;
					}
				} catch {
					receipt.unattributable = true;
				}
			}
			const response = base(input, init);
			const observe = post ? providerTransportResponseScope.getStore() : undefined;
			return observe
				? response.then(result => {
						observe(result.status);
						return result;
					})
				: response;
		};
		if (!isRequestDebugEnabled()) return dispatch();
		const session = await createFetchRequestDebugSession(input, init);
		const response = await dispatch();
		// Request metadata already redacts Authorization. A gateway can echo
		// its bearer in arbitrary response headers or stream bytes, though.
		const authenticatedGateway =
			model.transport === "pi-native" &&
			new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).has("authorization");
		return authenticatedGateway ? response : session.wrapResponse(response);
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = true;
	return fetch;
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	let origin: string;
	try {
		origin = new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return;
	}
	const key = dispatchKey(model);
	if (dispatchOrigins.get(key) === origin) return;
	if (dispatchOrigins.size >= DISPATCH_ORIGIN_CACHE_MAX) dispatchOrigins.clear();
	dispatchOrigins.set(key, origin);
}

/**
 * Origin of the last inference request {@link model} actually sent, after
 * every dispatch-time rewrite (credential endpoints, env overrides, regional
 * hosts); `undefined` before its first request.
 */
export function lastDispatchOrigin(model: Model<Api>): string | undefined {
	return dispatchOrigins.get(dispatchKey(model));
}

/** Test hook: forgets every recorded dispatch origin. */
export function resetDispatchOriginsForTesting(): void {
	dispatchOrigins.clear();
}

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl }>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(model, options.fetch);
	return fetch === options.fetch ? options : { ...options, fetch };
}
