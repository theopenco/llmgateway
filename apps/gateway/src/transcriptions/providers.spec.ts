import { describe, expect, test } from "vitest";

import {
	buildTranscriptionBody,
	extractTranscriptionTokenUsage,
	getGeminiAudioMimeType,
	getTranscriptionHeaders,
	normalizeTranscriptionResponse,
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
