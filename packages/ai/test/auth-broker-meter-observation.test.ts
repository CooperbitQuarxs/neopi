import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { bindMeterCredential } from "../src/auth/meter-observation";
import type { OAuthCredential } from "../src/auth/types";
import type { UsageReport } from "../src/usage";
import { parseClaudeRateLimitHeaders } from "../src/usage/claude";

const provider = "anthropic";
const token = "broker-test-token";
let store: SqliteAuthCredentialStore;
let storage: AuthStorage;
let broker: AuthBrokerServerHandle;
let client: AuthBrokerClient;
let remote: RemoteAuthCredentialStore | undefined;
let gateway: AuthStorage | undefined;
const refresh = vi.fn(async () => {
	throw new Error("Meter reads must not mint access tokens");
});

function oauth(id: string): OAuthCredential {
	return {
		type: "oauth",
		access: `private-bearer-${id}`,
		refresh: `private-refresh-${id}`,
		expires: Date.now() + 60_000,
		accountId: `private-account-${id}`,
		email: `${id}@example.test`,
	};
}

function meterReport(fraction: number): UsageReport {
	return {
		provider,
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "private-label",
				scope: { provider, accountId: "private-account", orgId: "private-org", windowId: "5h", shared: true },
				window: { id: "5h", label: "private-window-label", durationMs: 18_000_000, resetsAt: Date.now() + 60_000 },
				amount: { unit: "percent", usedFraction: fraction },
				notes: ["private-note"],
			},
		],
		metadata: { email: "private@example.test", inactiveSharedGates: ["7d", "private-gate"] },
		raw: { token: "private-bearer" },
	};
}

async function connect(accountPool?: ReadonlyMap<string, ReadonlySet<string>>) {
	await storage.credentials.reload();
	const initial = await client.fetchSnapshot();
	if (initial.status !== 200) throw new Error("Missing initial broker snapshot");
	remote = new RemoteAuthCredentialStore({
		client,
		initialSnapshot: initial.snapshot,
		streamSnapshots: false,
		accountPool,
	});
	gateway = new AuthStorage(remote);
	return { usage: gateway.usage, snapshot: initial.snapshot };
}

beforeEach(() => {
	refresh.mockClear();
	store = new SqliteAuthCredentialStore(new Database(":memory:"));
	storage = new AuthStorage(store, { refreshOAuthCredential: refresh });
	broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
	client = new AuthBrokerClient({ url: broker.url, token });
});

afterEach(async () => {
	if (gateway) gateway.close();
	else remote?.close();
	gateway = undefined;
	remote = undefined;
	await broker.close();
	storage.close();
});

