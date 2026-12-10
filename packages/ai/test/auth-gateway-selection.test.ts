import { expect, test } from "bun:test";
import { AuthStorage, type AuthAccountPolicies } from "@oh-my-pi/pi-ai/auth-storage";
import {
	AUTH_GATEWAY_SELECTION_PATH,
	type AuthGatewaySelection,
	hashAuthGatewayToken,
	previewGatewaySelection,
	resolveGatewayApiKey,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import type { Provider } from "@oh-my-pi/pi-ai/types";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const owner = "fixture-owner";
const member = "fixture-member";
const other = "fixture-other";
const HOUR = 3_600_000;
const accounts = ["one", "two", "three"];
const codex = buildModel({
	id: "gpt-5.4",
	name: "fixture Codex",
	provider: "openai-codex",
	api: "openai-codex-responses",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	maxTokens: 64,
	contextWindow: 128_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const fable = buildModel({
	id: "claude-fable-5",
	name: "fixture Fable",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	maxTokens: 64,
	contextWindow: 128_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function window(provider: Provider, id: string, usedFraction: number, resetsAt?: number, tier?: string): UsageLimit {
	return {
		id,
		label: id,
		amount: { unit: "percent", usedFraction },
		scope: { provider, windowId: "7d", tier, shared: tier === undefined },
		window: { id: "7d", label: "weekly", durationMs: 7 * 24 * HOUR, resetsAt },
		status: usedFraction === 1 ? "exhausted" : "ok",
	};
}

function codexReport(at: number, used: number, resetAt?: number): UsageReport {
	return {
		provider: codex.provider,
		fetchedAt: at,
		metadata: { planType: "pro" },
		limits: [window(codex.provider, "openai-codex:secondary", used, resetAt)],
	};
}

async function pool(provider: Provider, reports: Map<string, UsageReport>, policies: AuthAccountPolicies = []) {
	const storage = await AuthStorage.create(":memory:", {
		accountPolicies: policies,
		usageProviderResolver: () => ({
			id: provider,
			fetchUsage: async ({ credential }) => reports.get(credential.accountId ?? "") ?? null,
		}),
	});
	await storage.credentials.set(
		provider,
		accounts.map(accountId => ({
			type: "oauth",
			accountId,
			email: `${accountId}@fixture.invalid`,
			access: `sk-ant-oat01-fixture-${accountId}`,
			refresh: `fixture-refresh-${accountId}`,
			expires: Date.now() + HOUR,
		})),
	);
	const ids = new Map(
		storage.credentials
			.list(provider)
			.flatMap(row => (row.credential.type === "oauth" ? [[row.credential.accountId, row.id]] : [])),
	);
	return { storage, ids };
}

function capacities(provider: string, classes: number[]): AuthAccountPolicies {
	return classes.map((capacityClass, index) => ({ provider, account: { accountId: accounts[index] }, capacityClass }));
}

function messagesStream(): Response {
	const frames = [
		{
			type: "message_start",
			message: {
				id: "msg_fixture",
				type: "message",
				role: "assistant",
				model: fable.id,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 5, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

test("capacity wins only among eligible accounts; member receipts hide other accounts and their meters", async () => {
	const at = Date.now();
	const reports = new Map(
		accounts.map(account => [
			account,
			{
				provider: fable.provider,
				fetchedAt: at,
				limits: [
					window(fable.provider, "anthropic:7d", 0.22, at + (account === "one" ? 1 : 40) * HOUR),
					window(fable.provider, "anthropic:7d:fable", account === "three" ? 1 : 0.2, at + 40 * HOUR, "fable"),
				],
			},
		]),
	);
	const { storage, ids } = await pool(fable.provider, reports, capacities(fable.provider, [1, 5, 20]));
	const sent: (string | null)[] = [];
	const server = startAuthGateway({
		bind: "127.0.0.1:0",
		storage,
		selection: {},
		bearerTokens: [owner],
		version: "test",
		clients: [
			{ name: "member", tokenSha256: hashAuthGatewayToken(member) },
			{ name: "other", tokenSha256: hashAuthGatewayToken(other) },
		],
		resolveModel: id => (id === fable.id ? fable : undefined),
		listModels: () => [fable],
		fetch: async (input, init) => {
			const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			sent.push(headers.get("authorization"));
			return messagesStream();
		},
	});
	const selection = (query: string, key: string) =>
		fetch(`${server.url}${AUTH_GATEWAY_SELECTION_PATH}?${query}`, {
			headers: { Authorization: `Bearer ${key}` },
		});
	try {
		const previewResponse = await selection(`model=${fable.id}`, owner);
		expect(previewResponse.status).toBe(200);
		const decision = (await previewResponse.json()) as AuthGatewaySelection;
		expect(decision.selected).toMatchObject({ credentialId: ids.get("two"), capacityClass: 5 });
		expect(decision.reason).toBe("capacity_class");
		expect(decision.blocked).toEqual([
			expect.objectContaining({
				credentialId: ids.get("three"),
				block: "quota_exhausted",
				windows: expect.arrayContaining([
					expect.objectContaining({
						id: "anthropic:7d:fable",
						coupledTo: "anthropic:7d",
						headroom: 0,
					}),
				]),
			}),
		]);
		expect(sent).toEqual([]);
		const response = await fetch(`${server.url}/v1/messages`, {
			method: "POST",
			headers: { Authorization: `Bearer ${member}`, "Content-Type": "application/json" },
			body: JSON.stringify({ model: fable.id, max_tokens: 32, messages: [{ role: "user", content: "fixture" }] }),
		});
		expect(response.status).toBe(200);
		await response.text();
		expect(sent).toEqual(["Bearer sk-ant-oat01-fixture-two"]);
		const id = response.headers.get("x-request-id")!;
		const query = `requestId=${id}`;
		const ownerReceipt = await selection(query, owner);
		expect(ownerReceipt.headers.get("Cache-Control")).toBe("no-store");
		expect(await ownerReceipt.json()).toMatchObject({
			requestId: id,
			selected: decision.selected,
			reason: decision.reason,
		});
		const memberReceipt = await selection(query, member);
		expect(await memberReceipt.json()).toEqual({
			requestId: id,
			model: `${fable.provider}/${fable.id}`,
			capacityClass: 5,
			reason: "Plan capacity",
		});
		expect((await selection(query, other)).status).toBe(404);
		expect((await selection(`model=${fable.id}`, member)).status).toBe(403);
	} finally {
		await server.close();
		storage.close();
	}
});

test("equal plans use observed reset urgency; stale, clockless and missing quota cannot impersonate a deadline", async () => {
	const at = Date.now();
	const reports = new Map([
		["one", codexReport(at, 0.1, at + 72 * HOUR)],
		["two", codexReport(at, 0.78, at + HOUR)],
		["three", codexReport(at - HOUR, 0.01, at + 90_000)],
	]);
	const { storage, ids } = await pool(codex.provider, reports, capacities(codex.provider, [2, 2, 2]));
	const opts = {
		storage,
		selection: {},
		drain: {
			record() {},
			observe() {},
			forecastFor: () => ({
				observedAt: at,
				forecast: {
					state: "estimated" as const,
					ratePctPerHour: 99,
					resetAt: at + HOUR,
					usedPctBeforeReset: { low: 99, high: 100 },
					models: [],
				},
			}),
		},
	};
	const signal = new AbortController().signal;
	try {
		let preview = await previewGatewaySelection(opts, codex, signal);
		expect(preview.selected?.credentialId).toBe(ids.get("two"));
		expect(preview.reason).toBe("reset_urgency");
		expect(preview.forecasts).toContainEqual(
			expect.objectContaining({
				credentialId: ids.get("two"),
				forecast: expect.objectContaining({ state: "estimated", ratePctPerHour: 99 }),
			}),
		);
		expect(preview.eligible[2]).toMatchObject({
			credentialId: ids.get("three"),
			quota: "stale",
			windows: [{ clock: "stale" }],
		});
		reports.set("three", { ...codexReport(at, 0.01, at + 90_000), metadata: { accountId: "two" } });
		reports.set("two", codexReport(at, 0.01));
		await storage.usage.invalidate(codex.provider);
		preview = await previewGatewaySelection(opts, codex, signal);
		expect(preview.selected?.credentialId).toBe(ids.get("one"));
		expect(preview.eligible[1]).toMatchObject({ credentialId: ids.get("two"), windows: [{ clock: "missing" }] });
		expect(preview.eligible[2]).toMatchObject({ credentialId: ids.get("three"), quota: "missing", observedAt: null });
	} finally {
		storage.close();
	}
});

test("cache-sensitive Codex retains thread affinity on a ranking tie, not another thread's preference", async () => {
	const at = Date.now();
	const equal = codexReport(at, 0.4, at + HOUR);
	const reports = new Map([
		["one", codexReport(at, 0.4, at + 72 * HOUR)],
		["two", equal],
		["three", equal],
	]);
	const { storage, ids } = await pool(codex.provider, reports);
	const opts = { storage, selection: {} };
	const signal = new AbortController().signal;
	try {
		expect(await resolveGatewayApiKey(opts, codex, "thread-a", signal, "fixture")).toMatchObject({
			credentialId: ids.get("two"),
		});
		reports.set("one", equal);
		await storage.usage.invalidate(codex.provider);
		expect(await resolveGatewayApiKey(opts, codex, "thread-b", signal, "fixture")).toMatchObject({
			credentialId: ids.get("one"),
		});
		expect(await resolveGatewayApiKey(opts, codex, "thread-a", signal, "fixture")).toMatchObject({
			credentialId: ids.get("two"),
		});
	} finally {
		storage.close();
	}
});

test("unconfigured native pools keep their urgency ordering even when a sibling has a larger gateway tier", async () => {
	const at = Date.now();
	const reports = new Map(
		accounts.map((account, index) => [
			account,
			{
				provider: fable.provider,
				fetchedAt: at,
				metadata: { profileCapacityClass: index === 0 ? 5 : 20 },
				limits: [window(fable.provider, "anthropic:7d", 0.3, at + (index === 0 ? 1 : 60) * HOUR)],
			},
		]),
	);
	const { storage, ids } = await pool(fable.provider, reports);
	try {
		expect(
			await storage.keys.getWithCredential(fable.provider, "native-thread", { modelId: fable.id }),
		).toMatchObject({ credentialId: ids.get("one") });
		expect(
			(await previewGatewaySelection({ storage }, fable, new AbortController().signal)).selected?.credentialId,
		).toBe(ids.get("two"));
	} finally {
		storage.close();
	}
});
