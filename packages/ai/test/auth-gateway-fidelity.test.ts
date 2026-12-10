import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	SimpleStreamOptions,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { withOfficialAnthropicEndpoint } from "./helpers";

withOfficialAnthropicEndpoint();

const MAX = 4096;
const SESSION = "00000000-0000-4000-8000-000000000735";
const BEARER = "gateway-fidelity-test";
const MEMBER = "gateway-fidelity-member";
const ANTHROPIC_KEY = "sk-ant-oat01-fidelity-test";
const CODEX_KEY = `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.test`;
const CREDENTIAL_SECRET = "fct_must_stay_on_server";
const DELIMITER = "</finished>";
const USER = "Read the tool output.";
const SYSTEM = "Answer concisely.";
const tool: Tool = {
	name: "lookup",
	description: "Look up a number",
	parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
};
const context: Context = {
	systemPrompt: [SYSTEM],
	messages: [{ role: "user", content: USER, timestamp: 0 }],
	tools: [tool],
};
const directOptions: SimpleStreamOptions = {
	maxTokens: MAX,
	sessionId: SESSION,
	promptCacheKey: SESSION,
	stopSequences: [DELIMITER],
	toolChoice: "auto",
	parallelToolCalls: false,
};
const anthropic = buildModel({
	id: "claude-opus-4-7",
	name: "Claude Opus 4.7",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	maxTokens: 32_768,
	contextWindow: 200_000,
	cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
});
const codex = buildModel({
	id: "gpt-5.3-codex-spark",
	name: "Codex Spark",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	preferWebsockets: false,
	input: ["text"],
	maxTokens: 32_768,
	contextWindow: 128_000,
	cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
});

const routes = ["chat/completions", "responses", "messages", "pi/stream"] as const;
type Route = (typeof routes)[number];
type Wire = Record<string, unknown>;

function requestBody(route: Route, model: Model<Api>, stream: boolean): Wire {
	const selector = `${model.provider}/${model.id}`;
	const messages = [{ role: "user", content: USER }];
	const fn = { name: tool.name, description: tool.description, parameters: tool.parameters };
	switch (route) {
		case "chat/completions":
			return {
				model: selector,
				messages: [{ role: "system", content: SYSTEM }, ...messages],
				max_completion_tokens: MAX,
				stop: DELIMITER,
				tools: [{ type: "function", function: fn }],
				tool_choice: "auto",
				parallel_tool_calls: false,
				stream,
			};
		case "responses":
			return {
				model: selector,
				input: messages,
				instructions: SYSTEM,
				max_output_tokens: MAX,
				stop: DELIMITER,
				tools: [{ type: "function", ...fn }],
				tool_choice: "auto",
				parallel_tool_calls: false,
				stream,
			};
		case "messages":
			return {
				model: selector,
				system: SYSTEM,
				messages,
				max_tokens: MAX,
				stop_sequences: [DELIMITER],
				tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }],
				tool_choice: { type: "auto", disable_parallel_tool_use: true },
				stream,
			};
		case "pi/stream":
			return { modelId: selector, context, options: directOptions, stream };
	}
}

function anthropicEvents(
	delta: Wire,
	blocks: Wire[] = [
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Result." } },
		{ type: "content_block_stop", index: 0 },
	],
): Wire[] {
	return [
		{
			type: "message_start",
			message: {
				id: "msg_fidelity",
				type: "message",
				role: "assistant",
				model: anthropic.id,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 12, output_tokens: 0 },
			},
		},
		...blocks,
		{ type: "message_delta", delta, usage: { output_tokens: 4 } },
		{ type: "message_stop" },
	];
}