test("broker meters authorize exact OAuth and literal API-key rows, forwarding only meter headers", async () => {
	const credential = { ...oauth("a"), expires: Date.now() + 3_600_000 };
	await store.saveOAuth(provider, credential);
	await store.upsertAuthCredential(provider, { type: "api_key", key: "private-key" });
	const parseRateLimitHeaders = vi.fn(parseClaudeRateLimitHeaders);
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async () => meterReport(0.1),
		parseRateLimitHeaders,
	});
	const { usage } = await connect();
	const rankingReport = await storage.usage.report(provider, credential);
	expect(rankingReport?.limits[0].amount.usedFraction).toBe(0.1);
	const rankingHistory = storage.usage.history();
	const rows = remote!.listAuthCredentials(provider);
	const first = rows.find(row => row.credential.type === "oauth")!;
	const second = rows.find(row => row.credential.type === "api_key")!;
	const oauthBinding = bindMeterCredential(first)!;
	const staticBinding = bindMeterCredential(second)!;
	const reset = String(Math.floor(Date.now() / 1000) + 3600);
	const headers = (fraction: string) => ({
		"anthropic-ratelimit-unified-5h-utilization": fraction,
		"anthropic-ratelimit-unified-5h-reset": reset,
		"anthropic-ratelimit-unified-5h-secret": "private-header",
		"set-cookie": "private-cookie",
		authorization: "private-authorization",
	});
	const oauthMeter = await usage.observeMeterHeaders!(oauthBinding, headers("0.2"), 200);
	const staticMeter = await usage.observeMeterHeaders!(staticBinding, headers("0.8"), 200);
	expect(oauthMeter?.binding).toEqual(oauthBinding);
	expect(oauthMeter?.report?.limits[0].amount.usedFraction).toBeCloseTo(0.2);
	expect(staticMeter?.binding).toEqual(staticBinding);
	expect(staticMeter?.report?.limits[0].amount.usedFraction).toBeCloseTo(0.8);
	expect((await storage.usage.report(provider, credential))?.limits).toEqual(rankingReport?.limits);
	expect(parseRateLimitHeaders.mock.calls.map(([received]) => received)).toEqual([
		{ "anthropic-ratelimit-unified-5h-utilization": "0.2", "anthropic-ratelimit-unified-5h-reset": reset },
		{ "anthropic-ratelimit-unified-5h-utilization": "0.8", "anthropic-ratelimit-unified-5h-reset": reset },
	]);

	const sibling = { ...oauthBinding, credentialId: staticBinding.credentialId };
	expect(await client.observeMeterHeaders(sibling, headers("0.9"), 200)).toEqual({
		binding: sibling,
		source: "headers",
		at: expect.any(Number),
	});
	store.updateAuthCredential(first.id, { ...oauth("a"), access: "rotated-bearer" });
	expect(await client.observeMeterHeaders(oauthBinding, headers("0.9"), 200)).toEqual({
		binding: oauthBinding,
		source: "headers",
		at: expect.any(Number),
	});
	const overLimit = await fetch(`${broker.url}/v1/usage/meter-headers`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ binding: staticBinding, headers: { cookie: "x".repeat(9_000) }, responseStatus: 200 }),
	});
	expect(overLimit.status).toBe(400);
	expect(await overLimit.json()).toEqual({ error: "invalid meter headers request" });
	expect(parseRateLimitHeaders).toHaveBeenCalledTimes(2);
	expect(storage.usage.history()).toEqual(rankingHistory);
});

test("meter reports are pinned, sanitized and filtered to the remote account pool without refreshing", async () => {
	await store.saveOAuth(provider, oauth("a"));
	await store.saveOAuth(provider, oauth("b"));
	const tokens: string[] = [];
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async ({ credential }) => {
			tokens.push(credential.accessToken!);
			expect(credential.refreshToken).toBeUndefined();
			return meterReport(credential.accessToken === oauth("a").access ? 0.2 : 0.8);
		},
	});
	const { usage, snapshot } = await connect(new Map([[provider, new Set(["email:a@example.test"])]]));
	const visible = snapshot.credentials.find(entry => entry.identityKey === "email:a@example.test")!;
	const [first] = await usage.meterReports!();
	expect(first.binding.credentialId).toBe(visible.id);
	expect(first.report?.limits[0].amount.usedFraction).toBe(0.2);
	expect(first.report?.limits[0].scope).toEqual({ provider, windowId: "5h", shared: true });
	expect(first.report?.metadata).toEqual({ inactiveSharedGates: ["7d"] });
	expect(JSON.stringify(first.report)).not.toContain("private-");
	expect(await usage.meterReports!()).toEqual([{ ...first, at: expect.any(Number) }]);
	expect(tokens.sort()).toEqual([oauth("a").access, oauth("b").access]);
	expect(refresh).not.toHaveBeenCalled();
	expect(storage.usage.history()).toEqual([]);
});

test("a report read racing a bearer rotation rejects the old generation instead of relabeling it", async () => {
	const credential = oauth("racing");
	await store.saveOAuth(provider, credential);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async ({ credential: pinned }) => {
			if (pinned.accessToken !== credential.access) return meterReport(0.6);
			started.resolve();
			await release.promise;
			return meterReport(0.4);
		},
	});
	const { usage } = await connect();
	const [row] = remote!.listAuthCredentials(provider);
	const oldBinding = bindMeterCredential(row)!;
	const pending = usage.meterReports!();
	await started.promise;
	try {
		await storage.credentials.upsert(provider, { ...credential, access: "new-bearer" });
		await remote!.refreshSnapshot();
	} finally {
		release.resolve();
	}
	expect(await pending).toEqual([{ binding: oldBinding, source: "report", at: expect.any(Number) }]);
	const [replacement] = await usage.meterReports!();
	expect(replacement.binding).not.toEqual(oldBinding);
	expect(replacement.binding.credentialId).toBe(row.id);
	expect(replacement.report?.limits[0].amount.usedFraction).toBe(0.6);
	expect(refresh).not.toHaveBeenCalled();
});
