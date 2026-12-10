import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthGatewayProbePresets, hashAuthGatewayToken, startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { AuthGatewayServerHandle } from "@oh-my-pi/pi-ai/auth-gateway";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { completionsChunks } from "./helpers/factory-droid";

const owner = "fixture-owner-bearer-secret";
const member = "fixture-member-bearer-secret";
const pinnedKey = "fixture-pinned-provider-api-key";
const siblingKey = "fixture-sibling-provider-api-key";
const refreshSecret = "fixture-oauth-refresh-secret";
const expiredAccess = "sk-ant-oat01-fixture-expired-access";
const freshAccess = "sk-ant-oat01-fixture-fresh-access";
const responseSecret = "fixture-upstream-echoed-secret";
const sessionSecret = "fixture-session-secret";
const endpoint = "/v1/chat/completions";
const probePath = "/admin/api/probe";
const healthPath = "/admin/api/health";
const presetsPath = "/admin/api/probe-presets";
const replayPath = `${presetsPath}/replay`;
const normal = "openai/diagnostic-chat";
const unlisted = "openai/diagnostic-unlisted";
const meter = "anthropic/diagnostic-meter";
const entitled = "anthropic/diagnostic-entitled";
const ambient = "anthropic/diagnostic-ambient";
const noModel = "openai/not-served";

function chatModel(slug: string): Model<Api> {
	const [provider, id] = slug.split("/");
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://proxy-diagnostics.test/v1",
		reasoning: false,
		input: ["text"],
		contextWindow: 8192,
		maxTokens: 1024,
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	});
}

function probe(credentialId: number, model = normal, stream = false) {
	return {
		endpoint,
		credentialId,
		model,
		payload: { stream, messages: [{ role: "user", content: "diagnostic request" }] },
	};
}