async function fixture(model: Model<Api>, key: string, initialEvents: Wire[]) {
	let events = initialEvents;
	const sent: { body: Wire; auth: string | null; url: string }[] = [];
	const transport: FetchImpl = async (input, init) => {
		const req = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
		const bytes = new Uint8Array(await req.arrayBuffer());
		const encoding = req.headers.get("content-encoding");
		const raw =
			encoding === "zstd" ? Bun.zstdDecompressSync(bytes) : encoding === "gzip" ? Bun.gunzipSync(bytes) : bytes;
		sent.push({
			body: JSON.parse(new TextDecoder().decode(raw)),
			auth: req.headers.get("authorization"),
			url: req.url,
		});
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
	});
	await storage.credentials.set(model.provider, {
		type: "oauth",
		access: key,
		refresh: "unused-fake-refresh",
		expires: Date.now() + 3_600_000,
	});
	const rowId = storage.credentials.list(model.provider)[0].id;
	const gateway = startAuthGateway({
		storage,
		bind: "127.0.0.1:0",
		bearerTokens: [BEARER],
		clients: [{ name: "fixture-member", tokenSha256: new Bun.CryptoHasher("sha256").update(MEMBER).digest("hex") }],
		version: "test",
		fetch: transport,
		resolveModel: id => (id === `${model.provider}/${model.id}` ? model : undefined),
	});
	return {
		sent,
		respond(next: Wire[]): void {
			events = next;
		},
		direct(ctx = context, options = directOptions): Promise<AssistantMessage> {
			return completeSimple(model, ctx, {
				...options,
				apiKey: key,
				credentialId: rowId,
				fetch: transport,
				providerSessionState: new Map(),
			});
		},
		request(route: Route, stream: boolean, fields: Wire = {}, session = SESSION, scoped = false): Promise<Response> {
			return fetch(`${gateway.url}/v1/${route}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${scoped ? MEMBER : BEARER}`,
					"content-type": "application/json",
					"x-session-id": session,
					...(scoped ? {} : { "x-neopi-credential-id": String(rowId) }),
				},
				body: JSON.stringify({ ...requestBody(route, model, stream), ...fields }),
			});
		},
		url: gateway.url,
		async [Symbol.asyncDispose]() {
			await gateway.close();
			storage.close();
		},
	};
}

function frames(text: string): Wire[] {
	return text
		.split("\n")
		.filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
		.map(line => JSON.parse(line.slice(6)));
}

for (const route of routes) {
	for (const stream of [false, true]) {
		test(`${route} ${stream ? "SSE" : "JSON"}: same Claude OAuth shaping, tools and matched stop as direct`, async () => {
			await using f = await fixture(
				anthropic,
				ANTHROPIC_KEY,
				anthropicEvents({ stop_reason: "stop_sequence", stop_sequence: DELIMITER }),
			);
			const direct = await f.direct();
			expect(direct.stopSequence).toBe(DELIMITER);
			const response = await f.request(route, stream);
			const text = await response.text();
			expect(response.status).toBe(200);
			expect(f.sent).toHaveLength(2);
			const [reference, bridged] = f.sent;
			expect(bridged.auth).toBe(`Bearer ${ANTHROPIC_KEY}`);
			expect(bridged.url).toBe(reference.url);
			expect(bridged.body).toEqual(reference.body);
			expect(bridged.body).toMatchObject({
				stop_sequences: [DELIMITER],
				tool_choice: { type: "auto", disable_parallel_tool_use: true },
				stream: true,
			});
			expect(bridged.body.system).toEqual(
				expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("Claude Code") })]),
			);
			const parts = stream ? frames(text) : [JSON.parse(text)];
			switch (route) {
				case "messages":
					expect(parts).toContainEqual(
						expect.objectContaining(
							stream
								? {
										type: "message_delta",
										delta: expect.objectContaining({
											stop_reason: "stop_sequence",
											stop_sequence: DELIMITER,
										}),
									}
								: { stop_reason: "stop_sequence", stop_sequence: DELIMITER },
						),
					);
					break;
				case "chat/completions":
					expect(parts).toContainEqual(
						expect.objectContaining({
							choices: [expect.objectContaining({ finish_reason: "stop", stop_sequence: DELIMITER })],
						}),
					);
					break;
				case "responses":
					expect(parts).toContainEqual(
						expect.objectContaining(
							stream
								? {
										type: "response.completed",
										response: expect.objectContaining({ stop_sequence: DELIMITER }),
									}
								: { status: "completed", stop_sequence: DELIMITER },
						),
					);
					break;
				case "pi/stream":
					expect(parts).toContainEqual(
						expect.objectContaining({ message: expect.objectContaining({ stopSequence: DELIMITER }) }),
					);
					break;
			}
		});

		test(`${route} ${stream ? "SSE" : "JSON"}: Claude refusal carries diagnostics but never credit or frozen payload`, async () => {
			const details = {
				type: "refusal",
				category: "reasoning_extraction",
				explanation: "The provider declined this turn.",
			};
			await using f = await fixture(
				anthropic,
				ANTHROPIC_KEY,
				anthropicEvents({
					stop_reason: "refusal",
					stop_details: { ...details, fallback_credit_token: CREDENTIAL_SECRET, fallback_has_prefill_claim: true },
				}),
			);
			const response = await f.request(route, stream, {}, SESSION, true);
			const text = await response.text();
			expect(response.status).toBe(200);
			const parts = stream ? frames(text) : [JSON.parse(text)];
			expect(text).not.toContain(CREDENTIAL_SECRET);
			expect(text).not.toContain(ANTHROPIC_KEY);
			expect(text).not.toContain("fallbackCreditHandle");
			expect(text).not.toContain("credentialId");
			switch (route) {
				case "messages":
					expect(parts).toContainEqual(
						expect.objectContaining(
							stream
								? {
										type: "message_delta",
										delta: expect.objectContaining({ stop_reason: "refusal", stop_details: details }),
									}
								: { stop_reason: "refusal", stop_details: details },
						),
					);
					break;
				case "chat/completions":
					expect(parts).toContainEqual(
						expect.objectContaining({
							choices: [
								expect.objectContaining({
									finish_reason: "content_filter",
									stop_details: details,
									...(stream ? {} : { message: expect.objectContaining({ refusal: details.explanation }) }),
								}),
							],
						}),
					);
					if (stream)
						expect(parts).toContainEqual(
							expect.objectContaining({
								choices: [expect.objectContaining({ delta: { refusal: details.explanation } })],
							}),
						);
					break;
				case "responses": {
					const output = expect.arrayContaining([
						expect.objectContaining({ content: [{ type: "refusal", refusal: details.explanation }] }),
					]);
					const terminal = expect.objectContaining({ status: "completed", stop_details: details, output });
					expect(parts).toContainEqual(
						stream ? expect.objectContaining({ type: "response.completed", response: terminal }) : terminal,
					);
					if (stream)
						expect(parts).toContainEqual(
							expect.objectContaining({ type: "response.refusal.delta", delta: details.explanation }),
						);
					break;
				}
				case "pi/stream": {
					const message = expect.objectContaining({ stopReason: "error", stopDetails: details });
					expect(parts).toContainEqual(
						stream
							? expect.objectContaining({ type: "error", error: message })
							: expect.objectContaining({ message }),
					);
					break;
				}
			}
		});
	}
}

