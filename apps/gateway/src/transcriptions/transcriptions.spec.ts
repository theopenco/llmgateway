import { describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	getLastDashScopeTranscriptionRequest,
	getLastGeminiTranscriptionRequest,
} from "@/test-utils/mock-openai-server.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import {
	buildTranscriptionForm,
	normalizeTranscriptionResponse,
} from "./providers.js";

describe("transcriptions", () => {
	const harness = createGatewayApiTestHarness();

	async function seedKeys(token: string, apiKeyId: string) {
		await db.insert(tables.apiKey).values({
			id: apiKeyId,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: `provider-key-xai-${apiKeyId}`,
			...encryptProviderKeyForStorage(
				"xai-test-key",
				`provider-key-xai-${apiKeyId}`,
				"org-id",
			),
			provider: "xai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	async function seedElevenLabsKey(apiKeyId: string) {
		await db.insert(tables.providerKey).values({
			id: `provider-key-elevenlabs-${apiKeyId}`,
			...encryptProviderKeyForStorage(
				"elevenlabs-test-key",
				`provider-key-elevenlabs-${apiKeyId}`,
				"org-id",
			),
			provider: "elevenlabs",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	async function seedGeminiKey(apiKeyId: string) {
		await db.insert(tables.providerKey).values({
			id: `provider-key-gemini-${apiKeyId}`,
			...encryptProviderKeyForStorage(
				"gemini-test-key",
				`provider-key-gemini-${apiKeyId}`,
				"org-id",
			),
			provider: "google-ai-studio",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	async function seedAlibabaKey(apiKeyId: string) {
		await db.insert(tables.providerKey).values({
			id: `provider-key-alibaba-${apiKeyId}`,
			...encryptProviderKeyForStorage(
				"alibaba-test-key",
				`provider-key-alibaba-${apiKeyId}`,
				"org-id",
			),
			provider: "alibaba",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	function buildForm(model: string, fileName = "audio.mp3"): FormData {
		const form = new FormData();
		form.append("model", model);
		form.append("language", "en");
		form.append(
			"file",
			new File([Buffer.from("MOCK_AUDIO_BYTES")], fileName, {
				type: "audio/mpeg",
			}),
		);
		return form;
	}

	test("/v1/audio/transcriptions transcribes audio and bills by duration", async () => {
		await seedKeys("real-token-stt", "token-id-stt");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt",
			},
			body: buildForm("grok-stt-2-0"),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.text).toBe("The balance is $167,983.15.");
		expect(json.duration).toBe(3.45);
		expect(Array.isArray(json.words)).toBe(true);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "xai/grok-stt-2-0");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.finishReason).toBe("stop");
		expect(log?.estimatedCost).toBe(false);
		// grok-stt-2.0 bills $0.10 per hour of input audio.
		expect(Number(log?.inputCost)).toBeCloseTo((3.45 / 3600) * 0.1, 10);
		expect(Number(log?.cost)).toBeCloseTo((3.45 / 3600) * 0.1, 10);
	});

	test("/v1/audio/transcriptions accepts a provider-pinned model id", async () => {
		await seedKeys("real-token-stt-pinned", "token-id-stt-pinned");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt-pinned",
			},
			body: buildForm("xai/grok-stt-2-0"),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.text).toBe("The balance is $167,983.15.");
	});

	test("/v1/audio/transcriptions rejects a deactivated mapping", async () => {
		await seedKeys("real-token-stt-retired", "token-id-stt-retired");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt-retired",
			},
			body: buildForm("grok-stt-1-0"),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("model_not_found");
	});

	test("/v1/audio/transcriptions maps ElevenLabs Scribe requests and responses", async () => {
		await seedKeys("real-token-scribe", "token-id-scribe");
		await seedElevenLabsKey("token-id-scribe");

		const form = buildForm("elevenlabs/scribe-v3");
		form.append("diarize", "true");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-scribe" },
			body: form,
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.text).toBe("Hello world.");
		expect(json.language).toBe("eng");
		expect(json.duration).toBe(7.2);
		expect(json.words).toEqual([
			{ text: "Hello", start: 0.1, end: 0.5, speaker: 0 },
			{ text: "world.", start: 0.6, end: 1.2, speaker: 1 },
		]);
		expect(json.mock_received).toBeUndefined();

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "elevenlabs/scribe-v3");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.estimatedCost).toBe(false);
		// scribe_v3 bills $0.20 per hour of input audio.
		expect(Number(log?.cost)).toBeCloseTo((7.2 / 3600) * 0.2, 10);
	});

	test("buildTranscriptionForm maps options onto Scribe fields", () => {
		const form = buildTranscriptionForm("elevenlabs", "scribe_v3", {
			language: "en",
			diarize: true,
			fillerWords: false,
			keyterms: [],
			url: "https://example.com/a.mp3",
		});
		expect(Object.fromEntries(form.entries())).toEqual({
			model_id: "scribe_v3",
			language_code: "en",
			diarize: "true",
			no_verbatim: "true",
			source_url: "https://example.com/a.mp3",
		});
		const verbatim = buildTranscriptionForm("elevenlabs", "scribe_v3", {
			diarize: false,
			fillerWords: true,
			keyterms: [],
			url: "https://example.com/a.mp3",
		});
		expect(verbatim.has("no_verbatim")).toBe(false);
		expect(
			normalizeTranscriptionResponse("xai", { text: "x", duration: 1 }),
		).toEqual({ text: "x", duration: 1 });
	});

	test("buildTranscriptionForm pins the xAI model before the file", () => {
		const form = buildTranscriptionForm("xai", "grok-voice-transcribe-2.0", {
			language: "en",
			diarize: false,
			fillerWords: false,
			keyterms: [],
			file: new File(["x"], "a.wav", { type: "audio/wav" }),
		});
		expect([...form.keys()]).toEqual(["model", "format", "language", "file"]);
		expect(form.get("model")).toBe("grok-voice-transcribe-2.0");
	});

	test("/v1/audio/transcriptions rejects keyterms for ElevenLabs Scribe", async () => {
		await seedKeys("real-token-scribe-kt", "token-id-scribe-kt");
		await seedElevenLabsKey("token-id-scribe-kt");

		const form = buildForm("scribe-v3");
		form.append("keyterm", "LLM Gateway");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-scribe-kt" },
			body: form,
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("unsupported_parameter");
		expect(json.error.param).toBe("keyterm");
	});

	test.each([
		{ model: "grok-stt-2-0", payload: { channels: [null], duration: 1 } },
		{
			model: "google-ai-studio/gemini-transcribe-1",
			payload: {
				steps: [
					{ type: "user_input", content: [{ type: "text", text: "Input" }] },
				],
			},
		},
	])(
		"rejects malformed transcript output for $model",
		async ({ model, payload }) => {
			await seedKeys("real-token-gemini-stt", "token-id-gemini-stt");
			await seedGeminiKey("token-id-gemini-stt");
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(Response.json(payload));
			try {
				const res = await app.request("/v1/audio/transcriptions", {
					method: "POST",
					headers: { Authorization: "Bearer real-token-gemini-stt" },
					body: buildForm(model),
				});
				expect(res.status).toBe(502);
				const [entry] = await waitForLogs(1);
				expect(entry.unifiedFinishReason).toBe("upstream_error");
				expect(Number(entry.cost)).toBe(0);
			} finally {
				spy.mockRestore();
			}
		},
	);

	async function seedProviderKey(provider: string, apiKeyId: string) {
		await db.insert(tables.providerKey).values({
			id: `provider-key-${provider}-${apiKeyId}`,
			...encryptProviderKeyForStorage(
				`${provider}-test-key`,
				`provider-key-${provider}-${apiKeyId}`,
				"org-id",
			),
			provider,
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	test.each([
		{
			provider: "groq",
			externalId: "whisper-large-v3-turbo",
			path: "/v1/audio/transcriptions",
			duration: 2.5,
			// Groq bills at least 10 seconds per request at $0.04/hour.
			expectedCost: (10 / 3600) * 0.04,
		},
		{
			provider: "deepinfra",
			externalId: "openai/whisper-large-v3-turbo",
			path: "/audio/transcriptions",
			duration: 2.5,
			expectedCost: (2.5 / 3600) * 0.012,
		},
		{
			provider: "prime-intellect",
			externalId: "openai/whisper-large-v3-turbo",
			path: "/v1/audio/transcriptions",
			duration: 2.5,
			expectedCost: (2.5 / 3600) * 0.04,
		},
	])(
		"/v1/audio/transcriptions maps Whisper on $provider",
		async ({ provider, externalId, path, duration, expectedCost }) => {
			await seedKeys(`real-token-whisper-${provider}`, `token-${provider}`);
			await seedProviderKey(provider, `token-${provider}`);
			const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					task: "transcribe",
					language: "en",
					duration,
					text: " Hello world.",
					words: [
						{ word: " Hello", start: 0.1, end: 0.5 },
						{ word: " world.", start: 0.6, end: 1.2 },
					],
					segments: null,
				}),
			);
			try {
				const res = await app.request("/v1/audio/transcriptions", {
					method: "POST",
					headers: { Authorization: `Bearer real-token-whisper-${provider}` },
					body: buildForm(`${provider}/whisper-large-v3-turbo`),
				});

				expect(res.status).toBe(200);
				expect(await res.json()).toMatchObject({
					text: "Hello world.",
					language: "en",
					duration,
					words: [
						{ text: "Hello", start: 0.1, end: 0.5 },
						{ text: "world.", start: 0.6, end: 1.2 },
					],
				});

				const [url, init] = spy.mock.calls[0] ?? [];
				expect(String(url)).toBe(`${harness.mockServerUrl}${path}`);
				const sent = init?.body as FormData;
				expect(sent.get("model")).toBe(externalId);
				expect(sent.get("response_format")).toBe("verbose_json");
				expect(sent.get("timestamp_granularities[]")).toBe("word");
				expect(sent.get("language")).toBe("en");
				expect(sent.get("file")).toBeInstanceOf(File);

				const logs = await waitForLogs(1);
				const log = logs.find(
					(l) => l.usedModel === `${provider}/whisper-large-v3-turbo`,
				);
				expect(log?.hasError).toBe(false);
				expect(Number(log?.cost)).toBeCloseTo(expectedCost, 10);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test.each([
		{ provider: "groq", field: "diarize", value: "true" },
		{ provider: "groq", field: "filler_words", value: "true" },
		{ provider: "groq", field: "keyterm", value: "LLM Gateway" },
		{ provider: "deepinfra", field: "url", value: "https://example.com/a.wav" },
		{
			provider: "prime-intellect",
			field: "url",
			value: "https://example.com/a.wav",
		},
	])(
		"/v1/audio/transcriptions rejects $field for Whisper on $provider",
		async ({ provider, field, value }) => {
			await seedKeys(`real-token-whisper-rej-${provider}`, `token-rej`);
			const form = new FormData();
			form.append("model", `${provider}/whisper-large-v3-turbo`);
			if (field !== "url") {
				form.append(
					"file",
					new File([Buffer.from("MOCK_AUDIO_BYTES")], "a.mp3", {
						type: "audio/mpeg",
					}),
				);
			}
			form.append(field, value);
			const res = await app.request("/v1/audio/transcriptions", {
				method: "POST",
				headers: {
					Authorization: `Bearer real-token-whisper-rej-${provider}`,
				},
				body: form,
			});
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.error.code).toBe("unsupported_parameter");
			expect(json.error.param).toBe(field);
		},
	);

	test("/v1/audio/transcriptions maps Voxtral on mistral and bills metered seconds", async () => {
		await seedKeys("real-token-voxtral", "token-id-voxtral");
		await seedProviderKey("mistral", "token-id-voxtral");
		const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({
				model: "voxtral-small-transcribe-3-1",
				text: "Hello world.",
				language: null,
				segments: [
					{
						type: "transcription_segment",
						text: "Hello world.",
						start: 0.1,
						end: 2.5,
						speaker_id: "speaker_1",
					},
				],
				usage: {
					prompt_audio_seconds: 2,
					prompt_tokens: 9,
					completion_tokens: 20,
					total_tokens: 404,
					prompt_tokens_details: { audio_tokens: 375 },
				},
			}),
		);
		try {
			const form = buildForm("mistral/voxtral-small-transcribe-3-1");
			form.append("diarize", "true");
			form.append("keyterm", "LLM Gateway");
			const res = await app.request("/v1/audio/transcriptions", {
				method: "POST",
				headers: { Authorization: "Bearer real-token-voxtral" },
				body: form,
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json).toMatchObject({
				text: "Hello world.",
				duration: 2,
				words: [],
				segments: [{ text: "Hello world.", start: 0.1, end: 2.5, speaker: 1 }],
				usage: { type: "duration", seconds: 2 },
			});

			const [url, init] = spy.mock.calls[0] ?? [];
			expect(String(url)).toBe(
				`${harness.mockServerUrl}/v1/audio/transcriptions`,
			);
			const sent = init?.body as FormData;
			expect(sent.get("model")).toBe("voxtral-small-transcribe-3-1");
			expect(sent.get("language")).toBe("en");
			expect(sent.get("diarize")).toBe("true");
			expect(sent.getAll("timestamp_granularities")).toEqual(["segment"]);
			expect(sent.getAll("context_bias")).toEqual(["LLM Gateway"]);
			expect(sent.get("file")).toBeInstanceOf(File);

			const logs = await waitForLogs(1);
			const log = logs.find(
				(l) => l.usedModel === "mistral/voxtral-small-transcribe-3-1",
			);
			expect(log?.hasError).toBe(false);
			// $0.24 per hour of audio, on the 2 metered seconds.
			expect(Number(log?.cost)).toBeCloseTo((2 / 3600) * 0.24, 10);
		} finally {
			spy.mockRestore();
		}
	});

	test("/v1/audio/transcriptions rejects filler_words for Voxtral", async () => {
		await seedKeys("real-token-voxtral-fw", "token-id-voxtral-fw");
		await seedProviderKey("mistral", "token-id-voxtral-fw");

		const form = buildForm("mistral/voxtral-mini-transcribe-3-1");
		form.append("filler_words", "true");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-voxtral-fw" },
			body: form,
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatchObject({
			param: "filler_words",
			code: "unsupported_parameter",
		});
	});

	test("buildTranscriptionForm forwards a Groq Whisper url", () => {
		const form = buildTranscriptionForm("groq", "whisper-large-v3-turbo", {
			diarize: false,
			fillerWords: false,
			keyterms: [],
			url: "https://example.com/a.mp3",
		});
		expect(Object.fromEntries(form.entries())).toEqual({
			model: "whisper-large-v3-turbo",
			response_format: "verbose_json",
			"timestamp_granularities[]": "word",
			url: "https://example.com/a.mp3",
		});
	});

	test("/v1/audio/transcriptions maps Gemini Transcribe requests and bills tokens", async () => {
		await seedKeys("real-token-gemini-stt", "token-id-gemini-stt");
		await seedGeminiKey("token-id-gemini-stt");

		const form = buildForm("google-ai-studio/gemini-transcribe-1");
		form.append("diarize", "true");
		form.append("keyterm", "LLM Gateway");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-gemini-stt" },
			body: form,
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.text).toBe("Hello world.");
		expect(json.language).toBe("en");
		// 180 audio tokens at 25 tokens per second.
		expect(json.duration).toBe(7.2);
		expect(json.words).toEqual([
			{ text: "Hello", start: 0.1, end: 0.5, speaker: 0 },
			{ text: "world.", start: 0.6, end: 1.2, speaker: 1 },
		]);
		expect(json.usage).toMatchObject({
			type: "tokens",
			input_tokens: 190,
			input_token_details: { audio_tokens: 180, text_tokens: 10 },
			output_tokens: 40,
			total_tokens: 230,
		});

		const upstream = getLastGeminiTranscriptionRequest();
		expect(upstream?.apiKey).toBe("gemini-test-key");
		expect(upstream?.url.includes("key=")).toBe(false);
		expect(upstream?.body).toEqual({
			model: "gemini-transcribe-1",
			input: [
				{
					type: "audio",
					data: Buffer.from("MOCK_AUDIO_BYTES").toString("base64"),
					mime_type: "audio/mpeg",
				},
			],
			generation_config: {
				transcription_config: {
					mode: {
						type: "verbatim",
						timestamp_granularities: ["word"],
						diarization_mode: "speaker",
					},
					language_codes: ["en"],
					custom_vocabulary: ["LLM Gateway"],
				},
			},
			store: false,
		});

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "google-ai-studio/gemini-transcribe-1",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.estimatedCost).toBe(false);
		expect(log?.promptTokens).toBe("190");
		expect(log?.completionTokens).toBe("40");
		// $1.25/M audio and text input, $7.50/M output.
		const inputCost = 190 * 1.25e-6;
		const outputCost = 40 * 7.5e-6;
		const expected = inputCost + outputCost;
		expect(Number(log?.inputCost)).toBeCloseTo(inputCost, 12);
		expect(Number(log?.outputCost)).toBeCloseTo(outputCost, 12);
		expect(Number(log?.cost)).toBeCloseTo(expected, 12);
		expect(json.usage.cost).toBeCloseTo(expected, 12);
	});

	test("/v1/audio/transcriptions maps Qwen-Audio-ASR requests and bills tokens", async () => {
		await seedKeys("real-token-qwen-asr", "token-id-qwen-asr");
		await seedAlibabaKey("token-id-qwen-asr");

		const form = buildForm("alibaba/qwen-audio-3.1-asr-flash");
		form.append("diarize", "true");
		form.append("keyterm", "LLM Gateway");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-qwen-asr" },
			body: form,
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.text).toBe("Hello world.");
		expect(json.duration).toBe(2);
		expect(json.words).toEqual([
			{ text: "Hello", start: 0.1, end: 0.5, speaker: 0 },
			{ text: "world", start: 0.6, end: 1.2, speaker: 1 },
		]);
		expect(json.usage).toMatchObject({
			type: "tokens",
			input_tokens: 40,
			output_tokens: 12,
			total_tokens: 52,
		});

		const upstream = getLastDashScopeTranscriptionRequest();
		expect(upstream?.authorization).toBe("Bearer alibaba-test-key");
		expect(upstream?.body).toEqual({
			model: "qwen-audio-3.1-asr-flash",
			input: {
				messages: [
					{
						role: "user",
						content: [
							{
								type: "input_audio",
								input_audio: {
									data: `data:audio/mpeg;base64,${Buffer.from("MOCK_AUDIO_BYTES").toString("base64")}`,
								},
							},
						],
					},
				],
			},
			parameters: {
				format: "mp3",
				language_hints: ["en"],
				speaker_diarization_enabled: true,
				vocabulary: { "LLM Gateway": 5 },
			},
		});

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "alibaba/qwen-audio-3.1-asr-flash",
		);
		expect(log?.hasError).toBe(false);
		expect(log?.estimatedCost).toBe(false);
		expect(log?.promptTokens).toBe("40");
		expect(log?.completionTokens).toBe("12");
		// $0.15/M input, $0.47/M output.
		const inputCost = 40 * 0.15e-6;
		const outputCost = 12 * 0.47e-6;
		expect(Number(log?.inputCost)).toBeCloseTo(inputCost, 12);
		expect(Number(log?.outputCost)).toBeCloseTo(outputCost, 12);
		expect(Number(log?.cost)).toBeCloseTo(inputCost + outputCost, 12);
	});

	test("/v1/audio/transcriptions bills Qwen-Audio-4-ASR by duration", async () => {
		await seedKeys("real-token-qwen4-asr", "token-id-qwen4-asr");
		await seedAlibabaKey("token-id-qwen4-asr");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-qwen4-asr" },
			body: buildForm("qwen-audio-4-asr"),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.text).toBe("Hello world.");
		expect(json.usage).toMatchObject({ type: "duration", seconds: 2 });
		const [log] = await waitForLogs(1);
		expect(log.estimatedCost).toBe(false);
		expect(log.promptTokens).toBeNull();
		// $0.00003 per second.
		expect(Number(log.cost)).toBeCloseTo(2 * 0.00003, 12);
	});

	test("/v1/audio/transcriptions rejects filler_words for Qwen-Audio-ASR", async () => {
		await seedKeys("real-token-qwen-asr-fw", "token-id-qwen-asr-fw");
		await seedAlibabaKey("token-id-qwen-asr-fw");

		const form = buildForm("qwen-audio-3.1-asr-flash");
		form.append("filler_words", "true");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-qwen-asr-fw" },
			body: form,
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatchObject({
			param: "filler_words",
			code: "unsupported_parameter",
		});
	});

	test("/v1/audio/transcriptions refuses internal audio URLs", async () => {
		await seedKeys("real-token-stt-url", "token-id-stt-url");
		await seedGeminiKey("token-id-stt-url");

		const form = new FormData();
		form.append("model", "gemini-transcribe-1");
		form.append("url", "http://127.0.0.1/a.wav");
		// The suite relaxes the URL guard for its http mock upstream.
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		let res: Response;
		try {
			res = await app.request("/v1/audio/transcriptions", {
				method: "POST",
				headers: { Authorization: "Bearer real-token-stt-url" },
				body: form,
			});
		} finally {
			vi.unstubAllEnvs();
		}

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("invalid_url");
		expect(json.error.param).toBe("url");
	});

	test("/v1/audio/transcriptions refuses data: audio URLs", async () => {
		await seedKeys("real-token-stt-data-url", "token-id-stt-data-url");
		await seedGeminiKey("token-id-stt-data-url");

		const form = new FormData();
		form.append("model", "gemini-transcribe-1");
		form.append("url", "data:audio/wav;base64,AAAA");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-stt-data-url" },
			body: form,
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("invalid_url");
	});

	test("/v1/audio/transcriptions rejects unknown models", async () => {
		await seedKeys("real-token-stt-unknown", "token-id-stt-unknown");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt-unknown",
			},
			body: buildForm("not-a-transcription-model"),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("model_not_found");
	});

	test("/v1/audio/transcriptions rejects requests without file or url", async () => {
		await seedKeys("real-token-stt-nofile", "token-id-stt-nofile");

		const form = new FormData();
		form.append("model", "grok-stt-2-0");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt-nofile",
			},
			body: form,
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.message).toContain("file");
	});

	test("/v1/audio/transcriptions rejects non-multipart requests", async () => {
		await seedKeys("real-token-stt-json", "token-id-stt-json");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-stt-json",
			},
			body: JSON.stringify({ model: "grok-stt-2-0" }),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("invalid_content_type");
	});

	test("/v1/audio/transcriptions rejects a media type that only mentions multipart in a parameter", async () => {
		await seedKeys("real-token-stt-param", "token-id-stt-param");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				"Content-Type": 'application/json; note="multipart/form-data"',
				Authorization: "Bearer real-token-stt-param",
			},
			body: JSON.stringify({ model: "grok-stt-2-0" }),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("invalid_content_type");
	});

	test("/v1/audio/transcriptions accepts a case variant of multipart/form-data", async () => {
		await seedKeys("real-token-stt-case", "token-id-stt-case");

		const req = new Request("http://localhost/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-stt-case" },
			body: buildForm("grok-stt-2-0"),
		});
		req.headers.set(
			"Content-Type",
			(req.headers.get("Content-Type") ?? "").replace(
				"multipart/form-data",
				"Multipart/Form-Data",
			),
		);
		const res = await app.request(req);

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.text).toBe("The balance is $167,983.15.");
	});

	test("/v1/audio/transcriptions surfaces upstream errors", async () => {
		await seedKeys("real-token-stt-error", "token-id-stt-error");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt-error",
			},
			body: buildForm("grok-stt-2-0", "TRIGGER_ERROR.mp3"),
		});

		expect(res.status).toBe(500);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "xai/grok-stt-2-0");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(true);
	});

	test("/v1/audio/transcriptions persists the payload for a retaining org", async () => {
		await seedKeys("real-token-stt-retain", "token-id-stt-retain");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt-retain",
			},
			body: buildForm("grok-stt-2-0"),
		});

		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "xai/grok-stt-2-0");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		// The org retains payloads, so the transcript summary survives insertLog.
		expect(log?.content).toBeTruthy();
	});

	test("/v1/audio/transcriptions does not persist payload when retention is disabled", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));

		await seedKeys("real-token-stt-none", "token-id-stt-none");

		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token-stt-none",
			},
			body: buildForm("grok-stt-2-0"),
		});

		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "xai/grok-stt-2-0");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.content).toBeNull();
		expect(log?.messages).toBeNull();
	});

	test("/v1/audio/transcriptions logs the client safety identifier without forwarding it", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		await seedKeys("real-token-stt-safety", "token-id-stt-safety");

		const form = buildForm("grok-stt-2-0");
		form.append("safety_identifier", "stt-end-user");
		form.append("user", "spoofed-user");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-stt-safety" },
			body: form,
		});

		expect(res.status).toBe(200);
		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.apiKeyId === "token-id-stt-safety");
		expect(log?.params?.safety_identifier).toBe("stt-end-user");
	});

	test("/v1/audio/transcriptions logs the client safety identifier on a rejection", async () => {
		await seedKeys("real-token-stt-safety-400", "token-id-stt-safety-400");

		const form = buildForm("no-such-transcription-model");
		form.append("user", "stt-rejected-user");
		const res = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: "Bearer real-token-stt-safety-400" },
			body: form,
		});

		expect(res.status).toBe(400);
		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.apiKeyId === "token-id-stt-safety-400");
		expect(log?.finishReason).toBe("client_error");
		expect(log?.params?.safety_identifier).toBe("stt-rejected-user");
	});
});
