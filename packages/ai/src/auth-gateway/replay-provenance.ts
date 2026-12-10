import { createHash } from "node:crypto";
import { $env, isRecord, stableStringifyJson } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { fingerprintCredential } from "../auth/credential-binding";
import { type ApiKeyResolver, NO_AUTH_SENTINEL, type ResolvedApiKey } from "../auth-retry";
import { resolveAnthropicBaseUrl } from "../providers/anthropic-http-options";
import { isAnthropicMessagesModel, isResponsesFamilyApi } from "../providers/transform-messages";
import type { Api, AssistantMessage, Context, Model, ProviderPayload, SimpleStreamOptions } from "../types";
import type { AuthGatewayRouteOptions } from "./dispatch";

const MAX_REPLAY_ARTIFACTS = 8192;
// Anything that can replace the selected credential or delegate to another account.
const ACCOUNT_HEADER =
	/^(?:authorization|proxy-authorization|api-key|x-api-key|x-goog-api-key|cookie|chatgpt-account-id|anthropic-user-profile-id|openai-project|openai-organization)$/i;

type Artifact = { kind: "responses" | "anthropic"; value: unknown };

function artifactKey(scope: string, kind: string, value: unknown): string {
	return createHash("sha256")
		.update(scope)
		.update("\0")
		.update(kind)
		.update("\0")
		.update(stableStringifyJson(value))
		.digest("hex");
}

function opaqueArtifact(block: AssistantMessage["content"][number], anthropic: boolean): Artifact | undefined {
	if (block.type === "thinking" && block.thinkingSignature) {
		try {
			const value: unknown = JSON.parse(block.thinkingSignature);
			if (isRecord(value) && value.type === "reasoning") {
				// The codec normalizes visible summaries. Hash the id, ciphertext,
				// and all other replay-bearing fields, not the display text.
				const { summary: _displaySummary, ...item } = value;
				return { kind: "responses", value: item };
			}
		} catch {
			// Claude signatures aren't serialized Responses reasoning items.
		}
		if (anthropic) return { kind: "anthropic", value: ["thinking", block.thinking, block.thinkingSignature] };
	}
	if (block.type === "redactedThinking") return { kind: "anthropic", value: ["redacted", block.data] };
	if (block.type === "anthropicServerTool") return { kind: "anthropic", value: ["server_tool", block.block] };
	return undefined;
}

function payloadNeedsProof(payload: ProviderPayload | undefined, assistant: boolean): boolean {
	if (payload?.type === "anthropicCompaction") return true;
	if (payload?.type !== "openaiResponsesHistory") return false;
	if (assistant || !Array.isArray(payload.items)) return true;
	return payload.items.some(
		item =>
			isRecord(item) &&
			(item.type === "reasoning" ||
				item.type === "compaction" ||
				item.type === "compaction_summary" ||
				"encrypted_content" in item),
	);
}

function replayScope(
	model: Model<Api>,
	key: ResolvedApiKey,
	options: SimpleStreamOptions,
	boot: AuthGatewayRouteOptions,
): string | undefined {
	if (
		model.resolveHeaders ||
		model.transport ||
		key.apiKey === NO_AUTH_SENTINEL ||
		Object.keys(model.headers ?? {}).some(name => ACCOUNT_HEADER.test(name)) ||
		Object.keys(options.headers ?? {}).some(name => ACCOUNT_HEADER.test(name))
	)
		return undefined;
	const deployment = isAnthropicMessagesModel(model) ? resolveAnthropicBaseUrl(model, key.apiKey) : model.baseUrl;
	if (!deployment) return undefined;
	const row =
		key.credentialId === undefined
			? undefined
			: boot.storage.credentials.list(model.provider).find(candidate => candidate.id === key.credentialId);
	const account = row
		? fingerprintCredential(row, key.apiKey)
		: key.credentialId === undefined
			? createHash("sha256").update(key.apiKey).digest("hex")
			: undefined;
	if (!account) return undefined;
	const azureOverrides =
		model.api === "azure-openai-responses"
			? [$env.AZURE_OPENAI_BASE_URL, $env.AZURE_OPENAI_RESOURCE_NAME]
			: undefined;
	return JSON.stringify([
		boot.client?.name,
		model.provider,
		model.api,
		model.id,
		deployment,
		azureOverrides,
		account,
		key.oauthIdentity?.inferenceRegion,
		options.userProfileId,
	]);
}