test("Messages keeps a distinct sensitive stop even when the upstream details say refusal", async () => {
	await using f = await fixture(
		anthropic,
		ANTHROPIC_KEY,
		anthropicEvents({ stop_reason: "sensitive", stop_details: { type: "refusal", category: "policy" } }),
	);
	const response = await f.request("messages", false);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		stop_reason: "sensitive",
		stop_details: { type: "sensitive", category: "policy" },
	});
});

for (const disabled of [true, false]) {
	test(`Messages forwards explicit disable_parallel_tool_use=${disabled} to Claude`, async () => {
		await using f = await fixture(anthropic, ANTHROPIC_KEY, anthropicEvents({ stop_reason: "end_turn" }));
		const response = await f.request("messages", false, {
			tool_choice: { type: "auto", disable_parallel_tool_use: disabled },
		});
		expect(response.status).toBe(200);
		await response.text();
		expect(f.sent[0]?.body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: disabled });
	});
}

test("Claude signed and redacted blocks survive the Messages tool round trip", async () => {
	const thinking = { type: "thinking", thinking: "Use the lookup tool.", signature: "fixture_signature" };
	const redacted = { type: "redacted_thinking", data: "opaque_signed_bytes" };
	const call = { type: "tool_use", id: "toolu_fidelity", name: "lookup", input: { n: 42 } };
	await using f = await fixture(
		anthropic,
		ANTHROPIC_KEY,
		anthropicEvents({ stop_reason: "tool_use" }, [
			{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thinking.thinking } },
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: thinking.signature } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: redacted },
			{ type: "content_block_stop", index: 1 },
			{ type: "content_block_start", index: 2, content_block: { ...call, input: {} } },
			{
				type: "content_block_delta",
				index: 2,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
			},
			{ type: "content_block_stop", index: 2 },
		]),
	);
	const reasoning = { ...directOptions, reasoning: Effort.High };
	const opts = { thinking: { type: "adaptive" }, output_config: { effort: "high" } };
	const assistant = await f.direct(context, reasoning);
	expect(assistant.stopReason).toBe("toolUse");
	const complete = await f.request("messages", false, opts);
	expect(complete.status).toBe(200);
	const wire = (await complete.json()) as { content: Wire[] };
	expect(wire.content).toEqual([thinking, redacted, call]);
	const chat = await f.request("chat/completions", false);
	expect(chat.status).toBe(200);
	const chatText = await chat.text();
	expect(chatText).toContain(thinking.thinking);
	expect(chatText).not.toContain(redacted.data);
	const streamed = await f.request("messages", true, opts);
	const events = frames(await streamed.text());
	expect(events).toContainEqual({
		type: "content_block_delta",
		index: 0,
		delta: { type: "signature_delta", signature: thinking.signature },
	});
	expect(events).toContainEqual({ type: "content_block_start", index: 1, content_block: redacted });
	expect(events).toContainEqual(
		expect.objectContaining({
			type: "content_block_start",
			index: 2,
			content_block: expect.objectContaining({ id: call.id }),
		}),
	);
	f.respond(anthropicEvents({ stop_reason: "end_turn" }));
	// A cold session proves full replay, rather than Anthropic thread append
	// which would send only the new tool result and hide changes to history.
	const replaySession = "00000000-0000-4000-8000-000000000736";
	await f.direct(
		{
			...context,
			messages: [
				...context.messages,
				assistant,
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: tool.name,
					content: [{ type: "text", text: "42" }],
					isError: false,
					timestamp: 0,
				},
			],
		},
		{ ...reasoning, sessionId: replaySession, promptCacheKey: replaySession },
	);
	const replay = await f.request(
		"messages",
		false,
		{
			...opts,
			messages: [
				{ role: "user", content: USER },
				{ role: "assistant", content: wire.content },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "42" }] },
			],
		},
		replaySession,
	);
	expect(replay.status).toBe(200);
	await replay.text();
	const [directReplay, wireReplay] = f.sent.slice(-2);
	expect(wireReplay.body.messages).toEqual(directReplay.body.messages);
	expect(wireReplay.body.messages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				role: "assistant",
				content: [thinking, redacted, expect.objectContaining({ ...call, name: "_lookup" })],
			}),
		]),
	);
});

