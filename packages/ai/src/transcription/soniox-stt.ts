import { scheduler, setTimeout as delay } from "node:timers/promises";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { speechUsage } from "../speech/transport";
import { wavDurationSeconds } from "../speech/wav";
import { transcriptionResponseError } from "./errors";
import type { TranscriptionOptions } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

const SONIOX_STT_TIMEOUT_MS = 10 * 60_000;

function responseError(model: Model<Api>, detail: string, cause?: unknown): AIError.ProviderResponseError {
	return new AIError.ProviderResponseError(`${model.provider}/${model.id} ${detail}`, {
		provider: model.provider,
		kind: "envelope",
		cause,
	});
}

function resourceId(body: Record<string, unknown>, model: Model<Api>): string {
	if (typeof body.id !== "string" || !body.id.trim()) {
		throw responseError(model, "returned a resource without an id");
	}
	return encodeURIComponent(body.id);
}

function transcriptLanguage(tokens: unknown): string | undefined {
	if (!Array.isArray(tokens)) return undefined;
	let language: string | undefined;
	for (const token of tokens as unknown[]) {
		if (!token || typeof token !== "object" || !("language" in token) || typeof token.language !== "string") continue;
		if (!token.language) continue;
		if (language && language !== token.language) return undefined;
		language = token.language;
	}
	return language;
}

/** Transcribe an uploaded file and remove both stored resources afterwards. */
export async function transcribeSoniox(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	const baseUrl = model.baseUrl.replace(/\/+$/, "");
	const timeout = AbortSignal.timeout(SONIOX_STT_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const fetchImpl = options.fetch ?? fetch;
	const language = request.language?.trim().toLowerCase().split(/[-_]/, 1)[0];
	const form = new FormData();
	const fileName = request.fileName?.trim() || "dictation.wav";
	form.append("file", new File([request.audio], fileName, { type: request.mimeType }));

	// A credential retry (including a retryable bare 429) uploads and transcribes again under the next key; the first job may also bill.
	return withAuth(
		options.apiKey,
		async key => {
			const configuredHeaders = model.resolveHeaders ? await model.resolveHeaders(signal) : model.headers;
			const headers = new Headers(configuredHeaders);
			headers.set("Authorization", `Bearer ${key}`);
			headers.set("Accept", "application/json");
			headers.set("User-Agent", USER_AGENT);
			headers.delete("Content-Type");
			const jsonHeaders = new Headers(headers);
			jsonHeaders.set("Content-Type", "application/json");

			const fetchJson = async (
				path: string,
				init?: RequestInit,
				requestSignal = signal,
			): Promise<Record<string, unknown>> => {
				const response = await fetchImpl(`${baseUrl}${path}`, { headers, ...init, signal: requestSignal });
				if (!response.ok) throw await transcriptionResponseError(response, model);
				let body: unknown;
				try {
					body = await response.json();
				} catch (cause) {
					requestSignal.throwIfAborted();
					throw responseError(model, "returned malformed JSON", cause);
				}
				if (!body || typeof body !== "object" || Array.isArray(body)) {
					throw responseError(model, "returned an invalid JSON envelope");
				}
				return body as Record<string, unknown>;
			};

			const remove = async (path: string, cleanupSignal = AbortSignal.timeout(5_000)) => {
				try {
					const response = await fetchImpl(`${baseUrl}${path}`, {
						method: "DELETE",
						headers,
						signal: cleanupSignal,
					});
					await response.body?.cancel();
				} catch {
					// Best effort: do not replace the result or the original error.
				}
			};

			const cleanupCanceledJob = async (jobPath: string, filePath: string) => {
				try {
					const cleanupSignal = AbortSignal.timeout(SONIOX_STT_TIMEOUT_MS);
					while (true) {
						const { status } = await fetchJson(jobPath, undefined, cleanupSignal);
						if (status === "completed" || status === "error") break;
						if (status !== "queued" && status !== "processing") return;
						await delay(2_000, undefined, { signal: cleanupSignal, ref: false });
					}
					await remove(jobPath, cleanupSignal);
					await remove(filePath, cleanupSignal);
				} catch {
					// Best effort after returning cancellation to the caller.
				}
			};

			const upload = await fetchJson("/files", { method: "POST", body: form });
			const filePath = `/files/${resourceId(upload, model)}`;
			let jobPath: string | undefined;
			let polling = false;
			try {
				let job = await fetchJson("/transcriptions", {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({
						model: model.requestModelId ?? model.id,
						file_id: upload.id,
						language_hints: language && language !== "auto" ? [language] : undefined,
						enable_language_identification: true,
					}),
				});
				jobPath = `/transcriptions/${resourceId(job, model)}`;
				let waitMs = 250;
				while (job.status === "queued" || job.status === "processing") {
					polling = true;
					await scheduler.wait(waitMs, { signal });
					job = await fetchJson(jobPath);
					waitMs = Math.min(waitMs * 2, 2_000);
				}
				polling = false;
				if (job.status === "error") {
					const detail = typeof job.error_message === "string" ? `: ${job.error_message}` : "";
					throw responseError(model, `transcription job failed${detail}`);
				}
				if (job.status !== "completed") throw responseError(model, "returned an unknown transcription status");

				const transcript = await fetchJson(`${jobPath}/transcript`);
				if (typeof transcript.text !== "string") {
					throw responseError(model, "returned a transcript without text");
				}
				const ms = job.audio_duration_ms;
				const duration = typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms / 1000 : undefined;
				const seconds = duration ?? (await wavDurationSeconds(request.audio));
				// The job and transcript endpoints do not expose billing token counts.
				return {
					text: transcript.text.trim(),
					language: transcriptLanguage(transcript.tokens),
					duration,
					seconds,
					usage: speechUsage(model, { audioInputSeconds: seconds }),
				};
			} catch (cause) {
				signal.throwIfAborted();
				throw cause;
			} finally {
				if (jobPath && polling && signal.aborted) {
					void cleanupCanceledJob(jobPath, filePath);
				} else {
					if (jobPath) await remove(jobPath);
					await remove(filePath);
				}
			}
		},
		{ signal },
	);
}
