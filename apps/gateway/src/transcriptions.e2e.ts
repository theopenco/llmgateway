import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import "dotenv/config";
import { beforeAll, describe, expect, test } from "vitest";

import {
	beforeAllHook,
	generateTestRequestId,
	getConcurrentTestOptions,
	getTestOptions,
	logMode,
	transcriptionModels,
} from "@/chat-helpers.e2e.js";
import { waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import { app } from "./app.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_AUDIO_PATH = path.join(
	__dirname,
	"test-fixtures",
	"test-audio.wav",
);

// FULL_MODE adds Qwen-Audio-ASR's and Voxtral's diarization and keyterm
// options.
const DIARIZE_KEYTERM_PROVIDERS = new Set(["alibaba", "mistral"]);
const transcriptionCases = transcriptionModels.flatMap((entry) => [
	{ ...entry, capability: "file", params: [] as [string, string][] },
	...(process.env.FULL_MODE === "true" &&
	DIARIZE_KEYTERM_PROVIDERS.has(entry.provider.providerId)
		? [
				{
					...entry,
					capability: "diarize",
					params: [["diarize", "true"]] as [string, string][],
				},
				{
					...entry,
					capability: "keyterm",
					params: [["keyterm", "fox"]] as [string, string][],
				},
			]
		: []),
]);

describe("e2e transcriptions", getConcurrentTestOptions(), () => {
	beforeAll(beforeAllHook);
	// No per-test Redis flush: transcriptions are not cached, and a flush from a
	// test starting late deletes the log queue sibling cases are waiting on.

	test("empty", () => {
		expect(true).toBe(true);
	});

	test.each(transcriptionCases)(
		"transcription $model $capability",
		getTestOptions(),
		async ({ model, provider, params }) => {
			const requestId = generateTestRequestId();
			const form = new FormData();
			form.append("model", model);
			form.append("language", "en");
			for (const [key, value] of params) {
				form.append(key, value);
			}
			form.append(
				"file",
				new File([fs.readFileSync(FIXTURE_AUDIO_PATH)], "test-audio.wav", {
					type: "audio/wav",
				}),
			);

			const res = await app.request("/v1/audio/transcriptions", {
				method: "POST",
				headers: {
					"x-request-id": requestId,
					Authorization: `Bearer real-token`,
				},
				body: form,
			});

			if (res.status !== 200) {
				const errorBody = await res.text();
				if (logMode) {
					console.log("transcription error response:", errorBody);
				}
				expect(res.status, errorBody).toBe(200);
			}

			const json = await res.json();
			if (logMode) {
				console.log("transcription response:", JSON.stringify(json));
			}
			expect(typeof json.text).toBe("string");
			// The fixture is a spoken English sentence ("The quick brown fox
			// jumps over the lazy dog."), so a working model returns a non-empty
			// transcript rather than just a well-formed empty response.
			expect(json.text.length).toBeGreaterThan(0);
			expect(json.text.toLowerCase()).toContain("fox");
			expect(typeof json.duration).toBe("number");
			expect(json.duration).toBeGreaterThan(0);
			if (provider.providerId === "alibaba") {
				const log = await waitForLogByRequestId(requestId);
				if (provider.inputAudioHourPrice) {
					expect(Number(log.cost)).toBeCloseTo(
						(json.duration / 3600) * Number(provider.inputAudioHourPrice),
						10,
					);
				} else {
					// DashScope's reported token usage.
					const promptTokens = Number(log.promptTokens);
					const completionTokens = Number(log.completionTokens);
					expect(promptTokens).toBeGreaterThan(0);
					expect(completionTokens).toBeGreaterThan(0);
					const inputCost = promptTokens * Number(provider.inputPrice);
					const outputCost = completionTokens * Number(provider.outputPrice);
					expect(Number(log.cost)).toBeCloseTo(inputCost + outputCost, 12);
				}
				if (params.some(([key]) => key === "diarize")) {
					expect(json.words.length).toBeGreaterThan(0);
					expect(typeof json.words[0].speaker).toBe("number");
				}
			}
			if (provider.providerId === "mistral") {
				// Voxtral bills the metered seconds at the hourly audio rate.
				const log = await waitForLogByRequestId(requestId);
				expect(Number(log.cost)).toBeCloseTo(
					(json.duration / 3600) * Number(provider.inputAudioHourPrice),
					10,
				);
				if (params.some(([key]) => key === "diarize")) {
					expect(json.segments.length).toBeGreaterThan(0);
					expect(typeof json.segments[0].speaker).toBe("number");
				}
			}
		},
	);
});