for (const option of [{ previous_response_id: "resp_saved" }, { store: true }]) {
	test(`Responses rejects ${Object.keys(option)[0]} before calling upstream`, async () => {
		await using f = await fixture(anthropic, ANTHROPIC_KEY, anthropicEvents({ stop_reason: "end_turn" }));
		const response = await f.request("responses", false, option);
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("send full context");
		expect(f.sent).toHaveLength(0);
	});
}

const usage = { input_tokens: 12, output_tokens: 4, total_tokens: 16 };
const refusalPart = { type: "refusal", refusal: "I cannot do that." };
const ordinaryPart = { type: "output_text", text: "A note: ", annotations: [] };
const reasoningItem = { type: "reasoning", id: "rs_fidelity", summary: [], encrypted_content: "opaque-codex-blob" };
const messageItem = {
	type: "message",
	id: "msg_fidelity",
	status: "completed",
	role: "assistant",
	content: [ordinaryPart, refusalPart],
};
const codexOutput: Wire[] = [
	{ type: "response.output_item.added", output_index: 0, item: { ...reasoningItem, encrypted_content: undefined } },
	{ type: "response.output_item.done", output_index: 0, item: reasoningItem },
	{
		type: "response.output_item.added",
		output_index: 1,
		item: { ...messageItem, status: "in_progress", content: [] },
	},
	{ type: "response.content_part.added", output_index: 1, content_index: 0, part: { ...ordinaryPart, text: "" } },
	{ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: ordinaryPart.text },
	{ type: "response.content_part.added", output_index: 1, content_index: 1, part: { ...refusalPart, refusal: "" } },
	{ type: "response.refusal.delta", output_index: 1, content_index: 1, delta: refusalPart.refusal },
	{ type: "response.output_item.done", output_index: 1, item: messageItem },
	{ type: "response.completed", response: { id: "resp_fidelity", status: "completed", usage } },
];

