import { describe, expect, test } from "vitest";

import {
	buildTranscriptionBody,
	extractTranscriptionTokenUsage,
	getGeminiAudioMimeType,
	getTranscriptionHeaders,
	normalizeTranscriptionResponse,
	buildTranscriptionForm,
	getTranscriptionUpstreamPath,
	getUnsupportedTranscriptionParam,
	hasTranscriptOutput,
} from "./providers.js";

describe("Gemini transcription provider", () => {
	test("getGeminiAudioMimeType maps declared types and extensions", () => {
		expect(getGeminiAudioMimeType("audio/x-wav", "a.bin")).toBe("audio/wav");
		expect(getGeminiAudioMimeType("audio/mpeg", undefined)).toBe("audio/mpeg");
		expect(getGeminiAudioMimeType("application/octet-stream", "a.M4A")).toBe(
			"audio/m4a",
		);
		expect(
			getGeminiAudioMimeType(undefined, "https://example.com/a.flac?sig=1"),
		).toBe("audio/flac");
		expect(
			getGeminiAudioMimeType(undefined, "https://example.com/a"),
		).toBeUndefined();
	});

	test("sends the key as a header and builds a verbatim URL request", async () => {
		expect(getTranscriptionHeaders("google-ai-studio", "k")).toEqual({
			"x-goog-api-key": "k",
			"Content-Type": "application/json",
		});
		expect(getTranscriptionHeaders("xai", "k")).toEqual({});
		const body = await buildTranscriptionBody(
			"google-ai-studio",
			"gemini-transcribe-1",
			{
				diarize: false,
				fillerWords: false,
				keyterms: [],
				url: "https://example.com/a.wav",
			},
		);
		expect(typeof body).toBe("string");
		expect(JSON.parse(body as string)).toEqual({
			model: "gemini-transcribe-1",
			input: [
				{
					type: "audio",
					uri: "https://example.com/a.wav",
					mime_type: "audio/wav",
				},
			],
			generation_config: {
				transcription_config: {
					mode: { type: "verbatim", timestamp_granularities: ["word"] },
				},
			},
			store: false,
		});
	});

	test("normalizes the transcript, words and token usage", () => {
		const raw = {
			steps: [
				{ type: "user_input", content: [{ type: "text", text: "ignored" }] },
				{
					type: "model_output",
					content: [
						{
							type: "text",
							text: "Hi there.",
							annotations: [
								{
									type: "word_info",
									text: "Hi",
									speaker: "spk_2",
									language_code: "en",
									start_offset: "0.100s",
									end_offset: "0.300s",
								},
								{ type: "word_info", text: "there." },
							],
						},
					],
				},
			],
			usage: {
				total_input_tokens: 50,
				input_tokens_by_modality: [{ modality: "AUDIO", tokens: 50 }],
				total_output_tokens: 4,
			},
		};
		expect(normalizeTranscriptionResponse("google-ai-studio", raw)).toEqual({
			text: "Hi there.",
			language: "en",
			duration: 2,
			words: [
				{ text: "Hi", start: 0.1, end: 0.3, speaker: 2 },
				{ text: "there.", start: undefined, end: undefined },
			],
			usage: {
				type: "tokens",
				input_tokens: 50,
				input_token_details: { audio_tokens: 50, text_tokens: 0 },
				output_tokens: 4,
				total_tokens: 54,
			},
		});
		expect(extractTranscriptionTokenUsage("google-ai-studio", raw)).toEqual({
			audioInputTokens: 50,
			textInputTokens: 0,
			outputTokens: 4,
		});
		expect(extractTranscriptionTokenUsage("google-ai-studio", {})).toBeNull();
		expect(extractTranscriptionTokenUsage("xai", raw)).toBeNull();
	});
});

