import { logger } from "@oh-my-pi/pi-utils";
import { classifyGatewayError } from "../../error/gateway";
import * as transcriptions from "../../providers/transcriptions-server";
import { transcribeAudio, type TranscriptionApi } from "../../transcription";
import { deterministicUuid } from "../../utils/deterministic-id";
import {
	type AuthGatewayRouteOptions,
	buildGatewayApiKeyResolver,
	gatewayRequestLogFields,
	mirrorRequestAbort,
	recordGatewayUsage,
	resolveGatewayApiKey,
} from "../dispatch";
import { gatewayResponseHeaders, json, resolveClientIdentity, codedErrorResponse } from "../http";

/** Transcription APIs this route serves; xAI STT stays unserved here, as before. */
const GATEWAY_TRANSCRIPTION_APIS: Partial<Record<string, true>> = {
	"openai-transcriptions": true,
	"assemblyai-stt": true,
	"elevenlabs-stt": true,
	"soniox-stt": true,
} satisfies Partial<Record<TranscriptionApi, true>>;

/** OpenAI-compatible `POST /v1/audio/transcriptions` gateway handler. */
export async function handleTranscriptions(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
): Promise<Response> {
	const startedAt = performance.now();
	const requestId = bootOpts.activityRequest?.id ?? crypto.randomUUID();
	const controller = mirrorRequestAbort(req);
	const aborted = (): Response => codedErrorResponse(499, "request_aborted", "client closed request");
	if (controller.signal.aborted) return aborted();

	let parsed: transcriptions.TranscriptionParsedRequest;
	try {
		parsed = await transcriptions.parseRequest(req);
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		const message = error instanceof Error ? error.message : String(error);
		const status = error instanceof transcriptions.TranscriptionWireError ? error.status : 400;
		return codedErrorResponse(status, "invalid_request_error", message);
	}
	if (controller.signal.aborted) return aborted();

	const model = bootOpts.resolveModel(parsed.modelId);
	if (!model) {
		return codedErrorResponse(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	}
	if (!GATEWAY_TRANSCRIPTION_APIS[model.api]) {
		const detail =
			model.api === "local-inference"
				? `Model ${parsed.modelId} runs on-device only and cannot be served by the auth gateway`
				: `Model ${parsed.modelId} does not support audio transcription`;
		return codedErrorResponse(400, "invalid_request_error", detail);
	}

	const client = resolveClientIdentity(req.headers);
	const sessionId = deterministicUuid(`transcriptions\u0000${model.provider}/${model.id}`);
	const apiKey = await resolveGatewayApiKey(bootOpts, model, sessionId, controller.signal, peer);
	if (controller.signal.aborted) return aborted();
	if ("status" in apiKey) {
		return codedErrorResponse(apiKey.status, apiKey.type, apiKey.message);
	}

	logger.info("auth-gateway request", {
		requestId,
		format: "transcriptions",
		model: parsed.modelId,
		resolvedProvider: model.provider,
		resolvedModel: model.id,
		stream: false,
		peer,
		...gatewayRequestLogFields(bootOpts, apiKey),
	});

	const releaseMeter = bootOpts.drain?.trackTurn?.(model.provider, "unbound");
	try {
		const result = await transcribeAudio(model, parsed.request, {
			apiKey: buildGatewayApiKeyResolver(
				bootOpts,
				model,
				sessionId,
				apiKey,
				controller.signal,
				"transcriptions",
				peer,
			),
			fetch: bootOpts.fetch,
			signal: controller.signal,
		});
		recordGatewayUsage(bootOpts, model, client, result.usage);
		return json(
			200,
			transcriptions.encodeResponse(result),
			gatewayResponseHeaders(model, { requestId, costUsd: result.usage.cost.total, startedAt }),
		);
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		const classified = classifyGatewayError(error);
		logger.warn("auth-gateway transcription failed", {
			format: "transcriptions",
			error: classified.message,
			peer,
		});
		return codedErrorResponse(classified.status, classified.type, classified.message);
	} finally {
		releaseMeter?.();
	}
}