for (const stream of [false, true]) {
	test(`Responses ${stream ? "SSE" : "JSON"} keeps Codex encrypted reasoning and native refusal parts, including replay`, async () => {
		await using f = await fixture(codex, CODEX_KEY, codexOutput);
		const assistant = await f.direct();
		const response = await f.request("responses", stream);
		const data = await response.text();
		expect(response.status).toBe(200);
		const output = expect.arrayContaining([
			expect.objectContaining(reasoningItem),
			expect.objectContaining(messageItem),
		]);
		if (stream) {
			const events = frames(data);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "response.output_text.delta", content_index: 0, delta: ordinaryPart.text }),
			);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "response.refusal.delta", content_index: 1, delta: refusalPart.refusal }),
			);
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "response.output_item.done",
					item: expect.objectContaining(reasoningItem),
				}),
			);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "response.completed", response: expect.objectContaining({ output }) }),
			);
		} else {
			expect(JSON.parse(data)).toMatchObject({ status: "completed", output });
		}
		const followup = { role: "user", content: "Continue" } as const;
		await f.direct({ ...context, messages: [...context.messages, assistant, { ...followup, timestamp: 1 }] });
		const replay = await f.request("responses", false, {
			input: [
				{ role: "user", content: [{ type: "input_text", text: USER }] },
				reasoningItem,
				messageItem,
				{ role: "user", content: [{ type: "input_text", text: followup.content }] },
			],
		});
		expect(replay.status).toBe(200);
		await replay.text();
		const [directReplay, wireReplay] = f.sent.slice(-2);
		expect(wireReplay.auth).toBe(directReplay.auth);
		expect(wireReplay.body.input).toEqual(directReplay.body.input);
		expect(wireReplay.body.input).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "reasoning", encrypted_content: reasoningItem.encrypted_content }),
				expect.objectContaining({ type: "message", content: [ordinaryPart, refusalPart] }),
			]),
		);
	});

	for (const reason of ["max_output_tokens", "content_filter"]) {
		test(`Responses ${stream ? "SSE" : "JSON"} distinguishes Codex ${reason} from other incomplete stops`, async () => {
			await using f = await fixture(codex, CODEX_KEY, [
				...codexOutput.slice(2, 5),
				{ type: "response.output_item.done", output_index: 1, item: { ...messageItem, content: [ordinaryPart] } },
				{
					type: "response.incomplete",
					response: { id: "resp_incomplete", status: "incomplete", incomplete_details: { reason }, usage },
				},
			]);
			const response = await f.request("responses", stream);
			const data = await response.text();
			expect(response.status).toBe(200);
			const terminal = { status: "incomplete", incomplete_details: { reason } };
			if (stream)
				expect(frames(data)).toContainEqual(
					expect.objectContaining({ type: "response.incomplete", response: expect.objectContaining(terminal) }),
				);
			else expect(JSON.parse(data)).toMatchObject(terminal);
		});
	}
}

test("NeoPi using the Chat gateway recovers the refusal kind rather than generic content_filter", async () => {
	const details = { type: "refusal", category: "reasoning_extraction", explanation: "An upstream diagnostic." };
	await using f = await fixture(
		anthropic,
		ANTHROPIC_KEY,
		anthropicEvents({ stop_reason: "refusal", stop_details: details }),
	);
	const chat = buildModel({
		id: `anthropic/${anthropic.id}`,
		name: "Gateway Chat",
		api: "openai-completions",
		provider: "openai",
		baseUrl: `${f.url}/v1`,
		reasoning: false,
		input: ["text"],
		maxTokens: MAX,
		contextWindow: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const result = await completeSimple(chat, { messages: context.messages }, { maxTokens: MAX, apiKey: BEARER });
	expect(result).toMatchObject({ stopReason: "error", stopDetails: details, errorMessage: details.explanation });
});

test("a bare Chat content_filter keeps the ordinary provider error contract", async () => {
	const chat = buildModel({
		id: "gpt-4o",
		name: "Mock Chat",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://chat-upstream.test/v1",
		reasoning: false,
		input: ["text"],
		maxTokens: MAX,
		contextWindow: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const chunk = {
		id: "chat-filter",
		object: "chat.completion.chunk",
		model: chat.id,
		created: 1,
		choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
	};
	const result = await completeSimple(
		chat,
		{ messages: context.messages },
		{
			apiKey: "fake-provider-key",
			fetch: async () =>
				new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				}),
		},
	);
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe("Provider finish_reason: content_filter");
	expect(result.stopDetails).toBeUndefined();
});
