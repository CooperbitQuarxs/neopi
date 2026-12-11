import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { ProviderResponseError, ValidationError } from "../src/error";
import { DEFAULT_ASSEMBLYAI_VOICE, synthesizeAssemblyAiSpeech } from "../src/speech/assemblyai-tts";
import { SpeechApiError } from "../src/speech/transport";
import { encodePcm16Wav, wavDurationSeconds } from "../src/speech/wav";
import { transcribeAssemblyAi } from "../src/transcription/assemblyai-stt";
import { TranscriptionApiError } from "../src/transcription/errors";

const speechUrl = "https://tts.example/v1";
const transcriptionUrl = "https://stt.example/v2";
const uploadUrl = "https://uploads.example/audio";
const wav = encodePcm16Wav(new Uint8Array(32_000), 16_000);
const transcriptionRequest = { audio: wav, mimeType: "audio/wav", responseFormat: "json" } as const;
const key = "selected-credential";

function assemblyAiModel(api: "assemblyai-tts" | "assemblyai-stt", requestModelId?: string) {
	const tts = api === "assemblyai-tts";
	const id = tts ? "assemblyai-tts-1-1" : "assemblyai-stt-3-7";
	return buildModel({
		id,
		name: id,
		api,
		provider: "assemblyai",
		baseUrl: `${tts ? speechUrl : transcriptionUrl}/`,
		requestModelId,
		reasoning: false,
		input: ["text"],
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			speech: tts ? { inputCharactersPerMillion: 15 } : { audioInputPerHour: 0.21 },
		},
		contextWindow: null,
		maxTokens: null,
		kind: tts ? "tts" : "stt",
		headers: { "X-Project": "custom" },
	});
}