describe("Qwen-Audio-ASR transcription provider", () => {
	test("sends JSON headers and passes an audio URL through", async () => {
		expect(getTranscriptionHeaders("alibaba", "k")).toEqual({
			"Content-Type": "application/json",
			"X-DashScope-SSE": "disable",
		});
		const body = await buildTranscriptionBody(
			"alibaba",
			"qwen-audio-3.1-asr-flash",
			{
				diarize: false,
				fillerWords: false,
				keyterms: [],
				url: "https://example.com/a.flac?sig=1",
			},
		);
		expect(JSON.parse(body as string)).toEqual({
			model: "qwen-audio-3.1-asr-flash",
			input: {
				messages: [
					{
						role: "user",
						content: [
							{
								type: "input_audio",
								input_audio: { data: "https://example.com/a.flac?sig=1" },
							},
						],
					},
				],
			},
			parameters: { format: "flac" },
		});
	});

	test("falls back to wav when the format is unknown", async () => {
		const body = await buildTranscriptionBody(
			"alibaba",
			"qwen-audio-3.1-asr-flash",
			{
				diarize: false,
				fillerWords: false,
				keyterms: [],
				file: new File([Buffer.from("x")], "recording", {
					type: "application/octet-stream",
				}),
			},
		);
		const parsed = JSON.parse(body as string);
		expect(parsed.parameters).toEqual({ format: "wav" });
		expect(
			parsed.input.messages[0].content[0].input_audio.data.startsWith(
				"data:audio/wav;base64,",
			),
		).toBe(true);
	});

	test("normalizes a single-sentence response and its token usage", () => {
		const raw = {
			output: {
				sentence: {
					text: "Hi there. ",
					words: [
						{ begin_time: 240, end_time: 520, text: "Hi", speaker_id: null },
						{ begin_time: 520, end_time: 960, text: " there" },
					],
				},
				text: "Hi there. ",
			},
			usage: { duration: 3, input_tokens: 40, output_tokens: 12 },
		};
		expect(normalizeTranscriptionResponse("alibaba", raw)).toEqual({
			text: "Hi there.",
			duration: 3,
			words: [
				{ text: "Hi", start: 0.24, end: 0.52 },
				{ text: "there", start: 0.52, end: 0.96 },
			],
			usage: {
				type: "tokens",
				input_tokens: 40,
				input_token_details: { audio_tokens: 40, text_tokens: 0 },
				output_tokens: 12,
				total_tokens: 52,
			},
		});
		expect(extractTranscriptionTokenUsage("alibaba", raw)).toEqual({
			audioInputTokens: 40,
			textInputTokens: 0,
			outputTokens: 12,
		});
		expect(
			extractTranscriptionTokenUsage("alibaba", { output: {} }),
		).toBeNull();
	});

	test("reads Qwen-Audio-4-ASR's top-level answer, billed by duration", async () => {
		const sentence = (speaker_id: number, text: string) => ({
			speaker_id,
			words: [{ begin_time: 0, end_time: 500, text, speaker_id }],
		});
		const raw = {
			sentence: sentence(1, "there"),
			sentences: [sentence(0, "Hi"), sentence(1, "there")],
			text: "Hi there. ",
			usage: { duration: 3, input_tokens: 0, output_tokens: 0 },
		};
		expect(hasTranscriptOutput("alibaba", raw)).toBe(true);
		expect(hasTranscriptOutput("alibaba", { usage: {} })).toBe(false);
		expect(extractTranscriptionTokenUsage("alibaba", raw)).toBeNull();
		expect(normalizeTranscriptionResponse("alibaba", raw)).toEqual({
			text: "Hi there.",
			duration: 3,
			words: [
				{ text: "Hi", start: 0, end: 0.5, speaker: 0 },
				{ text: "there", start: 0, end: 0.5, speaker: 1 },
			],
		});
		const body = await buildTranscriptionBody("alibaba", "qwen-audio-4-asr", {
			diarize: true,
			fillerWords: false,
			keyterms: [],
			url: "https://example.com/a.wav",
		});
		expect(JSON.parse(body as string).parameters).toEqual({
			format: "wav",
			diarization_enabled: true,
		});
	});
});

describe("Mistral Voxtral transcription provider", () => {
	test("maps url, language and keyterms onto the multipart form", () => {
		expect(getTranscriptionUpstreamPath("mistral")).toBe(
			"/v1/audio/transcriptions",
		);
		const form = buildTranscriptionForm(
			"mistral",
			"voxtral-mini-transcribe-3-1",
			{
				language: "fr",
				diarize: false,
				fillerWords: false,
				keyterms: ["LLM Gateway", "Voxtral"],
				url: "https://example.com/a.mp3",
			},
		);
		expect([...form.entries()]).toEqual([
			["model", "voxtral-mini-transcribe-3-1"],
			["language", "fr"],
			["context_bias", "LLM Gateway"],
			["context_bias", "Voxtral"],
			["file_url", "https://example.com/a.mp3"],
		]);
	});

	test("rejects filler_words", () => {
		const options = { diarize: true, fillerWords: true, keyterms: ["x"] };
		expect(getUnsupportedTranscriptionParam("mistral", options)).toBe(
			"filler_words",
		);
		expect(
			getUnsupportedTranscriptionParam("mistral", {
				...options,
				fillerWords: false,
			}),
		).toBeNull();
	});

	test("normalizes an undiarized response without segments", () => {
		const raw = {
			model: "voxtral-mini-transcribe-3-1",
			text: " Hi there. ",
			language: null,
			segments: [],
			usage: {
				prompt_audio_seconds: 3,
				prompt_tokens: 9,
				completion_tokens: 11,
				total_tokens: 395,
			},
		};
		expect(normalizeTranscriptionResponse("mistral", raw)).toEqual({
			text: "Hi there.",
			language: undefined,
			duration: 3,
			words: [],
		});
		// Voxtral bills by audio duration, not tokens.
		expect(extractTranscriptionTokenUsage("mistral", raw)).toBeNull();
	});
});
