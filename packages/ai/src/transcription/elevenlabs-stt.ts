import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";
import { logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { speechUsage } from "../speech/transport";
import { wavDurationSeconds } from "../speech/wav";
import { transcriptionResponseError } from "./errors";
import type { TranscriptionOptions } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

const ELEVENLABS_STT_TIMEOUT_MS = 10 * 60_000;

async function deleteTranscript(fetchImpl: FetchImpl, url: string, headers: Record<string, string>): Promise<void> {
	try {
		const response = await fetchImpl(url, { method: "DELETE", headers, signal: AbortSignal.timeout(5_000) });
		await response.body?.cancel();
		if (!response.ok) logger.debug("ElevenLabs transcript deletion was rejected", { status: response.status });
	} catch (error) {
		logger.debug("ElevenLabs transcript deletion failed", { error });
	}
}

export async function transcribeElevenLabs(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	const form = new FormData();
	form.set("model_id", model.requestModelId ?? model.id);
	const language = request.language?.trim();
	if (language && language.toLowerCase() !== "auto") form.set("language_code", language);
	if (request.temperature !== undefined) form.set("temperature", String(request.temperature));
	const audio = request.audio instanceof Blob ? request.audio : new Blob([request.audio], { type: request.mimeType });
	form.set("file", audio, request.fileName?.trim() || "dictation.wav");

	const url = `${model.baseUrl.replace(/\/+$/, "")}/v1/speech-to-text`;
	const timeout = AbortSignal.timeout(ELEVENLABS_STT_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const fetchImpl = options.fetch ?? fetch;
	const { body, headers } = await withAuth(
		options.apiKey,
		async key => {
			const configuredHeaders = model.resolveHeaders ? await model.resolveHeaders(signal) : model.headers;
			const headers = {
				...configuredHeaders,
				"xi-api-key": key,
				Accept: "application/json",
				"User-Agent": USER_AGENT,
			};
			const response = await fetchImpl(url, { method: "POST", headers, body: form, signal });
			if (!response.ok) throw await transcriptionResponseError(response, model);
			try {
				const body: unknown = await response.json();
				return { body, headers };
			} catch (cause) {
				throw new AIError.ProviderResponseError(
					`${model.provider}/${model.id} transcription response is malformed JSON`,
					{ provider: model.provider, kind: "envelope", cause },
				);
			}
		},
		{ signal },
	);
	if (!body || typeof body !== "object" || !("text" in body) || typeof body.text !== "string") {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription response is malformed: expected a text string`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const duration =
		"audio_duration_secs" in body &&
		typeof body.audio_duration_secs === "number" &&
		Number.isFinite(body.audio_duration_secs) &&
		body.audio_duration_secs >= 0
			? body.audio_duration_secs
			: undefined;
	const seconds = duration ?? (await wavDurationSeconds(request.audio));
	if ("transcription_id" in body && typeof body.transcription_id === "string" && body.transcription_id) {
		// Do not leave private dictation in the provider's transcript history.
		void deleteTranscript(fetchImpl, `${url}/transcripts/${encodeURIComponent(body.transcription_id)}`, headers);
	}
	return {
		text: body.text.trim(),
		language: "language_code" in body && typeof body.language_code === "string" ? body.language_code : undefined,
		duration,
		seconds,
		usage: speechUsage(model, { audioInputSeconds: seconds }),
	};
}