describe("AssemblyAI transcription", () => {
	it("uploads raw audio, polls the selected model and deletes the transcript and upload", async () => {
		const calls: string[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			expect(headers.get("authorization")).toBe(key);
			expect(headers.get("x-project")).toBe("custom");
			calls.push(`${init?.method} ${new URL(url).pathname}`);
			if (url === `${transcriptionUrl}/upload`) {
				expect(headers.get("content-type")).toBe("application/octet-stream");
				expect(init?.body).toBe(wav);
				return Response.json({ upload_url: uploadUrl });
			}
			if (url === `${transcriptionUrl}/transcript`) {
				expect(JSON.parse(String(init?.body))).toEqual({
					audio_url: uploadUrl,
					speech_models: ["wire-model"],
					language_code: "en",
				});
				return Response.json({ id: "job", status: "queued" });
			}
			expect(url).toBe(`${transcriptionUrl}/transcript/job`);
			if (init?.method === "DELETE") return new Response(null, { status: 500 });
			return Response.json({ status: "completed", text: " Hello. ", language_code: "en", audio_duration: 2 });
		};
		const result = await transcribeAssemblyAi(
			assemblyAiModel("assemblyai-stt", "wire-model"),
			{ ...transcriptionRequest, language: " en " },
			{ apiKey: key, fetch: fetchImpl },
		);
		expect(calls).toEqual([
			"POST /v2/upload",
			"POST /v2/transcript",
			"GET /v2/transcript/job",
			"DELETE /v2/transcript/job",
		]);
		expect(result).toMatchObject({ text: "Hello.", language: "en", seconds: 2, duration: 2 });
		expect(result.usage.speech).toEqual({ audioInputSeconds: 2 });
		expect(result.usage.cost.total).toBeCloseTo((2 * 0.21) / 3_600, 10);
	});

	it("requests detection for auto and prices WAV duration when none is reported", async () => {
		const fetchImpl: FetchImpl = async (input, init) => {
			if (String(input).endsWith("/upload")) return Response.json({ upload_url: uploadUrl });
			if (init?.method === "DELETE") return new Response(null, { status: 204 });
			expect(JSON.parse(String(init?.body))).toEqual({
				audio_url: uploadUrl,
				speech_models: ["assemblyai-stt-3-7"],
				language_detection: true,
			});
			return Response.json({ id: "job", status: "completed", text: "Hello." });
		};
		const result = await transcribeAssemblyAi(
			assemblyAiModel("assemblyai-stt"),
			{ ...transcriptionRequest, language: "auto" },
			{
				apiKey: key,
				fetch: fetchImpl,
			},
		);
		expect(result.seconds).toBe(1);
		expect(result.usage.cost.total).toBeCloseTo(0.21 / 3_600, 10);
	});

	it("reuploads audio on auth rotation instead of reusing another project's upload URL", async () => {
		const uploads: string[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const auth = new Headers(init?.headers).get("authorization");
			if (String(input).endsWith("/upload")) {
				uploads.push(String(auth));
				return Response.json({ upload_url: `${uploadUrl}/${uploads.length}` });
			}
			if (init?.method === "DELETE") return new Response(null, { status: 204 });
			expect(JSON.parse(String(init?.body)).audio_url).toBe(`${uploadUrl}/${uploads.length}`);
			return auth === "old-key"
				? new Response(null, { status: 401 })
				: Response.json({ id: "job", status: "completed", text: "Hello.", audio_duration: 1 });
		};
		const result = await transcribeAssemblyAi(assemblyAiModel("assemblyai-stt"), transcriptionRequest, {
			apiKey: ({ error }) => (error ? "new-key" : "old-key"),
			fetch: fetchImpl,
		});
		expect(uploads).toEqual(["old-key", "new-key"]);
		expect(result.text).toBe("Hello.");
	});

	it("deletes an already-created job even when the polling signal is canceled", async () => {
		const controller = new AbortController();
		const calls: string[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			calls.push(String(init?.method));
			if (String(input).endsWith("/upload")) return Response.json({ upload_url: uploadUrl });
			if (init?.method === "POST") {
				controller.abort();
				return Response.json({ id: "job", status: "queued" });
			}
			expect(init?.signal?.aborted).toBe(false);
			return new Response(null, { status: 204 });
		};
		await expect(
			transcribeAssemblyAi(assemblyAiModel("assemblyai-stt"), transcriptionRequest, {
				apiKey: key,
				fetch: fetchImpl,
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(calls).toEqual(["POST", "POST", "DELETE"]);
	});

	it("surfaces HTTP and malformed-body failures separately", async () => {
		const model = assemblyAiModel("assemblyai-stt");
		await expect(
			transcribeAssemblyAi(model, transcriptionRequest, {
				apiKey: key,
				fetch: async () => new Response("Upload failed", { status: 422 }),
			}),
		).rejects.toBeInstanceOf(TranscriptionApiError);
		await expect(
			transcribeAssemblyAi(model, transcriptionRequest, {
				apiKey: key,
				fetch: async () => new Response("not JSON"),
			}),
		).rejects.toBeInstanceOf(ProviderResponseError);
	});
});

describe("AssemblyAI speech synthesis", () => {
	it("requests buffered RIFF PCM16 and prices the provider-reported character count", async () => {
		const fetchImpl: FetchImpl = async (input, init) => {
			expect(String(input)).toBe(`${speechUrl}/speech`);
			expect(init?.method).toBe("POST");
			const headers = new Headers(init?.headers);
			expect(headers.get("authorization")).toBe(key);
			expect(headers.get("x-project")).toBe("custom");
			expect(JSON.parse(String(init?.body))).toEqual({
				text: "Bonjour.",
				voice_id: "aai-donatien",
				model_id: "wire-model",
				language: "french",
				encoding: "pcm_s16le",
				container: "wav",
				sample_rate: 16_000,
				stream: false,
			});
			return new Response(wav, { headers: { "x-tts-billed-characters": "7" } });
		};
		const result = await synthesizeAssemblyAiSpeech(
			assemblyAiModel("assemblyai-tts", "wire-model"),
			{
				text: "Bonjour.",
				voice: "aai-donatien",
				language: " fr-FR ",
				format: "wav",
				speed: 1,
				sampleRate: 16_000,
			},
			{ apiKey: key, fetch: fetchImpl },
		);
		expect(result.mimeType).toBe("audio/wav");
		expect(await wavDurationSeconds(result.audio)).toBe(1);
		expect(result.usage.speech).toEqual({ inputCharacters: 7 });
		expect(result.usage.cost.total).toBeCloseTo((7 * 15) / 1_000_000, 10);
	});

	it("requests native MP3 without a container and uses the default voice", async () => {
		const mp3 = new Uint8Array([0xff, 0xf3, 0x84]);
		const fetchImpl: FetchImpl = async (_input, init) => {
			expect(JSON.parse(String(init?.body))).toEqual({
				text: "Hello.",
				voice_id: DEFAULT_ASSEMBLYAI_VOICE,
				model_id: "assemblyai-tts-1-1",
				encoding: "mp3",
				bit_rate: 48_000,
				stream: false,
			});
			return new Response(mp3);
		};
		const result = await synthesizeAssemblyAiSpeech(
			assemblyAiModel("assemblyai-tts"),
			{
				text: "Hello.",
				format: "mp3",
				bitRate: 48_000,
			},
			{ apiKey: key, fetch: fetchImpl },
		);
		expect(result.mimeType).toBe("audio/mpeg");
		expect(result.audio).toEqual(mp3);
		expect(result.usage.speech).toEqual({ inputCharacters: 6 });
	});

	it("rejects unsupported speed and overlong text without sending a request", async () => {
		const model = assemblyAiModel("assemblyai-tts");
		const options = {
			apiKey: key,
			fetch: async () => {
				throw new Error("unexpected request");
			},
		};
		await expect(
			synthesizeAssemblyAiSpeech(model, { text: "Hello.", format: "mp3", speed: 1.1 }, options),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(
			synthesizeAssemblyAiSpeech(model, { text: "a".repeat(5_001), format: "wav" }, options),
		).rejects.toBeInstanceOf(ValidationError);
	});

	it("surfaces non-2xx responses as speech API errors", async () => {
		await expect(
			synthesizeAssemblyAiSpeech(
				assemblyAiModel("assemblyai-tts"),
				{ text: "Hello.", format: "mp3" },
				{
					apiKey: key,
					fetch: async () => new Response("Unknown voice", { status: 422 }),
				},
			),
		).rejects.toBeInstanceOf(SpeechApiError);
	});
});