/** Bounded per router. Receipts store only digests, never histories or credentials. */
export class GatewayReplayProvenance {
	readonly #issued = new LRUCache<string, true>({ max: MAX_REPLAY_ARTIFACTS });

	bind(options: SimpleStreamOptions, boot: AuthGatewayRouteOptions, responsesIngress = false) {
		let issuance: { scope: string; model: Model<Api>; anthropic: boolean } | undefined;
		const wrap =
			(resolve: ApiKeyResolver): ApiKeyResolver =>
			async input => {
				const key = await resolve(input);
				if (!key || typeof key === "string") return key;
				return {
					...key,
					prepareContext: (context: Context, model: Model<Api>): Context => {
						// Runs after variant/glyph preparation, on every auth attempt.
						// A rotated credential never receives context prepared for its predecessor.
						const anthropic = isAnthropicMessagesModel(model);
						const responses = isResponsesFamilyApi(model.api);
						const scope = anthropic || responses ? replayScope(model, key, options, boot) : undefined;
						issuance = scope === undefined ? undefined : { scope, model, anthropic };
						const matches = (kind: string, value: unknown): boolean =>
							scope !== undefined && this.#issued.get(artifactKey(scope, kind, value)) === true;
						let messages: Context["messages"] | undefined;
						for (const [index, message] of context.messages.entries()) {
							if (message.role === "assistant") {
								let verified = false;
								let content: AssistantMessage["content"] | undefined;
								for (const [blockIndex, block] of message.content.entries()) {
									const artifact = opaqueArtifact(block, anthropic);
									if (
										!artifact ||
										((artifact.kind === "responses" ? responses : anthropic) &&
											matches(artifact.kind, artifact.value))
									) {
										verified ||= artifact !== undefined;
										content?.push(block);
										continue;
									}
									content ??= message.content.slice(0, blockIndex);
									// Claude's bound data stays out. A Responses summary is plaintext.
									if (artifact.kind === "responses" && block.type === "thinking" && block.thinking) {
										content.push({ type: "text", text: block.thinking });
									}
								}
								const providerPayload =
									payloadNeedsProof(message.providerPayload, true) &&
									!matches("payload", message.providerPayload)
										? undefined
										: message.providerPayload;
								// Caller-supplied row IDs are never proof. At this point only
								// verified opaque blocks remain, so ordinary Responses text and
								// tool history can also be adopted without blessing ciphertext.
								const credentialId = verified ? key.credentialId : undefined;
								const adopt = verified || (responsesIngress && responses);
								if (
									content ||
									adopt ||
									message.credentialId !== credentialId ||
									message.providerPayload !== providerPayload
								) {
									(messages ??= context.messages.slice())[index] = {
										...message,
										credentialId,
										providerPayload,
										content: content ?? message.content,
										...(adopt ? { api: model.api, model: model.id, provider: model.provider } : {}),
									};
								}
							} else if (
								(message.role === "user" || message.role === "developer") &&
								payloadNeedsProof(message.providerPayload, false) &&
								!matches("payload", message.providerPayload)
							) {
								(messages ??= context.messages.slice())[index] = { ...message, providerPayload: undefined };
							}
						}
						return messages ? { ...context, messages } : context;
					},
				};
			};
		return {
			wrap,
			record: (message: AssistantMessage): void => {
				if (
					issuance === undefined ||
					(message.stopReason !== "stop" && message.stopReason !== "toolUse" && message.stopReason !== "length")
				)
					return;
				const { scope, model, anthropic } = issuance;
				if (
					message.provider !== model.provider ||
					message.api !== model.api ||
					message.model !== model.id ||
					(message.upstreamModel !== undefined && message.upstreamModel !== model.id)
				)
					return;
				for (const block of message.content) {
					const artifact = opaqueArtifact(block, anthropic);
					if (artifact) this.#issued.set(artifactKey(scope, artifact.kind, artifact.value), true);
				}
				if (payloadNeedsProof(message.providerPayload, true))
					this.#issued.set(artifactKey(scope, "payload", message.providerPayload), true);
			},
		};
	}
}