function completed(): Response {
	const frames = completionsChunks(responseSecret, "diagnostic-chat")
		.map(chunk => `data: ${chunk}\n\n`)
		.join("");
	return new Response(`${frames}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream", "x-private": responseSecret },
	});
}

function oauth(id: string, access: string, expires: number): OAuthCredential {
	return {
		type: "oauth",
		access,
		refresh: refreshSecret,
		expires,
		accountId: id,
		email: `${id}@hidden-account.example.test`,
	};
}

interface CapturedRequest {
	authorization: string | null;
	body: Record<string, unknown>;
	path: string;
}

async function fixture(presetFile?: string) {
	const refreshedRows: number[] = [];
	const expiry = Date.now() - 60_000;
	const newExpiry = Date.now() + 3_600_000;
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
		refreshOAuthCredential: async (_provider, id, credential) => {
			refreshedRows.push(id);
			return { ...credential, access: freshAccess, expires: newExpiry };
		},
	});
	await storage.credentials.set("openai", [
		{ type: "api_key", key: pinnedKey, source: "login" },
		{ type: "api_key", key: siblingKey, source: "login" },
	]);
	await storage.credentials.set("anthropic", [
		oauth("account-expired", expiredAccess, expiry),
		oauth("account-sibling", "sk-ant-oat01-other-test-account", newExpiry),
	]);
	const [primary, sibling] = storage.credentials.list("openai").map(row => row.id);
	const [expired, other] = storage.credentials.list("anthropic").map(row => row.id);
	const models = new Map<string, Model<Api>>([
		[normal, chatModel(normal)],
		[unlisted, chatModel(unlisted)],
		[meter, chatModel(meter)],
		[entitled, { ...chatModel(entitled), accountAccess: { "account-sibling": {} } }],
		[ambient, { ...chatModel(ambient), api: "bedrock-converse-stream" }],
	]);
	const sent: CapturedRequest[] = [];
	let responder = completed;
	const transport: FetchImpl = async (input, init) => {
		sent.push({
			authorization: new Headers(init?.headers).get("authorization"),
			body: JSON.parse(String(init?.body)),
			path: new URL(input instanceof Request ? input.url : input).pathname,
		});
		return responder();
	};
	let presets: AuthGatewayProbePresets | undefined;
	let gateway: AuthGatewayServerHandle;
	async function boot() {
		presets = presetFile ? await AuthGatewayProbePresets.open(presetFile) : undefined;
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			storage,
			bearerTokens: [owner],
			clients: [{ name: "ci", tokenSha256: hashAuthGatewayToken(member), models: [normal] }],
			resolveModel: id => models.get(id),
			listModels: () => [models.get(normal)!, models.get(meter)!, models.get(entitled)!, models.get(ambient)!],
			probePresets: presets,
			fetch: transport,
		});
	}
	async function stop() {
		await gateway.close();
		presets?.close();
	}
	await boot();
	return {
		primary,
		sibling,
		expired,
		other,
		expiry,
		newExpiry,
		refreshedRows,
		storage,
		sent,
		respond(fn: () => Response) {
			responder = fn;
		},
		async restart() {
			await stop();
			await boot();
		},
		async close() {
			await stop();
			storage.close();
		},
		request(method: string, route: string, body?: unknown, token: string | null = owner) {
			return fetch(`${gateway.url}${route}`, {
				method,
				headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
		},
	};
}

async function readJson<T>(response: Response | Promise<Response>): Promise<T> {
	return (await (await response).json()) as T;
}

interface HealthReply {
	accounts: unknown[];
	keys: unknown[];
}

function stage(stage: string, code: string, status: number) {
	return { stage, state: "failed", code, status };
}

function assertRedacted(value: unknown): void {
	const text = JSON.stringify(value);
	for (const secret of [
		owner,
		member,
		pinnedKey,
		siblingKey,
		refreshSecret,
		expiredAccess,
		freshAccess,
		responseSecret,
		sessionSecret,
		"@hidden-account.example.test",
	]) {
		expect(text).not.toContain(secret);
	}
}

test.each([
	{ status: 401, code: "upstream_auth", health: "rejected", stream: false },
	{ status: 429, code: "upstream_rate_limit", health: "rate_limited", stream: true },
	{ status: 503, code: "upstream_error", health: "unknown", stream: false },
])(
	"pinned HTTP $status is reported as $code, without selecting a sibling",
	async ({ status, code, health, stream }) => {
		const h = await fixture();
		try {
			h.respond(() =>
				Response.json({ error: { message: responseSecret } }, { status, headers: { "retry-after-ms": "0" } }),
			);
			const response = await h.request("POST", probePath, probe(h.primary, normal, stream));
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const trace = await readJson<{ requestId: string }>(response);
			const requestId: string = trace.requestId;
			expect(requestId).toMatch(/^[\da-f-]{36}$/);
			expect(trace).toMatchObject({
				credentialId: h.primary,
				ok: false,
				failedStage: "upstream_response",
				model: { provider: "openai", id: "diagnostic-chat", listed: true },
				upstreamStatus: status,
				attempts: h.sent.length,
				stages: expect.arrayContaining([
					stage("upstream_response", code, status),
					{ stage: "upstream_request", state: "ok" },
				]),
			});
			expect(h.sent.length).toBeGreaterThan(0);
			const activity = await readJson<{ activity: unknown[] }>(
				h.request("GET", `/admin/api/activity?requestId=${requestId}`),
			);
			expect(activity.activity).toEqual([expect.objectContaining({ requestId, attempts: h.sent.length })]);
			const snapshot = await readJson<HealthReply>(h.request("GET", healthPath));
			expect(snapshot.accounts).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: h.primary, status: health }),
					expect.objectContaining({ id: h.sibling, status: "unknown", observation: null }),
				]),
			);
			assertRedacted({ trace, snapshot, activity });
		} finally {
			await h.close();
		}
	},
);

test("invalid auth, endpoint, model and entitlement stop at distinct stages before dispatch", async () => {
	const h = await fixture();
	try {
		for (const [token, status, code] of [
			[null, 401, "unauthorized"],
			[member, 403, "owner_required"],
		] as const) {
			const response = await h.request("POST", probePath, probe(h.primary), token);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({
				credentialId: null,
				failedStage: "auth",
				stages: expect.arrayContaining([stage("auth", code, status)]),
			});
			for (const [verb, route] of [
				["GET", healthPath],
				["GET", presetsPath],
				["PUT", presetsPath],
				["POST", replayPath],
			]) {
				expect((await h.request(verb, route, undefined, token)).status).toBe(status);
			}
		}
		const requests = [
			{
				recipe: { ...probe(h.primary), endpoint: "/v1/videos" },
				status: 400,
				stage: stage("ingress", "unsupported_endpoint", 400),
			},
			{ recipe: probe(h.primary, noModel), status: 200, stage: stage("model_resolution", "model_not_found", 404) },
			{ recipe: probe(h.expired, ambient), status: 200, stage: stage("model_resolution", "unsupported_model", 400) },
			{ recipe: probe(h.expired, entitled), status: 200, stage: stage("credential_selection", "not_entitled", 403) },
		];
		for (const entry of requests) {
			const response = await h.request("POST", probePath, entry.recipe);
			expect(response.status).toBe(entry.status);
			expect(await response.json()).toMatchObject({
				ok: false,
				failedStage: entry.stage.stage,
				attempts: 0,
				stages: expect.arrayContaining([entry.stage, { stage: "upstream_request", state: "skipped" }]),
			});
		}
		expect(h.sent).toEqual([]);
		expect(h.refreshedRows).toEqual([]);
	} finally {
		await h.close();
	}
});

test("health is passive; the expired row refreshes only when probed and receives working evidence", async () => {
	const h = await fixture();
	try {
		const until = Date.now() + 60_000;
		h.storage.blocks.upsert({
			credentialId: h.other,
			providerKey: "anthropic:oauth",
			blockScope: "",
			blockedUntilMs: until,
		});
		await h.storage.credentials.disable(h.sibling, `rejected ${responseSecret}`);
		const before = await readJson<HealthReply>(h.request("GET", healthPath));
		expect(before.accounts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: h.expired,
					expiresAt: h.expiry,
					expired: true,
					status: "expired",
					observation: null,
				}),
				expect.objectContaining({
					id: h.other,
					status: "rate_limited",
					blocks: [expect.objectContaining({ scope: "account", until })],
				}),
				expect.objectContaining({ id: h.sibling, status: "blocked", disabled: true }),
			]),
		);
		expect(before.keys).toEqual([{ name: "ci", status: "active", lastOutcome: null }]);
		expect(h.refreshedRows).toEqual([]);
		expect(h.sent).toEqual([]);
		const response = await h.request("POST", probePath, {
			...probe(h.expired, meter),
			endpoint: "/v1/messages",
			payload: { max_tokens: 12, messages: [{ role: "user", content: "check OAuth" }] },
		});
		const trace = await readJson<{ requestId: string }>(response);
		expect(trace).toMatchObject({ ok: true, credentialId: h.expired, refreshed: true, failedStage: null });
		expect(h.refreshedRows).toEqual([h.expired]);
		expect(h.sent.map(call => call.authorization)).toEqual([`Bearer ${freshAccess}`]);
		const after = await readJson<HealthReply>(h.request("GET", healthPath));
		expect(after.accounts).toContainEqual(
			expect.objectContaining({
				id: h.expired,
				status: "working",
				expiresAt: h.newExpiry,
				expired: false,
				observation: expect.objectContaining({ requestId: trace.requestId }),
			}),
		);
		assertRedacted({ trace, before, after });
	} finally {
		await h.close();
	}
});

test("an unlisted native probe replays after restart; recipes cannot store auth or session material and cannot retarget", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "proxy-probe-presets-"));
	const file = path.join(dir, "presets.sqlite");
	const h = await fixture(file);
	try {
		const recipe = {
			name: "hello",
			endpoint: "/v1/pi/stream",
			model: unlisted,
			credentialId: h.primary,
			payload: {
				context: { messages: [{ role: "user", content: "repeat my prompt", timestamp: 1 }] },
				options: { maxTokens: 7 },
			},
		};
		for (const payload of [
			{ ...recipe.payload, options: { sessionId: sessionSecret } },
			{ ...recipe.payload, options: { headers: { authorization: `Bearer ${owner}` } } },
			...[owner, member, pinnedKey, refreshSecret].map(secret => ({
				...recipe.payload,
				context: { messages: [{ role: "user", content: `This is ${secret}` }] },
			})),
		]) {
			expect((await h.request("PUT", presetsPath, { ...recipe, payload })).status).toBe(400);
		}
		expect((await h.request("PUT", presetsPath, recipe)).status).toBe(200);
		expect(h.sent).toEqual([]);
		const lookup = `?model=${encodeURIComponent(unlisted)}`;
		const list = await readJson<{ presets: unknown[] }>(h.request("GET", `${presetsPath}${lookup}`));
		expect(list.presets).toEqual([
			{ name: recipe.name, model: unlisted, credentialId: h.primary, endpoint: recipe.endpoint },
		]);
		const run = () =>
			readJson<{ requestId: string }>(h.request("POST", replayPath, { name: recipe.name, model: unlisted }));
		const before = await run();
		await h.restart();
		const after = await run();
		expect(h.sent).toHaveLength(2);
		for (const sent of h.sent) {
			expect(sent).toMatchObject({
				authorization: `Bearer ${pinnedKey}`,
				path: "/v1/chat/completions",
				body: {
					model: "diagnostic-unlisted",
					messages: [{ role: "user", content: "repeat my prompt" }],
				},
			});
		}
		expect(after).toMatchObject({
			ok: true,
			model: { provider: "openai", listed: false, id: null },
			endpoint: recipe.endpoint,
			credentialId: h.primary,
			failedStage: null,
			attempts: 1,
		});
		expect(before).toEqual({ ...after, requestId: before.requestId });
		expect(after.requestId).not.toBe(before.requestId);
		assertRedacted({ before, after, list });
		assertRedacted(await Bun.file(file).text());
		const db = new Database(file, { readonly: true });
		try {
			const rows = db.query("SELECT * FROM gateway_probe_presets").all();
			expect(rows).toHaveLength(1);
			assertRedacted(rows);
		} finally {
			db.close();
		}
		await h.storage.credentials.disable(h.primary, "test removed selected row");
		const refused = await run();
		expect(refused).toMatchObject({
			credentialId: h.primary,
			failedStage: "credential_selection",
			attempts: 0,
			stages: expect.arrayContaining([stage("credential_selection", "binding_changed", 403)]),
		});
		expect(h.sent).toHaveLength(2);
		expect((await h.request("DELETE", `${presetsPath}${lookup}&name=hello`)).status).toBe(200);
		expect((await h.request("POST", replayPath, { name: recipe.name, model: unlisted })).status).toBe(404);
	} finally {
		await h.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});
